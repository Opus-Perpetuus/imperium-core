/**
 * Filtros de GET /debug-log contra Postgres real (bug 10-dic: request_result=error
 * daba 400 `invalid input syntax for type integer: "{request_context,response,status_code}"`).
 * La guarda de texto corre siempre; la parte SQL solo con DEBUG_LOG_PG_URL
 * (o FEATURE_MAP_TEST_PG_URL), una base desechable:
 *
 *   DEBUG_LOG_PG_URL=postgres://postgres@127.0.0.1:55439/dbglog bun test src/imperium/debug-log-filters.pg.spec.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { parse_debug_log_filter } from './debug-log-flow.ts';
import { open_core_sql } from './sql-client.ts';
import {
	debug_log_filter_sql,
	debug_log_filter_values_sql,
	debug_log_list_select_sql,
	debug_log_sort_sql,
	debug_payload_expr,
	normalize_debug_request_result,
	payload_text_expr,
} from './store.ts';

const RESULTS = ['', 'info', 'success', 'warning', 'error', 'ok', 'danger', 'redirect', 'error,success', 'info,warning', 'otro'];
const LEVELS = ['', 'request', 'error', 'request,error'];
const SORTS = ['createdAt', 'level', 'message', 'origin.file', 'request_context.response.status_code', 'request_context.response.duration_ms'];
const EXTRAS = ['', 'search=api', 'user=ana', 'origin_file=express', 'date_from=2026-12-01&date_to=2026-12-31'];

function url_for(result: string, level: string, extra: string): URL {
	const q = new URLSearchParams('page=1&size=50');
	if (result) q.set('request_result', result);
	if (level) q.set('level', level);
	return new URL(`http://x/api/debug-log?${q}${extra ? `&${extra}` : ''}`);
}

describe('debug-log SQL: casts sobre el valor, no sobre la ruta', () => {
	test('expresiones JSONB salen entre paréntesis', () => {
		expect(debug_payload_expr('request_context.response.status_code')).toBe("(payload #>> '{request_context,response,status_code}')");
		expect(payload_text_expr('a.b').startsWith('(')).toBe(true);
	});

	test('ninguna combinación castea una ruta o llave literal', () => {
		for (const result of RESULTS)
			for (const level of LEVELS)
				for (const extra of EXTRAS) {
					const params: unknown[] = [];
					const where = debug_log_filter_sql(parse_debug_log_filter(url_for(result, level, extra)), params);
					for (const sort of SORTS) {
						const sql = `${where} ORDER BY ${debug_log_sort_sql(sort, 'DESC')}`;
						expect(sql).not.toMatch(/'\{[^']*\}'::/);
						expect(sql).not.toMatch(/->>? '[^']*'::/);
					}
				}
	});

	test('alias de request_result se normalizan', () => {
		expect(['ok', 'DANGER', 'redirect', 'notice', 'error'].map(normalize_debug_request_result)).toEqual([
			'success',
			'error',
			'warning',
			'warning',
			'error',
		]);
	});
});

const URL_PG = process.env.DEBUG_LOG_PG_URL ?? process.env.FEATURE_MAP_TEST_PG_URL ?? '';
const d = URL_PG ? describe : describe.skip;

type Row = { id: string; level: string; status?: number | string; result?: string; file: string; user: string; at: string };
const ROWS: Row[] = [
	{ id: 'i1', level: 'request', status: 101, file: 'express.ts', user: 'ana', at: '2026-12-10T10:00:00Z' },
	{ id: 's1', level: 'request', status: 200, result: 'success', file: 'express.ts', user: 'ana', at: '2026-12-10T10:01:00Z' },
	{ id: 's2', level: 'request', status: '204', file: 'otro.ts', user: 'beto', at: '2026-12-10T10:02:00Z' },
	{ id: 's3', level: 'request', result: 'ok', file: 'express.ts', user: 'ana', at: '2026-12-10T10:03:00Z' },
	{ id: 'w1', level: 'request', status: 302, file: 'express.ts', user: 'ana', at: '2026-12-10T10:04:00Z' },
	{ id: 'w2', level: 'request', status: 400, result: 'warning', file: 'express.ts', user: 'ana', at: '2026-12-10T10:05:00Z' },
	{ id: 'e1', level: 'request', status: 404, file: 'express.ts', user: 'ana', at: '2026-12-10T10:06:00Z' },
	{ id: 'e2', level: 'error', status: 500, result: 'error', file: 'express.ts', user: 'beto', at: '2026-12-10T10:07:00Z' },
	{ id: 'e3', level: 'request', result: 'danger', file: 'express.ts', user: 'ana', at: '2026-12-10T10:08:00Z' },
	{ id: 'x1', level: 'request', status: 'n/a', result: 'otro', file: 'express.ts', user: 'ana', at: '2026-11-10T10:09:00Z' },
	{ id: 'n1', level: 'info', file: 'boot.ts', user: 'ana', at: '2026-12-10T10:10:00Z' },
];
const EXPECTED: Record<string, string[]> = {
	info: ['i1'],
	success: ['s1', 's2', 's3'],
	ok: ['s1', 's2', 's3'],
	warning: ['w1', 'w2'],
	redirect: ['w1', 'w2'],
	error: ['e1', 'e2', 'e3'],
	danger: ['e1', 'e2', 'e3'],
	'error,success': ['e1', 'e2', 'e3', 's1', 's2', 's3'],
	'info,warning': ['i1', 'w1', 'w2'],
	otro: ['x1'],
};

d('debug-log filtros en Postgres real', () => {
	let sql: Bun.SQL;
	const T = 'public.debug_log_filters_spec';

	beforeAll(async () => {
		sql = open_core_sql(URL_PG, { max: 1 });
		await sql.unsafe(`DROP TABLE IF EXISTS ${T}`);
		await sql.unsafe(`CREATE TABLE ${T} (id TEXT PRIMARY KEY, name TEXT, created_at TIMESTAMPTZ, is_active BOOLEAN, search_field TEXT, created_by TEXT, payload JSONB)`);
		for (const r of ROWS) {
			const response: Record<string, unknown> = { duration_ms: 5 };
			if (r.status !== undefined) response.status_code = r.status;
			if (r.result) response.result = r.result;
			const payload = {
				level: r.level,
				message: `GET /api/${r.id}`,
				origin: { file: r.file, display: r.file },
				request_context: { method: 'GET', url: `/api/${r.id}`, user: { name: r.user }, response },
			};
			await sql.unsafe(`INSERT INTO ${T} VALUES ($1, $1, $2, true, $3, $4, ($5::text)::jsonb)`, [r.id, r.at, `api ${r.id}`, r.user, JSON.stringify(payload)]);
		}
	});

	afterAll(async () => {
		await sql?.unsafe(`DROP TABLE IF EXISTS ${T}`);
		await sql?.close();
	});

	test('request_result: cada valor y combinación trae las filas correctas', async () => {
		for (const [result, ids] of Object.entries(EXPECTED)) {
			const params: unknown[] = [];
			const where = debug_log_filter_sql(parse_debug_log_filter(url_for(result, '', '')), params);
			const rows = (await sql.unsafe(`SELECT id FROM ${T}${where} ORDER BY id`, params)) as Array<{ id: string }>;
			expect({ result, ids: rows.map((r) => r.id) }).toEqual({ result, ids: [...ids].sort() });
		}
	});

	test('datalist de Usuario y Archivo origen: valores reales con conteo, filtrables', async () => {
		const run = async (field: 'user' | 'origin_file', q: string) => {
			const params: unknown[] = [];
			return (await sql.unsafe(debug_log_filter_values_sql(T, field, q, params), params)) as Array<{ v: string; n: number }>;
		};
		expect((await run('user', '')).map((r) => [r.v, r.n])).toEqual([['ana', 9], ['beto', 2]]);
		expect((await run('user', 'BE')).map((r) => r.v)).toEqual(['beto']);
		expect((await run('origin_file', '')).map((r) => [r.v, r.n])).toEqual([['express.ts', 9], ['boot.ts', 1], ['otro.ts', 1]]);
	});

	test('la consulta de Yael (error + request, sort createdAt desc) responde', async () => {
		const params: unknown[] = [];
		const url = new URL('http://x/api/debug-log?page=1&size=50&request_result=error&level=request&sort=createdAt&dir=desc');
		const where = debug_log_filter_sql(parse_debug_log_filter(url), params);
		const rows = (await sql.unsafe(
			`SELECT ${debug_log_list_select_sql()} FROM ${T}${where} ORDER BY ${debug_log_sort_sql('createdAt', 'DESC')} LIMIT 50`,
			params,
		)) as Array<{ id: string }>;
		expect(rows.map((r) => r.id)).toEqual(['e3', 'e1']);
	});

	test('todas las combinaciones de filtros × orden corren sin error', async () => {
		let n = 0;
		for (const result of RESULTS)
			for (const level of LEVELS)
				for (const extra of EXTRAS) {
					const params: unknown[] = [];
					const where = debug_log_filter_sql(parse_debug_log_filter(url_for(result, level, extra)), params);
					await sql.unsafe(`SELECT count(*)::int AS n FROM ${T}${where}`, params);
					for (const sort of SORTS)
						for (const dir of ['ASC', 'DESC'] as const) {
							await sql.unsafe(`SELECT ${debug_log_list_select_sql()} FROM ${T}${where} ORDER BY ${debug_log_sort_sql(sort, dir)} LIMIT 50`, params);
							n++;
						}
				}
		expect(n).toBe(RESULTS.length * LEVELS.length * EXTRAS.length * SORTS.length * 2);
	});
});
