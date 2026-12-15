import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import extra_routes from './extra-routes.json';
import type { ImperiumDoc } from './envelope.ts';
import { channel_sales_report } from './inventory-channel-report.ts';
import { product_kardex } from './inventory-kardex.ts';
import { sync_pedido_status_reservation } from './inventory-logistics-flow.ts';
import { register_order_fulfillment_exit } from './pedidos-flow.ts';
import type { ImperiumStore } from './store.ts';

const PRODUCTO = '507f1f77bcf86cd799439013';
const PEDIDO = '507f1f77bcf86cd799439061';
const PEDIDO_NORMAL = '507f1f77bcf86cd799439062';

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	let seq = 0;
	const matches = (row: Row, where?: Record<string, unknown>) =>
		!where ||
		Object.entries(where).every(([key, value]) => {
			if (value && typeof value === 'object' && 'in' in (value as object)) {
				return (value as { in: unknown[] }).in.includes(row[key]);
			}
			return row[key] === value;
		});
	const store = {
		data,
		has: (resource: string) => Object.hasOwn(data, resource),
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(resource: string, where: Record<string, unknown>) {
			return (data[resource] ?? []).find((row) => matches(row, where)) ?? null;
		},
		async find_many(resource: string, opts: { where?: Record<string, unknown>; take?: number } = {}) {
			const rows = (data[resource] ?? []).filter((row) => matches(row, opts.where));
			return { rows: rows.slice(0, opts.take ?? rows.length), total: rows.length };
		},
		async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
		},
		async insert(resource: string, doc: Row) {
			const row = { _id: doc._id ?? `gen-${++seq}`, ...doc };
			(data[resource] ??= []).push(row);
			return row;
		},
		async update(resource: string, id: string, patch: Row) {
			const row = (data[resource] ?? []).find((item) => String(item._id) === String(id));
			if (row) Object.assign(row, patch);
			return row ?? null;
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, Row[]> };
}

