import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { run_batch_import } from './batch-import.ts';
import { handle_crud } from './crud.ts';
import { reset_tasks } from './db-admin-tasks.ts';
import type { ImperiumDoc } from './envelope.ts';
import {
	PRODUCT_BATCH_SYNC_MAX_ROWS,
	product_batch_status,
	reset_product_batch_jobs,
	type ProductBatchJob,
} from './product-batch-job.ts';
import { http_deadline_ms, with_deadline } from './sql-client.ts';
import { guard_store_insert, type ImperiumStore } from './store.ts';

// #506 (productos): un Excel de ~4 300 filas no cabe en el plazo HTTP. La carga
// grande contesta 202, guarda creados/actualizados/fallidos y el error de cada
// fila, y no deja correr otra a la vez. Una segunda pasada casa por código.

type Body = {
	data: ProductBatchJob[];
	message: string;
	error?: string;
	summary?: { created: number; updated: number; failed: number; successful: number };
	errors?: Array<{ row: number; errors: string[] }>;
	dry_run?: boolean;
	simulation_omitted?: boolean;
};

type Row = { _id: string; name?: string; codigo?: string };

function product_store(delay_first_ms = 0) {
	const rows: Row[] = [];
	let n = 0;
	let inserts = 0;
	const store = {
		rows,
		has: (resource: string) => resource === 'products',
		column_names: () => new Set(['codigo', 'name', 'familia', 'atributos_json']),
		field_refs: () => ({}),
		resource_for_model: () => null,
		find_id: async (_resource: string, id: string) => rows.find((row) => row._id === id) ?? null,
		find_many: async (_resource: string, opts: { where: Record<string, unknown> }) => {
			const [[field, value]] = Object.entries(opts.where);
			const found = rows.filter((row) => (row as Record<string, unknown>)[field] === value);
			return { rows: found.slice(0, 2) };
		},
		insert: async (_resource: string, doc: ImperiumDoc) => {
			inserts += 1;
			if (delay_first_ms && inserts === 1) await Bun.sleep(delay_first_ms);
			guard_store_insert('products', doc);
			const saved = { ...doc, _id: `grokcito-${++n}` };
			rows.push(saved);
			return saved;
		},
		update: async (_resource: string, id: string, doc: ImperiumDoc) => {
			const row = rows.find((item) => item._id === id);
			if (!row) return null;
			Object.assign(row, doc, { _id: id });
			return row;
		},
	};
	return store;
}

function put(resource: string, rows: unknown[], query = '') {
	const url = new URL(`http://core/api/${resource}/batch${query}`);
	const req = new Request(url, {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ rows }),
	});
	return { req, url };
}

async function batch(store: ImperiumStore, resource: string, rows: unknown[], query = '') {
	const { req, url } = put(resource, rows, query);
	const res = await handle_crud(store, req, url, resource, '/batch', null);
	if (!res) throw new Error('sin respuesta');
	return { status: res.status, body: (await res.json()) as Body };
}

async function estado(store: ImperiumStore, id = '') {
	const url = new URL(`http://core/api/products/batch/estado${id ? `?id=${id}` : ''}`);
	const req = new Request(url, { method: 'GET' });
	const res = await handle_crud(store, req, url, 'products', '/batch/estado', null);
	if (!res) throw new Error('sin respuesta');
	return { status: res.status, body: (await res.json()) as Body };
}

async function hasta_que_termine(store: ImperiumStore, id: string): Promise<ProductBatchJob> {
	for (let i = 0; i < 400; i++) {
		const { body } = await estado(store, id);
		const job = body.data[0];
		if (job && job.estado !== 'en_curso') return job;
		await Bun.sleep(10);
	}
	throw new Error('la importación no terminó');
}

function archivo_grande() {
	const rows: Array<Record<string, unknown>> = [];
	for (let i = 0; i < PRODUCT_BATCH_SYNC_MAX_ROWS; i++) {
		rows.push({ codigo: `GROK-${i}`, name: `Grokcito ${i}` });
	}
	rows.push({ codigo: 'GROK-0', name: 'Grokcito repetido' });
	rows.push({ codigo: 'GROK-SIN-NOMBRE', name: '' });
	return rows;
}

