/**
 * Combinar un respaldo con lo que ya existe (#372).
 *
 * Restaurar reemplaza la base completa. Combinar agrega lo del respaldo a la
 * base activa sin borrar nada de lo que ya está:
 *
 * 1. Analizar (trabajo `combinar_analisis`): mismas revisiones que restaurar
 *    (suma, contenido, compatibilidad) y el volcado se restaura en una base
 *    **temporal** `<base>__combinar_<ts>`. La activa no se toca. Se compara
 *    tabla por tabla por llave primaria: registros nuevos, iguales y en
 *    conflicto (mismo id, datos distintos, con las columnas que cambian).
 * 2. Aplicar (trabajo de restauración, con contraseña y nombre de la base):
 *    candado de escrituras, respaldo de seguridad automático y, en UNA
 *    transacción, se insertan los nuevos y se resuelven los conflictos según
 *    la elección: todo lo nuevo, todo lo existente o uno por uno (lo que no se
 *    eligió se queda como existe). Si algo falla no se aplica nada.
 *
 * Lo que existe y no viene en el respaldo nunca se borra. Las tablas sin llave
 * primaria, las que no existen en la base activa o cuya llave cambió se
 * omiten y se dice por qué. Las sesiones (`public.imperium_sessions`) y la
 * bitácora del gestor (`db_admin`) no se combinan.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
	BackupError,
	RESTORE_TASK_KIND,
	backup_dir,
	create_backup,
	find_backup,
	pg_env,
	run,
	sha256_of,
	type BackupActor,
} from './db-admin-backup.ts';
import { check_compatibility, type ArchiveCheck } from './db-admin-archive.ts';
import { inspect_tar } from './db-admin-upload.ts';
import { read_instance_id, reset_db_admin_capabilities } from './db-admin-setup.ts';
import { is_running, start_task, type Task, type TaskHandle } from './db-admin-tasks.ts';
import { set_restore_gate } from './db-admin-restore-gate.ts';
import {
	audit,
	close,
	database_exists,
	derived_db_name,
	enter,
	logger,
	maintenance_sql,
	new_record,
	privileges_problem,
	quote_ident,
	recent_preview,
	save_record,
	schedule_core_restart,
	terminate_connections,
	url_for_database,
	type RestoreRecord,
} from './db-admin-restore.ts';
import { writable_upload_folder } from './uploads.ts';

export const MERGE_ANALYSIS_TASK_KIND = 'combinar_analisis';
/** Cuántos conflictos se listan para revisar uno por uno. */
export const MAX_LISTED_CONFLICTS = Number(process.env.DB_ADMIN_MERGE_MAX_CONFLICTS ?? 2000) || 2000;
export const MERGE_ANALYSIS_TTL_MS = 30 * 60 * 1000;
const BATCH_ROWS = 500;
const SCAN_PAGE = 2000;

export type MergeStrategy = 'nuevo' | 'existente' | 'uno_por_uno';
export type MergeChoice = 'nuevo' | 'existente';

export type MergeTableSummary = {
	table: string;
	primary_key: string[];
	backup_rows: number;
	nuevos: number;
	iguales: number;
	conflictos: number;
	/** Razón si la tabla no se combina. */
	omitida: string | null;
};

export type MergeConflict = {
	/** `<tabla>|<llave>`: lo que manda el front en las decisiones. */
	id: string;
	table: string;
	key: string;
	/** Llave legible: `id = 5` o `a = 1, b = 2`. */
	key_label: string;
	columns: string[];
	/** Hasta 3 columnas que cambian: valor actual → valor del respaldo. */
	changes: Array<{ column: string; existing: string; incoming: string }>;
};

export type MergeAnalysis = {
	id: string;
	backup_id: string;
	backup_label: string;
	database: string;
	temp_database: string;
	created_at: string;
	tables: MergeTableSummary[];
	totals: { nuevos: number; iguales: number; conflictos: number; omitidas: number };
	conflicts: MergeConflict[];
	conflicts_truncated: boolean;
	can_merge_attachments: boolean;
	confirm_phrase: string;
};

export type MergeTableResult = {
	table: string;
	agregados: number;
	reemplazados: number;
	conservados: number;
	iguales: number;
	omitidos: number;
};

export type MergeResult = {
	analysis_id: string;
	strategy: MergeStrategy;
	tables: MergeTableResult[];
	totals: Omit<MergeTableResult, 'table'>;
	attachments_added: number;
};

export type MergeRequest = {
	strategy: MergeStrategy;
	/** Solo `uno_por_uno`: id del conflicto → elección. Lo que falte se queda como existe. */
	decisions?: Record<string, MergeChoice>;
	merge_attachments?: boolean;
	allow_foreign?: boolean;
	allow_version_mismatch?: boolean;
	skip_restart?: boolean;
};

//   #region Piezas puras (con pruebas en db-admin-merge.spec.ts)

/** Tablas que nunca se combinan. */
export function is_excluded_table(table: string): string | null {
	const [schema, name] = table.split('.');
	if (schema === 'db_admin') return 'Bitácora del gestor: no se combina.';
	if (schema === 'public' && name === 'imperium_sessions') return 'Sesiones: no se combinan.';
	return null;
}

