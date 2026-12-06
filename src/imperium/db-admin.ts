/**
 * Superficie HTTP del gestor de base de datos (`/api/db-admin/...`).
 *
 * Vive en el núcleo porque es el único proceso con la conexión a Postgres y con
 * el volumen de adjuntos montado; las apps v13 no abren la base por contrato.
 * La app `subject-database-manager` guarda las políticas y los horarios y llama
 * aquí; el navegador llama aquí directo para lo interactivo.
 *
 * Quién puede entrar:
 *   - una sesión de administrador sembrado, o
 *   - la app del gestor con **su** secreto derivado (o el maestro, que es de
 *     las herramientas del host), **y** estando instalada.
 * Lo segundo importa: con el secreto de otra app, Tienda podría volcar la base.
 * Y si la app no está instalada no hay gestor — que es justo lo que pidió el
 * usuario: por defecto esto no hace nada.
 */
import { basename } from 'node:path';
import { current_user } from './auth.ts';
import { is_seed_admin } from './group-access.ts';
import { ok, fail, type ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { disabled_subject_slugs } from './subjects-admin.ts';
import {
	count_audit,
	ensure_db_admin_objects,
	read_audit,
	read_audit_entry,
	type DbAdminCapabilities,
} from './db-admin-setup.ts';
import {
	ConsoleError,
	run_console_statement,
	type ConsoleActor,
} from './db-admin-console.ts';
import {
	describe_table,
	list_schemas,
	list_tables,
	read_health,
	read_top_queries,
} from './db-admin-introspect.ts';
import {
	MaintenanceError,
	list_invalid_indexes,
	run_maintenance,
} from './db-admin-maintenance.ts';
import {
	ARCHIVE_SUFFIX,
	BackupError,
	backup_tooling,
	delete_backup,
	find_backup,
	list_backups,
	prune_backups,
	start_backup,
	verify_backup,
} from './db-admin-backup.ts';
import { get_task, list_tasks } from './db-admin-tasks.ts';
import {
	abort_upload,
	append_chunk,
	complete_upload,
	start_upload,
	upload_limits,
	upload_status,
} from './db-admin-upload.ts';
import {
	get_restore,
	list_restores,
	start_restore,
	start_restore_preview,
	start_undo,
} from './db-admin-restore.ts';
import {
	discard_merge_analysis,
	get_merge_analysis,
	start_merge,
	start_merge_analysis,
	valid_strategy,
	type MergeChoice,
} from './db-admin-merge.ts';
import { restore_gate_state } from './db-admin-restore-gate.ts';
import { verify_user_password } from './auth.ts';
import {
	derive_subject_secret,
	is_master_request,
	master_secret,
	request_gateway_secret,
	secret_equals,
} from './subject-secret.ts';

/** Slug de la app que tiene permiso de llamar por el plano de gateway. */
export const MANAGER_SLUG = 'database-manager';
export const MANAGER_TECHNICAL_ID = `subject-${MANAGER_SLUG}`;

export function is_db_admin_path(path: string): boolean {
	return path === '/db-admin' || path.startsWith('/db-admin/');
}

type Access =
	| { ok: true; actor: ConsoleActor; user?: ImperiumDoc }
	| { ok: false; status: number; message: string };

async function authorize(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Access> {
	const source_ip =
		req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
		req.headers.get('x-real-ip') ||
		null;

	const user = (await current_user(sql, req).catch(() => null)) as ImperiumDoc | null;
	if (user) {
		if (!is_seed_admin(user)) {
			return {
				ok: false,
				status: 403,
				message: 'El gestor de base de datos es solo para administradores.',
			};
		}
		return {
			ok: true,
			actor: {
				id: String(user._id ?? user.id ?? ''),
				label: String(user.email ?? user.name ?? 'administrador'),
				origin: 'session',
				source_ip,
			},
			user,
		};
	}

	const gateway = db_admin_gateway_access(req);
	if (gateway === 'forbidden') {
		return {
			ok: false,
			status: 403,
			message: `El plano de apps solo acepta a ${MANAGER_TECHNICAL_ID} con su secreto.`,
		};
	}
	if (gateway) {
		const disabled = await disabled_subject_slugs(store, sql).catch(
			() => new Set<string>([MANAGER_SLUG]),
		);
		if (disabled.has(MANAGER_SLUG)) {
			return {
				ok: false,
				status: 409,
				message:
					'La app Gestor de base de datos no está instalada; no hay nada que automatizar.',
			};
		}
		return { ok: true, actor: db_admin_gateway_actor(req, source_ip) };
	}

	return { ok: false, status: 401, message: 'No estás autenticado' };
}

function claimed_subject(req: Request): string {
	return (
		req.headers.get('x-imperium-subject')?.trim() ??
		req.headers.get('x-nox-kirlet-technical-id')?.trim() ??
		''
	);
}

/**
 * Quién queda en la auditoría por una credencial de gateway válida: el gestor
 * solo si se presenta como tal (con su derivado o con el maestro); el
 * maestro sin ese reclamo es una herramienta del host, no el gestor.
 */
export function db_admin_gateway_actor(
	req: Request,
	source_ip: string | null,
): ConsoleActor {
	if (claimed_subject(req) === MANAGER_TECHNICAL_ID) {
		return {
			id: MANAGER_TECHNICAL_ID,
			label: 'Gestor de base de datos (programado)',
			origin: 'app',
			source_ip,
		};
	}
	return {
		id: 'gateway-master',
		label: 'Herramienta del servidor (maestro)',
		origin: 'app',
		source_ip,
	};
}

/**
 * Credencial de gateway: `master` (cualquier modo), `manager` si el tid
 * reclamado es el gestor y el secreto es el derivado de ese tid, `forbidden`
 * si trae un secreto que no vale y `null` si no trae ninguno.
 */
export function db_admin_gateway_access(
	req: Request,
): 'master' | 'manager' | 'forbidden' | null {
	const got = request_gateway_secret(req);
	if (!got) return null;
	if (is_master_request(req)) return 'master';
	const master = master_secret();
	if (
		master &&
		claimed_subject(req) === MANAGER_TECHNICAL_ID &&
		secret_equals(got, derive_subject_secret(master, MANAGER_TECHNICAL_ID))
	) {
		return 'manager';
	}
	return 'forbidden';
}

export async function handle_db_admin(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	url: URL,
	path: string,
): Promise<Response> {
	const access = await authorize(store, sql, req);
	if (!access.ok) {
		const body = fail(access.message, access.status);
		return Response.json(body.body, { status: body.status });
	}
	const actor = access.actor;

	// Con una restauración en marcha el gestor solo lee: una sentencia de
	// escritura de la consola o un VACUUM aquí se perderían en el swap.
	const gate = restore_gate_state();
	const method_now = req.method.toUpperCase();
	if (gate.phase !== 'libre' && method_now !== 'GET' && method_now !== 'HEAD') {
		const body = fail('Hay una restauración en curso; el gestor solo deja consultar.', 503, {
			code: 'restauracion_en_curso',
		});
		return Response.json(body.body, { status: 503 });
	}

	let caps: DbAdminCapabilities;
	try {
		caps = await ensure_db_admin_objects(sql);
	} catch (err) {
		const body = fail(
			`No se pudo preparar el gestor: ${err instanceof Error ? err.message : String(err)}`,
			500,
		);
		return Response.json(body.body, { status: body.status });
	}

	const rest = path.slice('/db-admin'.length).replace(/^\/+|\/+$/g, '');
	const segments = rest ? rest.split('/') : [];
	const method = req.method.toUpperCase();

	try {
		return await route(store, sql, req, url, segments, method, actor, caps, access.user ?? null);
	} catch (err) {
		const status =
			err instanceof ConsoleError ||
			err instanceof MaintenanceError ||
			err instanceof BackupError
				? err.status
				: 500;
		const message = err instanceof Error ? err.message : String(err);
		const extra: Record<string, unknown> = {};
		if (err instanceof ConsoleError) {
			extra.code = err.code;
			extra.needs_confirmation = err.needs_confirmation;
		}
		return Response.json(fail(message, status, extra).body, { status });
	}
}

async function route(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	url: URL,
	segments: string[],
	method: string,
	actor: ConsoleActor,
	caps: DbAdminCapabilities,
	user: ImperiumDoc | null = null,
): Promise<Response> {
	const [head, ...tail] = segments;

	if (!head && method === 'GET') {
		return Response.json(
			ok(
				{
					capabilities: caps,
					tooling: await backup_tooling(),
					actor: { label: actor.label, origin: actor.origin },
				},
				'Gestor de base de datos',
			),
		);
	}

	if (head === 'health' && method === 'GET') {
		return Response.json(ok(await read_health(sql), 'Salud de la base'));
	}

	if (head === 'schemas' && method === 'GET') {
		return Response.json(ok(await list_schemas(sql), 'Esquemas'));
	}

	if (head === 'tables' && method === 'GET') {
		if (tail.length === 2) {
			return Response.json(
				ok(await describe_table(sql, tail[0]!, tail[1]!), 'Tabla'),
			);
		}
		const schema = url.searchParams.get('schema') ?? undefined;
		return Response.json(ok(await list_tables(sql, schema || undefined), 'Tablas'));
	}

	if (head === 'query' && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const result = await run_console_statement(
			sql,
			{
				sql: String(body.sql ?? ''),
				mode: body.mode as never,
				limit: body.limit as number | undefined,
				timeout_ms: body.timeout_ms as number | undefined,
				confirm: body.confirm as string | undefined,
				dry_run: Boolean(body.dry_run),
			},
			caps,
			actor,
		);
		return Response.json(ok(result, 'Sentencia ejecutada'));
	}

	if (head === 'explain' && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		// Mismo ejecutor que la consola: rol restringido, solo lectura, límite de
		// tiempo y bitácora. `EXPLAIN ANALYZE` ejecuta de verdad, así que servirlo
		// por fuera sería una puerta trasera a todas esas barreras.
		const result = await run_console_statement(
			sql,
			{
				sql: String(body.sql ?? ''),
				mode: 'read',
				timeout_ms: body.timeout_ms as number | undefined,
				explain: { analyze: Boolean(body.analyze) },
			},
			caps,
			actor,
		);
		return Response.json(
			ok(
				{
					plan: result.rows.map((row) => String(row[0] ?? '')).join('\n'),
					notices: result.notices,
					duration_ms: result.duration_ms,
				},
				'Plan de ejecución',
			),
		);
	}

	if (head === 'top-queries' && method === 'GET') {
		if (!caps.stat_statements) {
			return Response.json(
				ok(
					[],
					'pg_stat_statements no está instalado: añádelo a shared_preload_libraries y ' +
						'corre CREATE EXTENSION pg_stat_statements.',
				),
			);
		}
		return Response.json(ok(await read_top_queries(sql), 'Consultas más caras'));
	}

	if (head === 'invalid-indexes' && method === 'GET') {
		return Response.json(ok(await list_invalid_indexes(sql), 'Índices inválidos'));
	}

	if (head === 'maintenance' && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const task = await run_maintenance(
			sql,
			{
				op: body.op as never,
				target: String(body.target ?? ''),
				concurrently: Boolean(body.concurrently),
				confirm: body.confirm as string | undefined,
			},
			actor,
		);
		return Response.json(ok(task, 'Mantenimiento en curso'), { status: 202 });
	}

	if (head === 'backups' && tail[1] === 'merge') {
		return merge_analyze_route(sql, req, tail, method, actor);
	}

	if (head === 'merges') {
		return merges_route(store, sql, req, tail, method, actor, user);
	}

	if (head === 'backups' && tail[1] === 'restore') {
		return restore_route(store, sql, req, tail, method, actor, user);
	}

	if (head === 'backups') {
		return backups_route(sql, req, tail, method, actor);
	}

	if (head === 'uploads') {
		return uploads_route(sql, req, url, tail, method, actor);
	}

	if (head === 'restores') {
		return restores_route(store, sql, req, tail, method, actor, user);
	}

	if (head === 'restore-gate' && method === 'GET') {
		return Response.json(ok(restore_gate_state(), 'Candado de restauración'));
	}

	if (head === 'tasks' && method === 'GET') {
		if (tail[0]) {
			const task = get_task(tail[0]);
			if (!task) {
				return Response.json(fail('No existe ese trabajo.', 404).body, {
					status: 404,
				});
			}
			return Response.json(ok(task, 'Trabajo'));
		}
		return Response.json(ok(list_tasks(), 'Trabajos'));
	}

	if (head === 'audit' && method === 'GET') {
		if (tail[0]) {
			const entry = await read_audit_entry(sql, tail[0]);
			if (!entry) {
				return Response.json(fail('No existe esa entrada.', 404).body, {
					status: 404,
				});
			}
			return Response.json(ok(entry, 'Entrada de la bitácora'));
		}
		// `limite`/`desde`/`termino` son los nombres que manda la lista de
		// Angular; `limit`/`offset` siguen aceptándose para quien llame a mano.
		const limit = Number(
			url.searchParams.get('limite') ?? url.searchParams.get('limit') ?? 100,
		);
		const offset = Number(
			url.searchParams.get('desde') ?? url.searchParams.get('offset') ?? 0,
		);
		const term = url.searchParams.get('termino') ?? undefined;
		const [rows, total] = await Promise.all([
			read_audit(sql, { limit, offset, term }),
			count_audit(sql, term),
		]);
		return Response.json(ok(rows, 'Bitácora', total));
	}

	void store;
	return Response.json(fail('Ruta desconocida del gestor.', 404).body, {
		status: 404,
	});
}

async function backups_route(
	sql: Bun.SQL,
	req: Request,
	tail: string[],
	method: string,
	actor: ConsoleActor,
): Promise<Response> {
	if (tail.length === 0 && method === 'GET') {
		return Response.json(ok(list_backups(), 'Respaldos'));
	}

	if (tail.length === 0 && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const task = start_backup(
			sql,
			{
				label: body.label as string | undefined,
				include_attachments: body.include_attachments !== false,
				// Desde fuera solo se piden respaldos manuales o de programación;
				// `seguridad`, `subido` y `drive` los pone el núcleo.
				trigger: body.trigger === 'programado' ? 'programado' : 'manual',
				id: body.id as string | undefined,
			},
			actor,
		);
		return Response.json(ok(task, 'Respaldo en curso'), { status: 202 });
	}

	if (tail[0] === 'prune' && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const removed = await prune_backups(sql, Number(body.keep ?? 5), actor);
		return Response.json(ok({ removed }, `Se borraron ${removed.length}`));
	}

	const id = tail[0];
	if (!id) {
		return Response.json(fail('Falta el respaldo.', 400).body, { status: 400 });
	}

	if (tail.length === 1 && method === 'GET') {
		const found = find_backup(id);
		if (!found) {
			return Response.json(fail('No existe ese respaldo.', 404).body, {
				status: 404,
			});
		}
		return Response.json(ok(found.manifest, 'Respaldo'));
	}

	if (tail.length === 1 && method === 'DELETE') {
		await delete_backup(sql, id, actor);
		return Response.json(ok(null, 'Respaldo borrado'));
	}

	if (tail[1] === 'verify' && method === 'POST') {
		return Response.json(ok(await verify_backup(sql, id, actor), 'Verificación'));
	}

	if (tail[1] === 'download' && method === 'GET') {
		const found = find_backup(id);
		if (!found) {
			return Response.json(fail('No existe ese respaldo.', 404).body, {
				status: 404,
			});
		}
		// `Bun.file` transmite desde disco: un respaldo de varios GB no cabe en
		// memoria y leerlo entero tumbaría el núcleo.
		return new Response(Bun.file(found.path), {
			headers: {
				'content-type': 'application/x-tar',
				'content-length': String(found.manifest.archive_bytes),
				'content-disposition': `attachment; filename="${basename(found.path)}"`,
				'x-imperium-backup-sha256': found.manifest.archive_sha256,
			},
		});
	}

	void ARCHIVE_SUFFIX;
	return Response.json(fail('Ruta desconocida del gestor.', 404).body, {
		status: 404,
	});
}

function json_status(body: ReturnType<typeof fail>): Response {
	return Response.json(body.body, { status: body.status });
}

/** Subida por trozos (`db-admin-upload.ts`). La app del gestor también la usa (Drive). */
async function uploads_route(
	sql: Bun.SQL,
	req: Request,
	url: URL,
	tail: string[],
	method: string,
	actor: ConsoleActor,
): Promise<Response> {
	if (tail.length === 0 && method === 'GET') {
		return Response.json(ok(await upload_limits(), 'Límites de subida'));
	}
	if (tail.length === 0 && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const meta = await start_upload(
			{
				file_name: body.file_name,
				bytes: body.bytes,
				// `drive` solo lo puede declarar la app del gestor.
				origin: actor.origin === 'app' && body.origin === 'drive' ? 'drive' : 'subido',
			},
			actor,
		);
		return Response.json(ok(meta, 'Subida abierta'), { status: 201 });
	}
	const id = tail[0];
	if (!id) return json_status(fail('Falta la subida.', 400));
	if (tail.length === 1 && method === 'GET') {
		return Response.json(ok(upload_status(id), 'Subida'));
	}
	if (tail.length === 1 && method === 'PUT') {
		const offset = Number(url.searchParams.get('offset') ?? NaN);
		const chunk = new Uint8Array(await req.arrayBuffer());
		return Response.json(ok(append_chunk(id, offset, chunk), 'Trozo recibido'));
	}
	if (tail.length === 1 && method === 'DELETE') {
		abort_upload(id);
		return Response.json(ok(null, 'Subida cancelada'));
	}
	if (tail[1] === 'complete' && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const task = complete_upload(sql, id, { sha256: body.sha256, label: body.label }, actor);
		return Response.json(ok(task, 'Importando'), { status: 202 });
	}
	return json_status(fail('Ruta desconocida del gestor.', 404));
}

/** Restaurar exige la sesión de un administrador **y** su contraseña. */
async function require_password(
	store: ImperiumStore,
	sql: Bun.SQL,
	actor: ConsoleActor,
	user: ImperiumDoc | null,
	password: unknown,
): Promise<Response | null> {
	if (actor.origin !== 'session' || !user) {
		return json_status(fail('Restaurar solo se puede desde la sesión de un administrador.', 403));
	}
	const check = await verify_user_password(store, sql, user, String(password ?? ''), actor.source_ip ?? 'desconocida');
	if (!check.ok) return json_status(fail(check.message, check.status, { code: 'reautenticacion' }));
	return null;
}

async function restore_route(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	tail: string[],
	method: string,
	actor: ConsoleActor,
	user: ImperiumDoc | null,
): Promise<Response> {
	const id = tail[0]!;
	if (actor.origin !== 'session') {
		return json_status(fail('Restaurar solo se puede desde la sesión de un administrador.', 403));
	}
	if (tail[2] === 'preview' && method === 'POST') {
		return Response.json(ok(start_restore_preview(sql, id), 'Revisando el respaldo'), {
			status: 202,
		});
	}
	if (tail.length === 2 && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const denied = await require_password(store, sql, actor, user, body.password);
		if (denied) return denied;
		const record = await start_restore(
			sql,
			id,
			{
				restore_attachments: body.restore_attachments === true,
				allow_foreign: body.allow_foreign === true,
				allow_version_mismatch: body.allow_version_mismatch === true,
			},
			String(body.confirm ?? ''),
			actor,
		);
		return Response.json(ok(record, 'Restauración en curso'), { status: 202 });
	}
	return json_status(fail('Ruta desconocida del gestor.', 404));
}

/**
 * Combinar un respaldo con lo que existe (#372). Analizar no toca la base
 * activa (restaura en una temporal y compara); aplicar pide contraseña.
 */
async function merge_analyze_route(
	sql: Bun.SQL,
	req: Request,
	tail: string[],
	method: string,
	actor: ConsoleActor,
): Promise<Response> {
	if (actor.origin !== 'session') {
		return json_status(fail('Combinar solo se puede desde la sesión de un administrador.', 403));
	}
	if (tail[2] === 'analyze' && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const task = start_merge_analysis(sql, tail[0]!, {
			allow_foreign: body.allow_foreign === true,
			allow_version_mismatch: body.allow_version_mismatch === true,
		});
		return Response.json(ok(task, 'Analizando la combinación'), { status: 202 });
	}
	return json_status(fail('Ruta desconocida del gestor.', 404));
}

async function merges_route(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	tail: string[],
	method: string,
	actor: ConsoleActor,
	user: ImperiumDoc | null,
): Promise<Response> {
	if (actor.origin !== 'session') {
		return json_status(fail('Combinar solo se puede desde la sesión de un administrador.', 403));
	}
	const id = tail[0] ?? '';
	if (tail.length === 1 && method === 'GET') {
		const analysis = get_merge_analysis(id);
		if (!analysis) return json_status(fail('El análisis caducó o no existe.', 404));
		return Response.json(ok(analysis, 'Análisis de combinación'));
	}
	if (tail.length === 1 && method === 'DELETE') {
		const gone = await discard_merge_analysis(id);
		return Response.json(ok({ discarded: gone }, 'Análisis descartado'));
	}
	if (tail[1] === 'apply' && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const denied = await require_password(store, sql, actor, user, body.password);
		if (denied) return denied;
		const strategy = valid_strategy(body.strategy);
		if (!strategy) return json_status(fail('Elige qué hacer con los conflictos.', 400));
		const record = await start_merge(
			sql,
			id,
			{
				strategy,
				decisions: (body.decisions ?? {}) as Record<string, MergeChoice>,
				merge_attachments: body.merge_attachments === true,
				allow_foreign: body.allow_foreign === true,
				allow_version_mismatch: body.allow_version_mismatch === true,
			},
			String(body.confirm ?? ''),
			actor,
		);
		return Response.json(ok(record, 'Combinación en curso'), { status: 202 });
	}
	return json_status(fail('Ruta desconocida del gestor.', 404));
}

async function restores_route(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	tail: string[],
	method: string,
	actor: ConsoleActor,
	user: ImperiumDoc | null,
): Promise<Response> {
	if (tail.length === 0 && method === 'GET') {
		const rows = list_restores();
		return Response.json(ok(rows, 'Restauraciones', rows.length));
	}
	const id = tail[0]!;
	if (tail.length === 1 && method === 'GET') {
		const record = get_restore(id);
		if (!record) return json_status(fail('No existe esa restauración.', 404));
		return Response.json(ok(record, 'Restauración'));
	}
	if (tail[1] === 'undo' && method === 'POST') {
		const body = (await read_json(req)) as Record<string, unknown>;
		const denied = await require_password(store, sql, actor, user, body.password);
		if (denied) return denied;
		const record = await start_undo(sql, id, String(body.confirm ?? ''), actor);
		return Response.json(ok(record, 'Deshaciendo la restauración'), { status: 202 });
	}
	return json_status(fail('Ruta desconocida del gestor.', 404));
}

async function read_json(req: Request): Promise<unknown> {
	const text = await req.text();
	if (!text) return {};
	try {
		return JSON.parse(text);
	} catch {
		throw new ConsoleError('El cuerpo de la petición no es JSON.');
	}
}