describe('importación grande de productos en segundo plano', () => {
	const deadline_env = process.env.CORE_HTTP_DEADLINE_MS;
	beforeEach(() => {
		reset_tasks();
		reset_product_batch_jobs();
	});
	afterEach(() => {
		if (deadline_env === undefined) delete process.env.CORE_HTTP_DEADLINE_MS;
		else process.env.CORE_HTTP_DEADLINE_MS = deadline_env;
	});

	test('un lote chico sigue en la misma respuesta', async () => {
		const store = product_store();
		const { status, body } = await batch(store as unknown as ImperiumStore, 'products', [
			{ codigo: 'GROK-1', name: 'Grokcito uno' },
			{ codigo: 'GROK-2', name: 'Grokcito dos' },
		]);
		expect(status).toBe(200);
		expect(body.summary).toMatchObject({ created: 2, updated: 0, failed: 0 });
		expect(body.data).toEqual([]);
		expect(store.rows).toHaveLength(2);
	});

	test('la simulación chica no se omite', async () => {
		const store = product_store();
		const { status, body } = await batch(
			store as unknown as ImperiumStore,
			'products',
			[{ codigo: 'GROK-1', name: 'Grokcito uno' }],
			'?dry_run=1',
		);
		expect(status).toBe(200);
		expect(body.dry_run).toBe(true);
		expect(body.simulation_omitted).toBeUndefined();
		expect(store.rows).toHaveLength(0);
	});

	test('un archivo grande contesta 202 antes del plazo, guarda el error de cada fila y no duplica el código', async () => {
		process.env.CORE_HTTP_DEADLINE_MS = '40';
		const store = product_store(400);
		const started = await with_deadline(
			batch(store as unknown as ImperiumStore, 'products', archivo_grande()),
			http_deadline_ms(),
		);
		expect(started.status).toBe(202);
		const job0 = started.body.data[0]!;
		expect(job0).toMatchObject({
			kind: 'product_batch',
			estado: 'en_curso',
			resource: 'products',
			total: PRODUCT_BATCH_SYNC_MAX_ROWS + 2,
			resultado: null,
		});
		expect(job0.id).toBeTruthy();

		const again = await batch(store as unknown as ImperiumStore, 'products', archivo_grande());
		expect(again.status).toBe(409);
		expect(again.body.error).toBe('product_batch_en_curso');
		expect(again.body.data[0]?.id).toBe(job0.id);

		const running = await estado(store as unknown as ImperiumStore, job0.id);
		expect(running.status).toBe(200);
		expect(running.body.data[0]?.estado).toBe('en_curso');

		const job = await hasta_que_termine(store as unknown as ImperiumStore, job0.id);
		expect(job.estado).toBe('terminado');
		expect(job.resultado?.summary).toMatchObject({
			created: PRODUCT_BATCH_SYNC_MAX_ROWS,
			updated: 1,
			failed: 1,
		});
		const errors = job.resultado?.errors as Array<{ errors: string[] }>;
		expect(errors).toHaveLength(1);
		expect(errors[0]?.errors.join(' ')).toContain('Debes definir un nombre');
		expect(store.rows.filter((row) => row.codigo === 'GROK-0')).toHaveLength(1);
		expect(store.rows.find((row) => row.codigo === 'GROK-0')?.name).toBe('Grokcito repetido');
		expect(store.rows.some((row) => row.codigo === 'GROK-SIN-NOMBRE')).toBe(false);

		const listed = await estado(store as unknown as ImperiumStore);
		expect(listed.body.data[0]?.id).toBe(job.id);
		expect(listed.body.message).toContain('1 con errores');

		const replay = await batch(store as unknown as ImperiumStore, 'products', [
			{ codigo: 'GROK-0', name: 'Grokcito otra vez' },
		]);
		expect(replay.status).toBe(200);
		expect(replay.body.summary).toMatchObject({ created: 0, updated: 1, failed: 0 });
		expect(store.rows.filter((row) => row.codigo === 'GROK-0')).toHaveLength(1);
	});

	test('la simulación de un archivo grande no recorre las filas', async () => {
		const store = product_store();
		const { status, body } = await batch(
			store as unknown as ImperiumStore,
			'products',
			archivo_grande(),
			'?dry_run=1',
		);
		expect(status).toBe(200);
		expect(body.simulation_omitted).toBe(true);
		expect(body.dry_run).toBeUndefined();
		expect(store.rows).toHaveLength(0);
	});

	test('la lista de precios no entra al trabajo de productos', async () => {
		const store = product_store();
		await expect(
			batch(store as unknown as ImperiumStore, 'lista-de-precios', archivo_grande()),
		).rejects.toThrow('Elige una lista de precios.');
		expect((await estado(store as unknown as ImperiumStore)).body.data).toEqual([]);
	});

	test('el estado de un trabajo que ya no existe es 404', async () => {
		const store = product_store();
		expect((await estado(store as unknown as ImperiumStore, 'product-batch-viejo')).status).toBe(404);
		expect(product_batch_status('product-batch-viejo').status).toBe(404);
	});

	test('dos filas con el mismo código no crean dos productos aunque la lectura no vea el alta', async () => {
		const created: Array<Record<string, unknown>> = [];
		const store = {
			column_names: () => new Set(['codigo', 'name']),
			field_refs: () => ({}),
			find_id: async () => null,
			find_many: async () => ({ rows: [] }),
		};
		const result = (await run_batch_import({
			store: store as never,
			resource: 'products',
			rows: [
				{ codigo: 'GROK-1', name: 'Grokcito uno' },
				{ codigo: '1,000', name: 'Grokcito mil' },
				{ codigo: 'GROK-1', name: 'Grokcito uno corregido' },
			],
			match_field: null,
			persist_create: async (doc) => {
				const saved = { ...doc, _id: `nuevo-${created.length + 1}` };
				created.push(saved);
				return saved;
			},
			persist_update: async (id, doc) => ({ ...doc, _id: id }),
		})) as { summary: { created: number; updated: number; failed: number } };
		expect(result.summary).toMatchObject({ created: 2, updated: 1, failed: 0 });
		expect(created.map((row) => row.codigo)).toEqual(['GROK-1', '1000']);
	});

	test('si el alta choca con el código, la fila actualiza el producto que ya está', async () => {
		const existing = [{ _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Grokcito viejo', codigo: 'GROK-1' }];
		let armed = false;
		const store = {
			column_names: () => new Set(['codigo', 'name']),
			field_refs: () => ({}),
			find_id: async () => null,
			find_many: async () => ({ rows: armed ? existing : [] }),
		};
		const updated: string[] = [];
		const result = (await run_batch_import({
			store: store as never,
			resource: 'products',
			rows: [{ codigo: 'GROK-1', name: 'Grokcito nuevo' }],
			match_field: null,
			persist_create: async () => {
				armed = true;
				throw Object.assign(new Error('duplicate key value violates unique constraint'), { errno: '23505' });
			},
			persist_update: async (id, doc) => {
				updated.push(id);
				return { ...doc, _id: id };
			},
		})) as { summary: { created: number; updated: number; failed: number } };
		expect(result.summary).toMatchObject({ created: 0, updated: 1, failed: 0 });
		expect(updated).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaa']);
	});
});