/**
 * Compara las huellas por llave de una tabla. `existing` y `incoming` son
 * llave → huella de la fila (solo columnas en común).
 */
export function compare_rows(
	existing: ReadonlyMap<string, string>,
	incoming: ReadonlyMap<string, string>,
): { nuevos: string[]; iguales: number; conflictos: string[] } {
	const nuevos: string[] = [];
	const conflictos: string[] = [];
	let iguales = 0;
	for (const [key, hash] of incoming) {
		const current = existing.get(key);
		if (current === undefined) nuevos.push(key);
		else if (current === hash) iguales += 1;
		else conflictos.push(key);
	}
	return { nuevos, iguales, conflictos };
}

export function conflict_id(table: string, key: string): string {
	return `${table}|${key}`;
}

/** Qué gana en un conflicto según la estrategia (y la decisión, uno por uno). */
export function choice_for(
	strategy: MergeStrategy,
	decisions: Readonly<Record<string, MergeChoice>> | undefined,
	id: string,
): MergeChoice {
	if (strategy === 'nuevo') return 'nuevo';
	if (strategy === 'existente') return 'existente';
	return decisions?.[id] === 'nuevo' ? 'nuevo' : 'existente';
}

/** `["5"]` + `["id"]` → `id = 5`. */
export function key_label(columns: readonly string[], key: string): string {
	let values: unknown[] = [];
	try {
		const parsed = JSON.parse(key) as unknown;
		values = Array.isArray(parsed) ? parsed : [parsed];
	} catch {
		values = [key];
	}
	return columns.map((c, i) => `${c} = ${short_value(values[i])}`).join(', ');
}

const SECRET_COLUMN = /(pass|hash|secret|token|salt|pin|api_?key|private)/i;

