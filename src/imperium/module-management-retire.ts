/**
 * Retiro de la tabla `module_management` (PR #838). Ya nada la lee: las apps
 * instaladas viven en `subject_installs` y la lista de módulos sale del
 * catálogo (`catalog-modules.ts`). Antes de borrarla, una sola vez y sin pisar
 * nada que ya esté bien:
 * 1. Las apps sin fila en `subject_installs` toman el estado que les daba la
 *    tabla; si no, al borrarla contarían como desinstaladas.
 * 2. Las referencias guardadas con el id de un módulo (`module_id` de
 *    configuración, campos personalizados y listas de opciones;
 *    `related_model` de reportes) pasan a su `model_id`.
 * 3. Quita las llaves foráneas que apuntan a la tabla (solo la restricción,
 *    no las filas de las otras tablas) y luego `DROP TABLE IF EXISTS` sin
 *    CASCADE: si algo más depende de ella (una vista), falla, la tabla se
 *    queda y el núcleo sigue arrancando; nada se borra a ciegas.
 * Idempotente: sin tabla no hace nada; si se corta a la mitad, el siguiente
 * arranque repite los pasos (todos sobrescriben con el mismo valor).
 */
import type { ImperiumDoc } from './envelope.ts';
import { qident, type ImperiumStore } from './store.ts';
import { seed_install_rows_from_legacy_modules } from './subjects-admin.ts';

/** Columnas que guardaban el id de una fila de `module_management`. */
export const MODULE_ID_REFERENCES: ReadonlyArray<{ resource: string; field: string }> = [
	{ resource: 'configuration', field: 'module_id' },
	{ resource: 'custom-field-control', field: 'module_id' },
	{ resource: 'status-option-control', field: 'module_id' },
	{ resource: 'general-option-list-control', field: 'module_id' },
	{ resource: 'reports', field: 'related_model' },
];

type Sql = Pick<Bun.SQL, 'unsafe'>;

/** Esquemas donde existe la tabla (normalmente uno). */
export async function module_management_tables(sql: Sql): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT n.nspname AS schema
		   FROM pg_class c
		   JOIN pg_namespace n ON n.oid = c.relnamespace
		  WHERE c.relkind = 'r' AND c.relname = 'module_management'`,
	)) as Array<{ schema?: unknown }>;
	return rows.map((row) => String(row.schema ?? '')).filter(Boolean);
}

/** Llaves foráneas de otras tablas que apuntan a `<schema>.module_management`. */
export async function foreign_keys_to(
	sql: Sql,
	schema: string,
): Promise<Array<{ schema: string; table: string; name: string }>> {
	const rows = (await sql.unsafe(
		`SELECT n.nspname AS schema, c.relname AS "table", con.conname AS name
		   FROM pg_constraint con
		   JOIN pg_class c ON c.oid = con.conrelid
		   JOIN pg_namespace n ON n.oid = c.relnamespace
		   JOIN pg_class t ON t.oid = con.confrelid
		   JOIN pg_namespace tn ON tn.oid = t.relnamespace
		  WHERE con.contype = 'f' AND t.relname = 'module_management' AND tn.nspname = $1`,
		[schema],
	)) as Array<{ schema?: unknown; table?: unknown; name?: unknown }>;
	return rows
		.map((row) => ({ schema: String(row.schema ?? ''), table: String(row.table ?? ''), name: String(row.name ?? '') }))
		.filter((fk) => fk.schema && fk.table && fk.name && fk.table !== 'module_management');
}

/** Fila plana: columnas encima del `payload`. */
export function flatten_legacy_row(raw: Record<string, unknown>): ImperiumDoc {
	const payload =
		raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
			? (raw.payload as Record<string, unknown>)
			: {};
	const out: Record<string, unknown> = { ...payload };
	for (const [key, value] of Object.entries(raw)) {
		if (key === 'payload' || value == null) continue;
		out[key] = value;
	}
	out._id = String(raw.id ?? raw._id ?? payload._id ?? '');
	if (out._ref == null && raw.ref != null) out._ref = raw.ref;
	return out as ImperiumDoc;
}

/** id de módulo → `model_id`, solo para filas que traen ambos. */
export function legacy_module_id_map(rows: ImperiumDoc[]): Map<string, string> {
	const out = new Map<string, string>();
	for (const row of rows) {
		const id = String(row._id ?? '').trim();
		const model_id = String(row.model_id ?? '').trim();
		if (id && model_id && id !== model_id) out.set(id, model_id);
	}
	return out;
}

async function rewrite_module_refs(store: ImperiumStore, ids: Map<string, string>) {
	let changed = 0;
	if (!ids.size) return changed;
	for (const { resource, field } of MODULE_ID_REFERENCES) {
		if (!store.has(resource) || !store.is_resource_installed(resource)) continue;
		const patches: Array<{ id: string; model_id: string }> = [];
		for await (const page of store.scan(resource, { include_inactive: true })) {
			for (const doc of page) {
				const current = String(doc[field] ?? '').trim();
				const model_id = ids.get(current);
				if (model_id) patches.push({ id: String(doc._id), model_id });
			}
		}
		for (const patch of patches) {
			await store.update(resource, patch.id, { [field]: patch.model_id });
			changed++;
		}
	}
	return changed;
}

/**
 * Corre al arrancar el núcleo, antes de leer qué apps están instaladas.
 * Devuelve qué hizo (para el log); sin tabla, `dropped` queda vacío.
 */
export async function retire_module_management_table(
	store: ImperiumStore,
	sql: Bun.SQL,
): Promise<{ dropped: string[]; installs: number; refs: number }> {
	const schemas = await module_management_tables(sql);
	if (!schemas.length) return { dropped: [], installs: 0, refs: 0 };
	const rows: ImperiumDoc[] = [];
	for (const schema of schemas) {
		const found = (await sql.unsafe(
			`SELECT to_jsonb(t) AS row FROM ${qident(schema)}.module_management t`,
		)) as Array<{ row?: Record<string, unknown> }>;
		for (const item of found) if (item.row) rows.push(flatten_legacy_row(item.row));
	}
	const installs = await seed_install_rows_from_legacy_modules(store, sql, rows);
	const refs = await rewrite_module_refs(store, legacy_module_id_map(rows));
	for (const schema of schemas) {
		for (const fk of await foreign_keys_to(sql, schema)) {
			await sql.unsafe(
				`ALTER TABLE ${qident(fk.schema)}.${qident(fk.table)} DROP CONSTRAINT IF EXISTS ${qident(fk.name)}`,
			);
		}
		await sql.unsafe(`DROP TABLE IF EXISTS ${qident(schema)}.module_management`);
	}
	return { dropped: schemas, installs, refs };
}
