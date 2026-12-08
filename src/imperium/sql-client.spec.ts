import { afterAll, describe, expect, test } from 'bun:test';
import { is_stale_plan, open_core_sql, request_with_received_body, with_deadline } from './sql-client.ts';

const DATABASE_URL =
	process.env.DATABASE_URL ??
	'postgres://imperium:imperium@127.0.0.1:5434/imperium_core';

async function postgres_responde(): Promise<boolean> {
	let sql: Bun.SQL | undefined;
	try {
		sql = new Bun.SQL(DATABASE_URL, {
			max: 1,
			idleTimeout: 0,
			connectionTimeout: 2,
		});
		await sql.unsafe('SELECT 1');
		return true;
	} catch {
		return false;
	} finally {
		await sql?.close({ timeout: 1 }).catch(() => {});
	}
}

const has_db = await postgres_responde();

if (has_db) {
	describe('open_core_sql', () => {
		const sql = open_core_sql(DATABASE_URL, { query_timeout_ms: 400 });

		afterAll(async () => {
			await sql.close({ timeout: 1 });
		});

		test('una consulta que no vuelve se rechaza y la siguiente sí corre', async () => {
			await expect(sql.unsafe('SELECT pg_sleep(5)')).rejects.toThrow(/no respondió/);
			const rows = (await sql.unsafe('SELECT 1 AS n')) as Array<{ n: number }>;
			expect(rows[0]?.n).toBe(1);
		}, { timeout: 20_000 });

		test('más llamadas que conexiones no corrompen las lecturas', async () => {
			// Bun 1.3.14 sin turno: «Failed to read data» y el pool colgado.
			const wide = open_core_sql(DATABASE_URL, { max: 10, query_timeout_ms: 5_000 });
			const read = async (k: number) => {
				if (k % 3 === 0) {
					const rows = (await wide.unsafe(
						"SELECT technical_id, installed FROM (VALUES ('subject-almacen', true), ('subject-pos', true)) t(technical_id, installed)",
					)) as Array<{ technical_id: string; installed: boolean }>;
					return rows.some((row) => row.technical_id === 'subject-almacen' && row.installed === true);
				}
				if (k % 3 === 1) {
					const n = 50 + (k % 100);
					const rows = (await wide.unsafe(
						'SELECT g AS id, md5(g::text) AS v FROM generate_series(1, 200) g WHERE g <= $1',
						[n],
					)) as Array<{ id: number; v: string }>;
					return rows.length === n && typeof rows[0]?.v === 'string';
				}
				const rows = (await wide.unsafe('SELECT pg_sleep(0.002), $1::int AS k', [k])) as Array<{
					k: number;
				}>;
				return rows[0]?.k === k;
			};
			try {
				let next = 0;
				const worker = async () => {
					const seen: boolean[] = [];
					while (next < 3_000) seen.push(await read(next++));
					return seen;
				};
				const results = (await Promise.all(Array.from({ length: 50 }, worker))).flat();
				expect(results.length).toBe(3_000);
				expect(results.every(Boolean)).toBe(true);
			} finally {
				await wide.close({ timeout: 1 });
			}
		}, { timeout: 30_000 });

		test('#436: tras un ALTER TABLE en caliente las altas y ediciones con RETURNING * siguen', async () => {
			// «Reindexar todo» (#396) agrega search_all con el pool vivo; las conexiones que ya
			// tenían preparado el INSERT … RETURNING * daban 0A000 «cached plan must not change
			// result type» hasta reiniciar el núcleo.
			const pool = open_core_sql(DATABASE_URL, { max: 3, query_timeout_ms: 5_000 });
			const table = `public.qa436_${Math.random().toString(36).slice(2, 8)}`;
			const insert = (id: string) =>
				pool.unsafe(`INSERT INTO ${table} (id, nombre) VALUES ($1, $2) RETURNING *`, [id, `n-${id}`]);
			const update = (id: string) =>
				pool.unsafe(`UPDATE ${table} SET nombre = $2 WHERE id = $1 RETURNING *`, [id, `e-${id}`]);
			try {
				await pool.unsafe(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, nombre TEXT)`);
				// Varias en paralelo: cada conexión del pool deja su plan preparado.
				await Promise.all(Array.from({ length: 9 }, (_, i) => insert(`a${i}`)));
				await Promise.all(Array.from({ length: 9 }, (_, i) => update(`a${i}`)));
				await pool.unsafe(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS search_all TEXT`);
				const altas = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => insert(`b${i}`)));
				const ediciones = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => update(`a${i}`)));
				const fallas = [...altas, ...ediciones]
					.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
					.map((r) => String((r.reason as Error)?.message ?? r.reason));
				expect(fallas).toEqual([]);
				const fila = ((await insert('c0')) as Array<Record<string, unknown>>)[0];
				expect(Object.keys(fila ?? {}).sort()).toEqual(['id', 'nombre', 'search_all']);
				// Dentro de una transacción (alta de pedido con sus líneas) también.
				await pool.unsafe(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS extra TEXT`);
				await Promise.all(
					Array.from({ length: 6 }, (_, i) =>
						pool.begin(async (tx) => {
							await tx.unsafe(`INSERT INTO ${table} (id, nombre) VALUES ($1, 'tx') RETURNING *`, [`t${i}`]);
						}),
					),
				);
				const n = (await pool.unsafe(`SELECT count(*)::int AS n FROM ${table}`)) as Array<{ n: number }>;
				expect(n[0]?.n).toBe(25);
			} finally {
				await pool.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
				await pool.close({ timeout: 1 });
			}
		}, { timeout: 30_000 });
	});
} else {
	describe.skip('open_core_sql (sin postgres)', () => {
		test('omitido sin base', () => {});
	});
}

describe('is_stale_plan (#436)', () => {
	test('reconoce el 0A000 de Postgres y nada más', () => {
		const pg = Object.assign(new Error('cached plan must not change result type'), {
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '0A000',
		});
		expect(is_stale_plan(pg)).toBe(true);
		expect(is_stale_plan({ errno: '0A000', message: 'x' })).toBe(true);
		expect(is_stale_plan(new Error('cached plan must not change result type'))).toBe(true);
		expect(is_stale_plan(Object.assign(new Error('duplicate key'), { errno: '23505' }))).toBe(false);
		expect(is_stale_plan(null)).toBe(false);
	});
});

function deadline_failure(err: unknown): Response {
	const failure = err as { status?: number };
	const message = err instanceof Error ? err.message : String(err);
	const status =
		typeof failure.status === 'number' && failure.status >= 400 && failure.status < 600
			? failure.status
			: 500;
	return Response.json({ error: message, message }, { status });
}

function slow_multipart(payload: string, pause_ms: number): {
	body: ReadableStream<Uint8Array>;
	boundary: string;
} {
	const boundary = '----imperiumslow';
	const enc = new TextEncoder();
	const head =
		`--${boundary}\r\n` +
		'Content-Disposition: form-data; name="archivo"; filename="lento.txt"\r\n' +
		'Content-Type: text/plain\r\n\r\n';
	const tail = `\r\n--${boundary}--\r\n`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			controller.enqueue(enc.encode(head));
			const step = Math.max(1, Math.ceil(payload.length / 4));
			for (let i = 0; i < payload.length; i += step) {
				await Bun.sleep(pause_ms);
				controller.enqueue(enc.encode(payload.slice(i, i + step)));
			}
			controller.enqueue(enc.encode(tail));
			controller.close();
		},
	});
	return { body, boundary };
}

describe('with_deadline', () => {
	test('un fetch que no termina igual entrega JSON y cierra', async () => {
		const server = Bun.serve({
			port: 0,
			async fetch() {
				try {
					return await with_deadline(new Promise<Response>(() => {}), 300);
				} catch (err) {
					return deadline_failure(err);
				}
			},
		});
		try {
			const res = await fetch(server.url, { signal: AbortSignal.timeout(2000) });
			expect(res.status).toBe(503);
			const body = (await res.json()) as { message?: string };
			expect(body.message).toContain('no terminó');
		} finally {
			server.stop(true);
		}
	});

	test('una subida lenta no recibe 503 mientras los bytes siguen llegando', async () => {
		const deadline_ms = 400;
		const payload = 'lento-ok';
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				try {
					const ready = await request_with_received_body(req);
					return await with_deadline(
						(async () => {
							const form = await ready.formData();
							const file = form.get('archivo');
							const text = file instanceof Blob ? await file.text() : String(file ?? '');
							return Response.json({ text });
						})(),
						deadline_ms,
					);
				} catch (err) {
					return deadline_failure(err);
				}
			},
		});
		const { body, boundary } = slow_multipart(payload, 300);
		const started = Date.now();
		try {
			const res = await fetch(server.url, {
				method: 'POST',
				headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
				body,
			});
			const elapsed = Date.now() - started;
			expect(res.status).toBe(200);
			expect(elapsed).toBeGreaterThan(deadline_ms);
			const json = (await res.json()) as { text?: string; code?: string };
			expect(json.text).toBe(payload);
			expect(json.code).toBeUndefined();
		} finally {
			server.stop(true);
		}
	}, 10_000);

	test('con el cuerpo ya recibido un handler colgado sigue en 503', async () => {
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				try {
					const ready = await request_with_received_body(req);
					return await with_deadline(
						(async () => {
							const text = await ready.text();
							if (text !== 'listo') {
								return Response.json({ message: 'cuerpo inesperado' }, { status: 400 });
							}
							return await new Promise<Response>(() => {});
						})(),
						300,
					);
				} catch (err) {
					return deadline_failure(err);
				}
			},
		});
		const started = Date.now();
		try {
			const res = await fetch(server.url, {
				method: 'POST',
				headers: { 'content-type': 'text/plain' },
				body: 'listo',
				signal: AbortSignal.timeout(2000),
			});
			expect(res.status).toBe(503);
			expect(Date.now() - started).toBeLessThan(1500);
			const json = (await res.json()) as { message?: string };
			expect(json.message).toContain('no terminó');
		} finally {
			server.stop(true);
		}
	});

	test('el servidor recibe el cuerpo antes de arrancar el plazo', async () => {
		const src = await Bun.file(new URL('../server.ts', import.meta.url)).text();
		const receive = src.indexOf('await request_with_received_body(req)');
		const deadline = src.indexOf('await with_deadline(');
		expect(receive).toBeGreaterThan(-1);
		expect(deadline).toBeGreaterThan(receive);
	});
});
