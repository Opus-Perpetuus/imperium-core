/**
 * #510: imprimir un lote ya no hace una consulta por registro. Los pedidos se
 * leen por bloque de ids (en orden y con repetidos), las rutas una vez por
 * lote, el historial de dispositivos en una consulta, el mismo adjunto una vez
 * por render y el QR se genera una vez por payload (mismos bytes).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import seeds from './pedido-report-seeds.json';
import {
	build_report_qr_payload,
	clear_qr_cache,
	prefetch_qr_data_urls,
	qr_data_url_cached,
	qr_payload_to_data_url,
	shutdown_qr_pool,
} from './report-qr.ts';
import { interpolate_report_records, iter_report_record_pages, render_report_from_pages } from './reports-flow.ts';
import type { ImperiumStore } from './store.ts';

afterAll(() => shutdown_qr_pool());

const hex = (n: number) => `e0${String(n).padStart(22, '0')}`;
const PEDIDOS: ImperiumDoc[] = Array.from({ length: 30 }, (_, i) => ({
	_id: hex(i),
	name: `PEDIDO-${i}`,
	folio_interno: String(30000 + i),
	contacto: { _id: `c${i % 3}`, name: `CLIENTE ${i % 3}` },
	articulos: [{ cantidad: 1, precio: 2, product: { name: 'P', codigo: 'C' } }],
}));

type Log = { find_id: string[]; find_many: Array<{ resource: string; ids?: string[]; where?: unknown; take?: number }> };

function fake_store(log: Log, extra: Partial<Record<string, unknown>> = {}): ImperiumStore {
	return {
		has: () => true,
		is_resource_installed: (r: string) => r !== 'products',
		async find_id(resource: string, id: string) {
			log.find_id.push(`${resource}:${id}`);
			if (id === 'ref----P-REF') return PEDIDOS[5];
			return PEDIDOS.find((p) => p._id === id) ?? null;
		},
		async populate_docs(_r: string, rows: ImperiumDoc[]) {
			return rows;
		},
		async find_many(resource: string, opts: { ids?: string[]; where?: unknown; take?: number } = {}) {
			log.find_many.push({ resource, ids: opts.ids, where: opts.where, take: opts.take });
			if (resource === 'delivery-route') return { rows: [{ _id: 'r1', name: 'CENTRO', contacts: ['c1'] }], total: 1 };
			if (opts.ids) {
				const rows = PEDIDOS.filter((p) => opts.ids!.includes(String(p._id))).reverse();
				return { rows, total: rows.length };
			}
			throw new Error(`consulta inesperada a ${resource}`);
		},
		async *scan() {
			yield PEDIDOS.slice(0, 10);
			yield PEDIDOS.slice(10, 20);
			yield PEDIDOS.slice(20);
		},
		...extra,
	} as unknown as ImperiumStore;
}

async function all(store: ImperiumStore, resource: string, body: Record<string, unknown>) {
	const out: ImperiumDoc[] = [];
	for await (const page of iter_report_record_pages(store, resource, body)) out.push(...page);
	return out;
}

describe('lote de impresión sin N+1 (#510)', () => {
	test('26 pedidos: una consulta por bloque, ningún find_id, mismo orden y repetidos', async () => {
		const log: Log = { find_id: [], find_many: [] };
		const ids = [...Array.from({ length: 26 }, (_, i) => hex(25 - i)), hex(3), 'no-existe'];
		const out = await all(fake_store(log), 'pedidos', { record_ids: ids });
		expect(out.map((r) => r._id)).toEqual(ids.filter((id) => id !== 'no-existe'));
		expect(log.find_id).toEqual([]);
		expect(log.find_many.filter((q) => q.resource === 'pedidos')).toHaveLength(1);
		expect(log.find_many.filter((q) => q.resource === 'delivery-route')).toHaveLength(1);
		expect(out.find((r) => r._id === hex(1))?.ruta).toBe('CENTRO');
	});

	test('ref----… sigue por find_id y el resto por bloque', async () => {
		const log: Log = { find_id: [], find_many: [] };
		const out = await all(fake_store(log), 'pedidos', { record_ids: [hex(1), 'ref----P-REF', hex(2)] });
		expect(out.map((r) => r._id)).toEqual([hex(1), hex(5), hex(2)]);
		expect(log.find_id).toEqual(['pedidos:ref----P-REF']);
	});

	test('apply_to_all con varias páginas lee las rutas una sola vez', async () => {
		const log: Log = { find_id: [], find_many: [] };
		const out = await all(fake_store(log), 'pedidos', { apply_to_all: true });
		expect(out).toHaveLength(30);
		expect(log.find_many.filter((q) => q.resource === 'delivery-route')).toHaveLength(1);
	});

	test('dispositivos: historial de toda la página en una consulta, 500 por dispositivo', async () => {
		const devices = [{ _id: 'd1', name: 'PC 1' }, { _id: 'd2', name: 'PC 2' }];
		const history = [
			...Array.from({ length: 600 }, (_, i) => ({ _id: `h1-${i}`, documentId: 'd1', created_at: `2026-01-01T00:${String(i).padStart(4, '0')}`, operation: 'update' })),
			{ _id: 'h2-0', documentId: 'd2', created_at: '2026-01-02', operation: 'create' },
		];
		const log: Log = { find_id: [], find_many: [] };
		const store = fake_store(log, {
			async find_many(resource: string, opts: { where?: { documentId?: unknown }; take?: number } = {}) {
				log.find_many.push({ resource, where: opts.where, take: opts.take });
				if (resource === 'physical-device') return { rows: devices, total: 2 };
				const want = opts.where?.documentId;
				const list = history.filter((h) => (typeof want === 'object' ? (want as { in: string[] }).in.includes(h.documentId) : h.documentId === want));
				return { rows: list.slice(0, opts.take), total: 0 };
			},
		});
		const out = await all(store, 'physical-device', { record_ids: ['d1', 'd2'] });
		expect(log.find_many.filter((q) => q.resource === 'document-change-history')).toHaveLength(1);
		expect(out.map((d) => d._id)).toEqual(['d1', 'd2']);
		expect(Array.isArray(out[0]!.kardex)).toBe(true);
	});

	test('dispositivos: si la consulta junta llega al tope, vuelve a una por dispositivo', async () => {
		const log: Log = { find_id: [], find_many: [] };
		const store = fake_store(log, {
			async find_many(resource: string, opts: { where?: { documentId?: unknown }; take?: number } = {}) {
				log.find_many.push({ resource, where: opts.where, take: opts.take });
				if (resource === 'physical-device') return { rows: [{ _id: 'd1' }, { _id: 'd2' }], total: 2 };
				return { rows: Array.from({ length: opts.take ?? 0 }, (_, i) => ({ _id: `h${i}`, documentId: 'd1' })), total: 0 };
			},
		});
		await all(store, 'physical-device', { record_ids: ['d1', 'd2'] });
		const history = log.find_many.filter((q) => q.resource === 'document-change-history');
		expect(history.map((q) => q.take)).toEqual([1000, 500, 500]);
	});
});

describe('QR y plantilla del lote: mismos bytes (#510)', () => {
	test('qr_data_url_cached y el prefetch en hilos dan el mismo PNG que antes', async () => {
		clear_qr_cache();
		const payloads = PEDIDOS.map((p) => build_report_qr_payload(p, 'Pedidos'));
		prefetch_qr_data_urls(payloads);
		for (const payload of payloads.slice(0, 12)) {
			expect(await qr_data_url_cached(payload)).toBe(await qr_payload_to_data_url(payload));
		}
	});

	test('render_report_from_pages de 26 pedidos = cada ficha pintada sola, con su QR', async () => {
		clear_qr_cache();
		const log: Log = { find_id: [], find_many: [] };
		const store = fake_store(log);
		const NOW = new Date('2026-12-07T12:00:00-06:00');
		const lote = PEDIDOS.slice(0, 26);
		for (const seed of seeds) {
			async function* pages() {
				yield lote.slice(0, 13);
				yield lote.slice(13);
			}
			const out = await render_report_from_pages(store, seed.doc.html_content, pages(), 'Ana', NOW, { store, model_name: 'Pedidos' });
			clear_qr_cache();
			const uno_por_uno = await interpolate_report_records(seed.doc.html_content, lote, 'Ana', NOW, { store, model_name: 'Pedidos' });
			expect(out.html).toBe(uno_por_uno);
			const qr = await qr_payload_to_data_url(build_report_qr_payload(lote[7], 'Pedidos'));
			expect(out.html).toContain(qr);
		}
	});

	test('el mismo adjunto en varios registros se lee una vez por render', async () => {
		const log: Log = { find_id: [], find_many: [] };
		const store = fake_store(log, {
			async find_id(resource: string, id: string) {
				log.find_id.push(`${resource}:${id}`);
				return { _id: id, is_active: false };
			},
		});
		const records = [1, 2, 3].map((i) => ({ _id: `x${i}`, logo: 'att-1' }));
		const html = await interpolate_report_records('<p>{{image:logo}}</p>', records, 'Ana', new Date(), { store });
		expect(html.match(/Imagen no disponible/g)).toHaveLength(3);
		expect(log.find_id).toEqual(['attachment-management:att-1']);
	});
});