export function short_value(value: unknown, column = ''): string {
	if (column && SECRET_COLUMN.test(column)) return '(oculto)';
	if (value === null || value === undefined) return '(vacío)';
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

/** Columnas cuyo valor cambia entre la fila actual y la del respaldo. */
export function changed_columns(
	existing: Record<string, unknown>,
	incoming: Record<string, unknown>,
	columns: readonly string[],
): string[] {
	return columns.filter((c) => JSON.stringify(existing[c] ?? null) !== JSON.stringify(incoming[c] ?? null));
}

/**
 * Orden de inserción por llaves foráneas: primero las tablas de las que otras
 * dependen. Los ciclos (y las autorreferencias) no bloquean: se rompen en el
 * orden alfabético y la transacción difiere lo que se pueda.
 */
export function insertion_order(tables: readonly string[], edges: ReadonlyArray<{ from: string; to: string }>): string[] {
	const set = new Set(tables);
	const deps = new Map<string, Set<string>>();
	for (const t of tables) deps.set(t, new Set());
	for (const { from, to } of edges) {
		if (from === to || !set.has(from) || !set.has(to)) continue;
		deps.get(from)!.add(to);
	}
	const out: string[] = [];
	const done = new Set<string>();
	const pending = [...tables].sort();
	while (pending.length) {
		const i = pending.findIndex((t) => [...deps.get(t)!].every((d) => done.has(d)));
		const next = pending.splice(i < 0 ? 0 : i, 1)[0]!;
		out.push(next);
		done.add(next);
	}
	return out;
}

export function empty_totals(): Omit<MergeTableResult, 'table'> {
	return { agregados: 0, reemplazados: 0, conservados: 0, iguales: 0, omitidos: 0 };
}

export function sum_results(rows: readonly MergeTableResult[]): Omit<MergeTableResult, 'table'> {
	const t = empty_totals();
	for (const r of rows) {
		t.agregados += r.agregados;
		t.reemplazados += r.reemplazados;
		t.conservados += r.conservados;
		t.iguales += r.iguales;
		t.omitidos += r.omitidos;
	}
	return t;
}

export function valid_strategy(value: unknown): MergeStrategy | null {
	return value === 'nuevo' || value === 'existente' || value === 'uno_por_uno' ? value : null;
}

/** Limpia las decisiones que llegan del front: solo ids conocidos y elecciones válidas. */
export function clean_decisions(raw: unknown, known: ReadonlySet<string>): Record<string, MergeChoice> {
	const out: Record<string, MergeChoice> = {};
	if (!raw || typeof raw !== 'object') return out;
	for (const [id, choice] of Object.entries(raw as Record<string, unknown>)) {
		if (!known.has(id)) continue;
		if (choice === 'nuevo' || choice === 'existente') out[id] = choice;
	}
	return out;
}

//   #endregion

//   #region Lectura de las dos bases

type TableShape = {
	table: string;
	schema: string;
	name: string;
	primary_key: string[];
	/** Columnas normales (sin generadas). */
	columns: string[];
};

async function table_shapes(db: Bun.SQL): Promise<Map<string, TableShape>> {
	const rows = (await db.unsafe(
		`SELECT n.nspname AS schema, c.relname AS name,
		        array_agg(a.attname ORDER BY a.attnum) FILTER (WHERE a.attgenerated = '') AS columns,
		        (SELECT array_agg(k.attname ORDER BY array_position(i.indkey::int2[], k.attnum))
		           FROM pg_index i JOIN pg_attribute k ON k.attrelid = i.indrelid AND k.attnum = ANY(i.indkey)
		          WHERE i.indrelid = c.oid AND i.indisprimary) AS pk
		   FROM pg_class c
		   JOIN pg_namespace n ON n.oid = c.relnamespace
		   JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
		  WHERE c.relkind IN ('r','p') AND NOT c.relispartition
		    AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
		  GROUP BY n.nspname, c.relname, c.oid`,
	)) as Array<{ schema: string; name: string; columns: string[] | null; pk: string[] | null }>;
	const out = new Map<string, TableShape>();
	for (const r of rows) {
		const table = `${r.schema}.${r.name}`;
		out.set(table, {
			table,
			schema: r.schema,
			name: r.name,
			primary_key: r.pk ?? [],
			columns: r.columns ?? [],
		});
	}
	return out;
}

async function foreign_edges(db: Bun.SQL): Promise<Array<{ from: string; to: string }>> {
	const rows = (await db.unsafe(
		`SELECT fn.nspname || '.' || f.relname AS "from", tn.nspname || '.' || t.relname AS "to"
		   FROM pg_constraint k
		   JOIN pg_class f ON f.oid = k.conrelid JOIN pg_namespace fn ON fn.oid = f.relnamespace
		   JOIN pg_class t ON t.oid = k.confrelid JOIN pg_namespace tn ON tn.oid = t.relnamespace
		  WHERE k.contype = 'f'`,
	)) as Array<{ from: string; to: string }>;
	return rows;
}

/** Texto entre comillas simples para SQL (nombres de columna como llave de JSON). */
function quote_literal(text: string): string {
	return `'${text.replace(/'/g, "''")}'`;
}

function ident_table(shape: { schema: string; name: string }): string {
	return `${quote_ident(shape.schema)}.${quote_ident(shape.name)}`;
}

function key_expr(pk: readonly string[], alias = 't'): string {
	return `json_build_array(${pk.map((c) => `${alias}.${quote_ident(c)}`).join(', ')})::text`;
}

/** Llave → huella (md5 de las columnas en común) de toda la tabla. */
async function fingerprints(db: Bun.SQL, shape: TableShape, columns: readonly string[]): Promise<Map<string, string>> {
	const row_expr = columns.map((c) => `t.${quote_ident(c)}`).join(', ');
	const rows = (await db.unsafe(
		`SELECT ${key_expr(shape.primary_key)} AS k, md5(json_build_array(${row_expr})::text) AS h FROM ${ident_table(shape)} t`,
	)) as Array<{ k: string; h: string }>;
	const out = new Map<string, string>();
	for (const r of rows) out.set(r.k, r.h);
	return out;
}

async function rows_by_key(
	db: Bun.SQL,
	shape: TableShape,
	columns: readonly string[],
	keys: readonly string[],
): Promise<Map<string, Record<string, unknown>>> {
	const out = new Map<string, Record<string, unknown>>();
	if (!keys.length) return out;
	const cols = columns.map((c) => `${quote_literal(c)}, t.${quote_ident(c)}`).join(', ');
	for (let i = 0; i < keys.length; i += BATCH_ROWS) {
		const slice = keys.slice(i, i + BATCH_ROWS);
		const rows = (await db.unsafe(
			`SELECT ${key_expr(shape.primary_key)} AS k, json_build_object(${cols})::text AS r
			   FROM ${ident_table(shape)} t WHERE ${key_expr(shape.primary_key)} = ANY($1::text[])`,
			[slice],
		)) as Array<{ k: string; r: string }>;
		for (const r of rows) out.set(r.k, JSON.parse(r.r) as Record<string, unknown>);
	}
	return out;
}

/** Columnas que se copian: las que existen en las dos bases. */
function common_columns(live: TableShape, incoming: TableShape): string[] {
	const have = new Set(live.columns);
	return incoming.columns.filter((c) => have.has(c));
}

function same_key(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((c, i) => c === b[i]);
}

type TablePlan = {
	shape: TableShape;
	columns: string[];
	nuevos: string[];
	iguales: number;
	conflictos: string[];
};

type AnalysisState = {
	analysis: MergeAnalysis;
	plans: Map<string, TablePlan>;
	edges: Array<{ from: string; to: string }>;
	at: number;
};

const analyses = new Map<string, AnalysisState>();

export function get_merge_analysis(id: string, now = Date.now()): MergeAnalysis | null {
	const hit = analyses.get(id);
	if (!hit || now - hit.at > MERGE_ANALYSIS_TTL_MS) return null;
	return hit.analysis;
}

/** Borra las bases temporales de análisis viejos (y las huérfanas de un reinicio). */
async function drop_stale_temps(admin: Bun.SQL, live: string, keep: string | null): Promise<void> {
	const prefix = derived_db_name(live, 'combinar', 'x').replace(/x$/, '');
	const rows = (await admin.unsafe('SELECT datname FROM pg_database WHERE starts_with(datname, $1)', [prefix])) as Array<{
		datname: string;
	}>;
	const active = new Set([...analyses.values()].filter((a) => Date.now() - a.at <= MERGE_ANALYSIS_TTL_MS).map((a) => a.analysis.temp_database));
	for (const { datname } of rows) {
		if (datname === keep || active.has(datname)) continue;
		await terminate_connections(admin, datname);
		await admin.unsafe(`DROP DATABASE IF EXISTS ${quote_ident(datname)}`);
		for (const [id, a] of analyses) if (a.analysis.temp_database === datname) analyses.delete(id);
	}
}

//   #endregion

//   #region Analizar

/**
 * Arranca el análisis sobre la vista previa reciente. Restaura el respaldo en
 * una base temporal y compara; la activa no se toca.
 */
export function start_merge_analysis(sql: Bun.SQL, backup_id: string, opts: { allow_foreign?: boolean; allow_version_mismatch?: boolean } = {}): Task {
	if (is_running(RESTORE_TASK_KIND)) throw new BackupError('Hay una restauración en curso.', 409);
	if (is_running(MERGE_ANALYSIS_TASK_KIND)) throw new BackupError('Ya se está analizando una combinación.', 409);
	if (is_running('respaldo')) throw new BackupError('Hay un respaldo en curso; espera a que termine.', 409);
	const found = find_backup(backup_id);
	if (!found) throw new BackupError(`No existe el respaldo "${backup_id}".`, 404);
	const preview = recent_preview(found.manifest.id);
	if (!preview) throw new BackupError('Primero revisa el respaldo (vista previa); la última caducó o no existe.', 409);
	if (preview.blockers.length) throw new BackupError(preview.blockers.join(' '), 409);
	if (preview.needs_foreign_ack && !opts.allow_foreign) {
		throw new BackupError('El respaldo es de otra instalación: marca que lo sabes para seguir.', 409);
	}
	if (preview.needs_version_ack && !opts.allow_version_mismatch) {
		throw new BackupError('La versión del núcleo del respaldo no coincide: marca que lo entiendes para seguir.', 409);
	}
	return start_task(MERGE_ANALYSIS_TASK_KIND, `Analizar combinación con ${found.manifest.label}`, (handle) =>
		run_analysis(sql, found.manifest.id, found.manifest.label, found.path, found.manifest.archive_sha256, preview.current.database, Boolean(preview.can_restore_attachments), handle),
	);
}

async function run_analysis(
	sql: Bun.SQL,
	backup_id: string,
	backup_label: string,
	archive: string,
	sha: string,
	live: string,
	can_merge_attachments: boolean,
	handle: TaskHandle,
): Promise<MergeAnalysis> {
	const stamp = Date.now().toString(36);
	const work = join(backup_dir(), `.combinar-${stamp}`);
	const admin = maintenance_sql();
	const temp = derived_db_name(live, 'combinar', stamp);
	let temp_sql: Bun.SQL | null = null;
	let keep_temp = false;
	try {
		handle.log('Comprobando la suma y el contenido del respaldo…');
		if ((await sha256_of(archive)) !== sha) throw new BackupError('El artefacto cambió desde la vista previa.', 409);
		mkdirSync(work, { recursive: true });
		const checks: ArchiveCheck[] = [];
		await inspect_tar(archive, work, checks, handle);
		const privileges = await privileges_problem(sql);
		if (privileges) throw new BackupError(privileges, 409);
		await drop_stale_temps(admin, live, null);
		handle.log(`Restaurando el respaldo en la base temporal ${temp} (la base activa no se toca)…`);
		const [enc] = (await admin.unsafe(
			`SELECT pg_encoding_to_char(encoding) AS encoding, datcollate, datctype FROM pg_database WHERE datname = $1`,
			[live],
		)) as Array<{ encoding: string; datcollate: string; datctype: string }>;
		if (await database_exists(admin, temp)) await admin.unsafe(`DROP DATABASE ${quote_ident(temp)}`);
		await admin.unsafe(
			`CREATE DATABASE ${quote_ident(temp)} TEMPLATE template0` +
				(enc
					? ` ENCODING '${enc.encoding.replace(/'/g, '')}' LC_COLLATE '${enc.datcollate.replace(/'/g, '')}' LC_CTYPE '${enc.datctype.replace(/'/g, '')}'`
					: ''),
		);
		const restored = await run(
			['pg_restore', '--no-owner', '--no-acl', '--exit-on-error', '--single-transaction', `--dbname=${temp}`, join(work, 'database.dump')],
			{ ...pg_env(), PGDATABASE: temp },
		);
		if (restored.code !== 0) throw new BackupError(`pg_restore falló: ${restored.stderr.trim().slice(0, 2000)}`, 500);

		handle.log('Comparando tabla por tabla con la base activa…');
		temp_sql = new Bun.SQL(url_for_database(temp), { max: 1 });
		const live_shapes = await table_shapes(sql);
		const incoming_shapes = await table_shapes(temp_sql);
		const edges = await foreign_edges(sql);
		const tables: MergeTableSummary[] = [];
		const plans = new Map<string, TablePlan>();
		const conflicts: MergeConflict[] = [];
		let conflicts_truncated = false;
		for (const table of [...incoming_shapes.keys()].sort()) {
			const incoming = incoming_shapes.get(table)!;
			const live_shape = live_shapes.get(table);
			const [{ n: backup_rows } = { n: 0 }] = (await temp_sql.unsafe(
				`SELECT count(*)::int AS n FROM ${ident_table(incoming)}`,
			)) as Array<{ n: number }>;
			const summary: MergeTableSummary = {
				table,
				primary_key: incoming.primary_key,
				backup_rows: Number(backup_rows),
				nuevos: 0,
				iguales: 0,
				conflictos: 0,
				omitida: null,
			};
			summary.omitida =
				is_excluded_table(table) ??
				(!live_shape
					? 'No existe en la base actual.'
					: !incoming.primary_key.length
						? 'No tiene llave primaria: no se puede saber qué registro es cuál.'
						: !same_key(live_shape.primary_key, incoming.primary_key)
							? 'La llave primaria cambió entre versiones.'
							: null);
			if (summary.omitida || !live_shape || summary.backup_rows === 0) {
				tables.push(summary);
				continue;
			}
			const columns = common_columns(live_shape, incoming);
			const [existing, theirs] = await Promise.all([
				fingerprints(sql, live_shape, columns),
				fingerprints(temp_sql, incoming, columns),
			]);
			const cmp = compare_rows(existing, theirs);
			summary.nuevos = cmp.nuevos.length;
			summary.iguales = cmp.iguales;
			summary.conflictos = cmp.conflictos.length;
			tables.push(summary);
			plans.set(table, { shape: live_shape, columns, nuevos: cmp.nuevos, iguales: cmp.iguales, conflictos: cmp.conflictos });
			const room = MAX_LISTED_CONFLICTS - conflicts.length;
			if (cmp.conflictos.length > room) conflicts_truncated = true;
			const listed = cmp.conflictos.slice(0, Math.max(0, room));
			if (listed.length) {
				const [mine, other] = await Promise.all([
					rows_by_key(sql, live_shape, columns, listed),
					rows_by_key(temp_sql, incoming, columns, listed),
				]);
				for (const key of listed) {
					const a = mine.get(key) ?? {};
					const b = other.get(key) ?? {};
					const changed = changed_columns(a, b, columns);
					conflicts.push({
						id: conflict_id(table, key),
						table,
						key,
						key_label: key_label(incoming.primary_key, key),
						columns: changed,
						changes: changed.slice(0, 3).map((c) => ({
							column: c,
							existing: short_value(a[c], c),
							incoming: short_value(b[c], c),
						})),
					});
				}
			}
			if (summary.conflictos || summary.nuevos) {
				handle.log(`${table}: ${summary.nuevos} nuevos, ${summary.conflictos} en conflicto, ${summary.iguales} iguales.`);
			}
		}
		const totals = {
			nuevos: tables.reduce((n, t) => n + t.nuevos, 0),
			iguales: tables.reduce((n, t) => n + t.iguales, 0),
			conflictos: tables.reduce((n, t) => n + t.conflictos, 0),
			omitidas: tables.filter((t) => t.omitida).length,
		};
		const analysis: MergeAnalysis = {
			id: `combinar-${stamp}-${Math.random().toString(36).slice(2, 6)}`,
			backup_id,
			backup_label,
			database: live,
			temp_database: temp,
			created_at: new Date().toISOString(),
			tables,
			totals,
			conflicts,
			conflicts_truncated,
			can_merge_attachments,
			confirm_phrase: live,
		};
		analyses.set(analysis.id, { analysis, plans, edges, at: Date.now() });
		keep_temp = true;
		handle.log(
			`Listo: ${totals.nuevos} registros nuevos, ${totals.conflictos} en conflicto, ${totals.iguales} iguales, ${totals.omitidas} tablas omitidas.`,
		);
		return analysis;
	} finally {
		await close(temp_sql);
		if (!keep_temp) {
			await terminate_connections(admin, temp).catch(() => undefined);
			await admin.unsafe(`DROP DATABASE IF EXISTS ${quote_ident(temp)}`).catch(() => undefined);
		}
		await close(admin);
		rmSync(work, { recursive: true, force: true });
	}
}

/** Descarta un análisis y su base temporal. */
export async function discard_merge_analysis(id: string): Promise<boolean> {
	const hit = analyses.get(id);
	if (!hit) return false;
	analyses.delete(id);
	const admin = maintenance_sql();
	try {
		await terminate_connections(admin, hit.analysis.temp_database);
		await admin.unsafe(`DROP DATABASE IF EXISTS ${quote_ident(hit.analysis.temp_database)}`);
	} finally {
		await close(admin);
	}
	return true;
}

//   #endregion

//   #region Aplicar

export async function start_merge(
	sql: Bun.SQL,
	analysis_id: string,
	request: MergeRequest,
	confirm: string,
	actor: BackupActor,
): Promise<RestoreRecord> {
	if (actor.origin !== 'session') throw new BackupError('Combinar solo se puede desde la sesión de un administrador.', 403);
	if (is_running(RESTORE_TASK_KIND)) throw new BackupError('Ya hay una restauración en curso.', 409);
	if (is_running('respaldo')) throw new BackupError('Hay un respaldo en curso; espera a que termine.', 409);
	const state = analyses.get(analysis_id);
	if (!state || Date.now() - state.at > MERGE_ANALYSIS_TTL_MS) {
		throw new BackupError('El análisis caducó o no existe: vuelve a analizar el respaldo.', 409);
	}
	const strategy = valid_strategy(request.strategy);
	if (!strategy) throw new BackupError('Elige qué hacer con los conflictos: nuevo, existente o uno por uno.', 400);
	if (confirm.trim() !== state.analysis.confirm_phrase) {
		throw new BackupError(`Para confirmar escribe el nombre de la base: ${state.analysis.confirm_phrase}`, 400);
	}
	if (strategy === 'uno_por_uno' && state.analysis.conflicts_truncated) {
		throw new BackupError('Hay demasiados conflictos para revisarlos uno por uno: elige todo lo nuevo o todo lo existente.', 409);
	}
	const known = new Set(state.analysis.conflicts.map((c) => c.id));
	const decisions = strategy === 'uno_por_uno' ? clean_decisions(request.decisions, known) : {};
	const found = find_backup(state.analysis.backup_id);
	if (!found) throw new BackupError('El respaldo ya no existe.', 404);
	const merge_attachments = Boolean(request.merge_attachments) && state.analysis.can_merge_attachments;
	const record = new_record('combinar', actor, state.analysis.database, {
		backup_id: found.manifest.id,
		backup_label: found.manifest.label,
		temp_database: state.analysis.temp_database,
		options: {
			restore_attachments: merge_attachments,
			allow_foreign: Boolean(request.allow_foreign),
			allow_version_mismatch: Boolean(request.allow_version_mismatch),
		},
		merge: { analysis_id, strategy, decisions: Object.keys(decisions).length, result: null },
	});
	save_record(record);
	await audit(sql, actor, 'respaldo.combinar.inicio', found.manifest.id, true, null, record.id);
	const task = start_task(RESTORE_TASK_KIND, `Combinar ${found.manifest.label}`, (handle) =>
		run_merge(sql, record, state, strategy, decisions, merge_attachments, found.path, request, actor, handle),
	);
	record.task_id = task.id;
	save_record(record);
	return record;
}

async function run_merge(
	sql: Bun.SQL,
	record: RestoreRecord,
	state: AnalysisState,
	strategy: MergeStrategy,
	decisions: Record<string, MergeChoice>,
	merge_attachments: boolean,
	archive: string,
	request: MergeRequest,
	actor: BackupActor,
	handle: TaskHandle,
): Promise<RestoreRecord> {
	const log = logger(record, handle);
	const live = record.database;
	const temp = state.analysis.temp_database;
	let live_conn: Bun.SQL | null = null;
	let temp_conn: Bun.SQL | null = null;
	try {
		enter(record, 'validando', log, 'Revisando que el respaldo no haya cambiado…');
		const found = record.backup_id ? find_backup(record.backup_id) : null;
		if (!found) throw new BackupError('El respaldo ya no existe.', 404);
		if ((await sha256_of(archive)) !== found.manifest.archive_sha256) {
			throw new BackupError('El artefacto cambió desde el análisis: no se combina.', 409);
		}
		const compat = check_compatibility({
			manifest: found.manifest,
			current_database: live,
			current_instance_id: await read_instance_id(sql),
			pg_restore_version: (await run(['pg_restore', '--version'])).stdout.trim() || null,
		});
		if (compat.blockers.length) throw new BackupError(compat.blockers.join(' '), 409);
		if (compat.needs_foreign_ack && !record.options.allow_foreign) {
			throw new BackupError('El respaldo es de otra instalación y no se confirmó.', 409);
		}
		if (compat.needs_version_ack && !record.options.allow_version_mismatch) {
			throw new BackupError('La versión del núcleo no coincide y no se confirmó.', 409);
		}

		set_restore_gate('escrituras_bloqueadas', record.id, 'Combinando respaldo');
		enter(record, 'respaldo_seguridad', log, 'Escrituras bloqueadas. Haciendo el respaldo de seguridad de la base actual…');
		const safety = await create_backup(
			sql,
			{
				label: `Antes de combinar «${record.backup_label ?? record.backup_id}»`,
				include_attachments: merge_attachments,
				trigger: 'seguridad',
				id: `seguridad-${new Date().toISOString().replace(/[:.]/g, '-')}`,
			},
			actor,
			handle,
		);
		record.safety_backup_id = safety.id;
		log(`Respaldo de seguridad listo: ${safety.id}. Para deshacer la combinación, restaura ese respaldo.`);

		enter(record, 'combinando', log, 'Combinando en una sola transacción (si algo falla no se aplica nada)…');
		live_conn = new Bun.SQL(url_for_database(live), { max: 1 });
		temp_conn = new Bun.SQL(url_for_database(temp), { max: 1 });
		const results = await apply_plans(live_conn, temp_conn, state, strategy, decisions, log);
		const totals = sum_results(results);
		log(
			`Combinación aplicada: ${totals.agregados} agregados, ${totals.reemplazados} reemplazados, ${totals.conservados} conservados, ${totals.iguales} iguales, ${totals.omitidos} omitidos.`,
		);

		let attachments_added = 0;
		if (merge_attachments) {
			enter(record, 'adjuntos', log, 'Agregando los adjuntos que falten (los que ya existen no se tocan)…');
			attachments_added = await add_missing_attachments(archive, log);
		}
		const result: MergeResult = { analysis_id: state.analysis.id, strategy, tables: results, totals, attachments_added };
		record.merge = { analysis_id: state.analysis.id, strategy, decisions: Object.keys(decisions).length, result };

		enter(record, 'limpieza', log, 'Limpiando la base temporal…');
		await close(temp_conn);
		temp_conn = null;
		await discard_merge_analysis(state.analysis.id).catch(() => undefined);
		record.temp_database = null;
		reset_db_admin_capabilities();
		set_restore_gate('libre');
		record.status = 'listo';
		record.phase = 'listo';
		record.finished_at = new Date().toISOString();
		log('Combinación terminada.');
		await audit(sql, actor, 'respaldo.combinar', record.backup_id ?? '', true, null, record.id);
		record.restart_scheduled = schedule_core_restart({ skip_restart: request.skip_restart }, log);
		save_record(record);
		return record;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		record.error = message;
		log(`Falló: ${message}. La base activa no cambió.`);
		set_restore_gate('libre');
		record.status = 'fallo';
		record.finished_at = new Date().toISOString();
		save_record(record);
		await audit(sql, actor, 'respaldo.combinar', record.backup_id ?? '', false, message, record.id);
		throw err;
	} finally {
		await close(live_conn);
		await close(temp_conn);
	}
}

/** Lo que se copia de una tabla: nuevos y conflictos que gana el respaldo. */
export function plan_table(
	table: string,
	nuevos: readonly string[],
	conflictos: readonly string[],
	strategy: MergeStrategy,
	decisions: Readonly<Record<string, MergeChoice>>,
): { insert: string[]; replace: string[]; keep: number } {
	const replace: string[] = [];
	let keep = 0;
	for (const key of conflictos) {
		if (choice_for(strategy, decisions, conflict_id(table, key)) === 'nuevo') replace.push(key);
		else keep += 1;
	}
	return { insert: [...nuevos], replace, keep };
}

async function apply_plans(
	live: Bun.SQL,
	temp: Bun.SQL,
	state: AnalysisState,
	strategy: MergeStrategy,
	decisions: Record<string, MergeChoice>,
	log: (m: string) => void,
): Promise<MergeTableResult[]> {
	const order = insertion_order([...state.plans.keys()], state.edges);
	const results: MergeTableResult[] = [];
	const [{ super: is_super } = { super: false }] = (await live.unsafe(
		'SELECT rolsuper AS super FROM pg_roles WHERE rolname = current_user',
	)) as Array<{ super: boolean }>;
	await live.unsafe('BEGIN');
	try {
		if (is_super) {
			// Como pg_restore: sin disparadores ni revisión de llaves foráneas fila por
			// fila mientras se copia (el respaldo ya era coherente consigo mismo).
			await live.unsafe('SET LOCAL session_replication_role = replica');
		} else {
			await live.unsafe('SET CONSTRAINTS ALL DEFERRED');
		}
		for (const table of order) {
			const plan = state.plans.get(table)!;
			const { insert, replace, keep } = plan_table(table, plan.nuevos, plan.conflictos, strategy, decisions);
			const result: MergeTableResult = { table, agregados: 0, reemplazados: 0, conservados: keep, iguales: plan.iguales, omitidos: 0 };
			if (insert.length || replace.length) {
				const copied = await copy_rows(live, temp, plan, insert, replace);
				result.agregados = copied.inserted;
				result.reemplazados = copied.replaced;
				result.omitidos = insert.length - copied.inserted;
				if (result.omitidos) log(`${table}: ${result.omitidos} registros nuevos omitidos por otra regla de unicidad (ya hay uno igual).`);
				await bump_sequences(live, plan.shape);
				log(`${table}: ${result.agregados} agregados, ${result.reemplazados} reemplazados, ${result.conservados} conservados.`);
			}
			results.push(result);
		}
		await live.unsafe('COMMIT');
	} catch (err) {
		await live.unsafe('ROLLBACK').catch(() => undefined);
		throw err;
	}
	return results;
}

async function copy_rows(
	live: Bun.SQL,
	temp: Bun.SQL,
	plan: TablePlan,
	insert: readonly string[],
	replace: readonly string[],
): Promise<{ inserted: number; replaced: number }> {
	const shape = plan.shape;
	const target = ident_table(shape);
	const cols = plan.columns.map(quote_ident).join(', ');
	const pk = shape.primary_key.map(quote_ident).join(', ');
	const updates = plan.columns.filter((c) => !shape.primary_key.includes(c)).map((c) => `${quote_ident(c)} = EXCLUDED.${quote_ident(c)}`);
	const wanted_insert = new Set(insert);
	const wanted_replace = new Set(replace);
	let inserted = 0;
	let replaced = 0;
	const flush = async (rows: string[], mode: 'insert' | 'replace') => {
		if (!rows.length) return;
		const conflict =
			mode === 'insert' ? 'ON CONFLICT DO NOTHING' : updates.length ? `ON CONFLICT (${pk}) DO UPDATE SET ${updates.join(', ')}` : 'ON CONFLICT DO NOTHING';
		const out = (await live.unsafe(
			`INSERT INTO ${target} (${cols}) OVERRIDING SYSTEM VALUE
			 SELECT ${cols} FROM jsonb_populate_recordset(NULL::${target}, $1::text::jsonb) ${conflict} RETURNING 1 AS ok`,
			[`[${rows.join(',')}]`],
		)) as unknown[];
		if (mode === 'insert') inserted += out.length;
		else replaced += out.length;
	};
	// Se recorre la tabla temporal por páginas en orden de llave y se copian solo
	// las filas que tocan: una consulta por página, no una por registro.
	const json_cols = plan.columns.map((c) => `${quote_literal(c)}, t.${quote_ident(c)}`).join(', ');
	for (let offset = 0; ; offset += SCAN_PAGE) {
		const page = (await temp.unsafe(
			`SELECT ${key_expr(shape.primary_key)} AS k, json_build_object(${json_cols})::text AS r
			   FROM ${ident_table(shape)} t ORDER BY ${shape.primary_key.map((c) => `t.${quote_ident(c)}`).join(', ')}
			  LIMIT ${SCAN_PAGE} OFFSET ${offset}`,
		)) as Array<{ k: string; r: string }>;
		const to_insert: string[] = [];
		const to_replace: string[] = [];
		for (const row of page) {
			if (wanted_insert.has(row.k)) to_insert.push(row.r);
			else if (wanted_replace.has(row.k)) to_replace.push(row.r);
		}
		for (let i = 0; i < to_insert.length; i += BATCH_ROWS) await flush(to_insert.slice(i, i + BATCH_ROWS), 'insert');
		for (let i = 0; i < to_replace.length; i += BATCH_ROWS) await flush(to_replace.slice(i, i + BATCH_ROWS), 'replace');
		if (page.length < SCAN_PAGE) break;
	}
	return { inserted, replaced };
}

/** Las secuencias de la tabla quedan por encima del id más alto copiado. */
async function bump_sequences(live: Bun.SQL, shape: TableShape): Promise<void> {
	const rows = (await live.unsafe(
		`SELECT a.attname AS col, pg_get_serial_sequence($1, a.attname) AS seq
		   FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
		[ident_table(shape)],
	)) as Array<{ col: string; seq: string | null }>;
	for (const { col, seq } of rows) {
		if (!seq) continue;
		await live.unsafe(
			`SELECT setval($1::regclass, m) FROM (SELECT max(${quote_ident(col)})::bigint AS m FROM ${ident_table(shape)}) x
			  WHERE m IS NOT NULL AND m > (SELECT last_value FROM ${seq})`,
			[seq],
		);
	}
}

/** Copia del respaldo solo los adjuntos que no existen; los actuales no se tocan. */
async function add_missing_attachments(archive: string, log: (m: string) => void, uploads = writable_upload_folder()): Promise<number> {
	const stamp = Date.now().toString(36);
	const work = join(backup_dir(), `.combinar-adjuntos-${stamp}`);
	const staging = join(uploads, `.restaurando-combinar-${stamp}`);
	mkdirSync(work, { recursive: true });
	try {
		const checks: ArchiveCheck[] = [];
		await inspect_tar(archive, work, checks);
		const tarball = join(work, 'attachments.tar.gz');
		if (!existsSync(tarball)) return 0;
		mkdirSync(staging, { recursive: true });
		const extract = await run(['tar', '-xzf', tarball, '-C', staging, '--no-same-owner', '--no-same-permissions']);
		if (extract.code !== 0) throw new BackupError(`No se pudieron extraer los adjuntos: ${extract.stderr.trim()}`, 500);
		const added = move_missing(staging, uploads);
		log(`Adjuntos: ${added} archivos agregados.`);
		return added;
	} finally {
		rmSync(staging, { recursive: true, force: true });
		rmSync(work, { recursive: true, force: true });
	}
}

/** Mueve de `from` a `to` lo que no existe en `to` (por ruta), recursivo. */
export function move_missing(from: string, to: string): number {
	let added = 0;
	mkdirSync(to, { recursive: true });
	for (const name of readdirSync(from)) {
		if (name.startsWith('.restaurando') || name.startsWith('.previa') || name === '_respaldos') continue;
		const src = join(from, name);
		const dst = join(to, name);
		if (statSync(src).isDirectory()) {
			if (existsSync(dst) && !statSync(dst).isDirectory()) continue;
			added += move_missing(src, dst);
		} else if (!existsSync(dst)) {
			renameSync(src, dst);
			added += 1;
		}
	}
	return added;
}

//   #endregion
