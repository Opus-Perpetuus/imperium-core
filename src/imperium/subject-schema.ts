/**
 * Aplica el DDL que publica la app en GET /schema. No borra datos.
 */
import {
	SchemaDdlBuilder,
	pg_schema_name,
	type KirletSchemaBundle,
} from '@opus-perpetuus/imperium-core-kit';
import { FEATURE_MAP_TEST_COLUMN_DDL } from './feature-map-test.ts';

const ddl = new SchemaDdlBuilder();

async function ensure_tracking(sql: Bun.SQL): Promise<void> {
	await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS public.subject_schema_versions (
      technical_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      tables JSONB NOT NULL DEFAULT '[]'::jsonb,
      ${FEATURE_MAP_TEST_COLUMN_DDL}
    )
  `);
}

/**
 * Tablas que el núcleo retiró (PR #838: `module_management`). Una imagen vieja de la
 * app las sigue declarando en /schema; sin este filtro, cada install-schemas las
 * volvía a crear y cada arranque las tiraba otra vez.
 */
export const RETIRED_SUBJECT_TABLES: ReadonlySet<string> = new Set(['module_management']);

/** El bundle sin las tablas retiradas ni llaves foráneas hacia ellas. */
export function without_retired_tables(bundle: KirletSchemaBundle): KirletSchemaBundle {
	const retired = (name: unknown) => RETIRED_SUBJECT_TABLES.has(String(name ?? ''));
	if (!bundle.tables.some((t) => retired(t.name) || t.columns.some((c) => retired(c.references?.table)))) {
		return bundle;
	}
	return {
		...bundle,
		tables: bundle.tables
			.filter((t) => !retired(t.name))
			.map((t) => ({
				...t,
				columns: t.columns.map((c) => {
					if (!retired(c.references?.table)) return c;
					const { references: _fk, ...rest } = c;
					return rest;
				}),
			})),
	};
}

export async function apply_subject_schema_bundle(
	sql: Bun.SQL,
	raw_bundle: KirletSchemaBundle,
): Promise<void> {
	const bundle = without_retired_tables(raw_bundle);
	await ensure_tracking(sql);
	const { statements } = ddl.build_with_warnings(bundle);
	for (const stmt of statements) {
		await sql.unsafe(stmt);
	}
	const names = bundle.tables.map((t) => t.name);
	await sql.unsafe(
		`INSERT INTO public.subject_schema_versions (technical_id, version, tables)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (technical_id) DO UPDATE SET
       version = GREATEST(public.subject_schema_versions.version, EXCLUDED.version),
       applied_at = NOW(),
       tables = EXCLUDED.tables`,
		// Bun.SQL ya codifica el jsonb: con `JSON.stringify` quedaba un string.
		[bundle.technicalId, bundle.version, names],
	);
}

/**
 * El DDL va al esquema de `bundle.technicalId`, que lo decide la app al
 * responder `/schema`; si no es la que se instala, escribiría en el de otra.
 * Devuelve el motivo del rechazo, o `null` si coincide.
 */
export function schema_bundle_mismatch(
	bundle: KirletSchemaBundle,
	technical_id: string,
): string | null {
	const got = String(bundle?.technicalId ?? '');
	return got === technical_id
		? null
		: `El esquema que publicó ${technical_id} es de «${got || '(sin technicalId)'}»; no se aplica.`;
}

export async function apply_subject_schema_from_url(
	sql: Bun.SQL,
	technical_id: string,
	base_url: string,
): Promise<{ ok: boolean; error?: string; schema?: string }> {
	const base = base_url.replace(/\/$/, '');
	let last_error = 'unreachable';
	for (let i = 0; i < 30; i++) {
		try {
			const res = await fetch(`${base}/schema`, {
				signal: AbortSignal.timeout(2000),
			});
			if (!res.ok) {
				last_error = `http_${res.status}`;
			} else {
				const bundle = (await res.json()) as KirletSchemaBundle;
				const mismatch = schema_bundle_mismatch(bundle, technical_id);
				if (mismatch) return { ok: false, error: mismatch };
				await apply_subject_schema_bundle(sql, bundle);
				return { ok: true, schema: pg_schema_name(technical_id) };
			}
		} catch (err) {
			last_error = String(err);
		}
		await Bun.sleep(1000);
	}
	return { ok: false, error: last_error };
}