describe('venta de canal en kárdex y reporte', () => {
	test('la cuenta 2 aparece en el kárdex filtrado y en el reporte, con publicado y en Full vacíos', async () => {
		const store = memory_store({
			products: [
				{
					_id: PRODUCTO,
					name: 'Codo',
					codigo: 'C-1',
					unidad: 'pza',
					existencia: 60,
					existenciaApartada: 0,
				},
			],
			'inventory-movement': [],
		});
		await sync_pedido_status_reservation(store, {
			_id: PEDIDO,
			origen: 'canal',
			canal: 'mercadolibre',
			cuenta_canal: '2',
			estado: 'por_surtir',
			name: 'PEDIDO-F-2',
			articulos: [{ product: PRODUCTO, cantidad: 4 }],
		});
		const apartado = store.data['inventory-movement'].find((row) => row.tipo_movimiento === 'apartado_logistica');
		expect(apartado).toMatchObject({
			documento_tipo: 'pedido',
			canal: 'mercadolibre',
			cuenta_canal: '2',
			cantidad: 4,
		});
		await register_order_fulfillment_exit(store, {
			_id: PEDIDO,
			folio: 'F-2',
			origen: 'canal',
			canal: 'mercadolibre',
			cuenta_canal: '2',
			articulos: [{ product: PRODUCTO, cantidad: 6 }],
		});
		const venta = store.data['inventory-movement'].find((row) => row.tipo_movimiento === 'salida_entrega');
		expect(venta).toMatchObject({
			documento_tipo: 'pedido-canal',
			canal: 'mercadolibre',
			cuenta_canal: '2',
			cantidad: 6,
			producto: PRODUCTO,
		});
		await store.insert('inventory-movement', {
			_id: 'pos-1',
			producto: PRODUCTO,
			producto_id: PRODUCTO,
			tipo_movimiento: 'salida_entrega',
			documento_tipo: 'pos-ticket',
			cantidad: 1,
			stock_total_previo: 54,
			stock_total_resultante: 53,
			fecha_movimiento: '2026-11-02T12:00:00.000Z',
		});
		await store.insert('inventory-movement', {
			_id: 'cuenta-1',
			producto: PRODUCTO,
			producto_id: PRODUCTO,
			tipo_movimiento: 'salida_entrega',
			documento_tipo: 'pedido-canal',
			canal: 'mercadolibre',
			cuenta_canal: '1',
			cantidad: 2,
			stock_total_previo: 53,
			stock_total_resultante: 51,
			fecha_movimiento: String(venta?.fecha_movimiento),
		});

		const de_la_cuenta = await product_kardex(store, PRODUCTO, { cuenta_canal: '2' });
		expect(de_la_cuenta.movimientos.map((row) => row.cuenta_canal)).toEqual(['2', '2']);
		expect(de_la_cuenta.movimientos.some((row) => row.documento_tipo === 'pedido-canal' && row.salida === 6)).toBe(
			true,
		);
		const otra = await product_kardex(store, PRODUCTO, { canal: 'mercadolibre', cuenta_canal: '1' });
		expect(otra.movimientos.map((row) => row._id)).toEqual(['cuenta-1']);
		const todas = await product_kardex(store, PRODUCTO);
		expect(todas.movimientos.some((row) => row.documento_tipo === 'pos-ticket')).toBe(true);

		const fecha = String(venta?.fecha_movimiento);
		const reporte = await channel_sales_report(store, {
			desde: fecha,
			hasta: fecha,
			ahora: fecha,
			cuenta_canal: '2',
		});
		expect(reporte.filas).toHaveLength(1);
		expect(reporte.filas[0]).toMatchObject({
			canal: 'mercadolibre',
			cuenta_canal: '2',
			producto_id: PRODUCTO,
			codigo: 'C-1',
			nombre: 'Codo',
			vendido: 6,
			apartado: 4,
			existencia: 54,
			venta_diaria: 0.2,
			cobertura_dias: 270,
			publicado: null,
			en_full: null,
		});
		expect(reporte.cuentas).toBe(1);
	});

	test('un pedido que no es de canal sigue como documento pedido', async () => {
		const store = memory_store({
			products: [{ _id: PRODUCTO, name: 'Codo', codigo: 'C-1', existencia: 10 }],
			'inventory-movement': [],
		});
		await register_order_fulfillment_exit(store, {
			_id: PEDIDO_NORMAL,
			folio: 'F-9',
			articulos: [{ product: PRODUCTO, cantidad: 1 }],
		});
		expect(store.data['inventory-movement'][0]).toMatchObject({ documento_tipo: 'pedido', cantidad: 1 });
		expect(store.data['inventory-movement'][0].canal).toBeUndefined();
		expect(store.data['inventory-movement'][0].cuenta_canal).toBeUndefined();
	});

	test('la salida acepta canal y cuenta aunque el pedido no traiga origen', async () => {
		const store = memory_store({
			products: [{ _id: PRODUCTO, name: 'Codo', codigo: 'C-1', existencia: 8 }],
			'inventory-movement': [],
		});
		await register_order_fulfillment_exit(
			store,
			{ _id: PEDIDO, folio: 'F-3', articulos: [{ product: PRODUCTO, cantidad: 2 }] },
			{ canal: 'shopify', cuenta_canal: '2' },
		);
		expect(store.data['inventory-movement'][0]).toMatchObject({
			documento_tipo: 'pedido-canal',
			canal: 'shopify',
			cuenta_canal: '2',
		});
	});

	test('la ruta GET y las columnas aditivas están declaradas', () => {
		expect(
			(extra_routes as Array<Record<string, string>>).some(
				(row) =>
					row.resource === 'inventory-movement' &&
					row.method === 'get' &&
					row.path === '/ventas-por-canal' &&
					row.action === 'read_channel_sales',
			),
		).toBe(true);
		for (const rel of ['../../catalog.json', '../../../catalog.json']) {
			const catalog = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
				subjects: Array<{ slug?: string; modules?: Array<{ resource?: string; columns?: Array<{ name: string }> }> }>;
			};
			const almacen = catalog.subjects.find((subject) => subject.slug === 'almacen');
			const movimiento = almacen?.modules?.find((mod) => mod.resource === 'inventory-movement');
			const nombres = (movimiento?.columns ?? []).map((col) => col.name);
			expect(nombres).toEqual(expect.arrayContaining(['canal', 'cuenta_canal', 'documento_tipo']));
			const ventas = catalog.subjects.find((subject) => subject.slug === 'ventas');
			const pedidos = ventas?.modules?.find((mod) => mod.resource === 'pedidos');
			expect((pedidos?.columns ?? []).map((col) => col.name)).toEqual(
				expect.arrayContaining(['origen', 'canal', 'cuenta_canal']),
			);
		}
	});
});
