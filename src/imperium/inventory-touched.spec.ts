import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import { reservar, liberar } from './inventory-reservation.ts';
import { leer_productos_tocados } from './inventory-touched.ts';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	let seq = 0;
	const matches = (row: Row, where?: Record<string, unknown>) =>
		!where ||
		Object.entries(where).every(([key, value]) => {
			if (value && typeof value === 'object') {
				const v = value as Record<string, unknown>;
				if (Array.isArray(v.in)) return v.in.includes(row[key]);
				if ('gte' in v) return String(row[key] ?? '') >= String(v.gte);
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
		async find_many(
			resource: string,
			opts: { where?: Record<string, unknown>; take?: number; ids?: string[] } = {},
		) {
			const rows = (data[resource] ?? []).filter(
				(row) => matches(row, opts.where) && (!opts.ids || opts.ids.includes(String(row._id))),
			);
			return { rows: rows.slice(0, opts.take ?? rows.length), total: rows.length };
		},
		async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
		},
		async insert(resource: string, doc: Row) {
			const row = { ...doc, _id: doc._id ?? `id-${++seq}` };
			data[resource] = data[resource] ?? [];
			data[resource].push(row);
			return row;
		},
		async update(resource: string, id: string, patch: Row) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			rows[index] = { ...rows[index], ...patch, _id: id };
			return rows[index];
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, Row[]> };
}

const mov = (id: string, producto: string, fecha: string, tipo = 'salida_entrega'): Row => ({
	_id: id,
	producto,
	producto_id: producto,
	tipo_movimiento: tipo,
	cantidad: 1,
	fecha_movimiento: fecha,
});

describe('cursor de productos tocados', () => {
	test('devuelve los productos únicos desde el cursor y no repite sin novedades', async () => {
		const store = memory_store({
			'inventory-movement': [
				mov('mov-1', 'p1', '2026-12-01T10:00:00.000Z'),
				mov('mov-2', 'p2', '2026-12-01T10:00:01.000Z'),
				mov('mov-3', 'p1', '2026-12-01T10:00:02.000Z', 'apartado_logistica'),
			],
		});
		const primera = await leer_productos_tocados(store);
		expect(primera.movimientos).toBe(3);
		expect(primera.productos).toEqual(['p2', 'p1']);
		expect(primera.tocados.find((t) => t.producto_id === 'p1')).toMatchObject({
			movimiento_id: 'mov-3',
			tipo_movimiento: 'apartado_logistica',
		});
		expect(primera.cursor).toBe('2026-12-01T10:00:02.000Z|mov-3');

		const sin_novedades = await leer_productos_tocados(store, primera.cursor);
		expect(sin_novedades).toMatchObject({ movimientos: 0, productos: [], cursor: primera.cursor });
		store.data['inventory-movement'].push(mov('mov-4', 'p3', '2026-12-01T10:00:03.000Z'));
		const con_novedad = await leer_productos_tocados(store, sin_novedades.cursor);
		expect(con_novedad.productos).toEqual(['p3']);
	});

	test('con límite avanza por página sin perder movimientos', async () => {
		const store = memory_store({
			'inventory-movement': [
				mov('mov-1', 'p1', '2026-12-01T10:00:00.000Z'),
				mov('mov-2', 'p2', '2026-12-01T10:00:00.000Z'),
				mov('mov-3', 'p3', '2026-12-01T10:00:01.000Z'),
			],
		});
		const pagina1 = await leer_productos_tocados(store, '', { limite: 2 });
		expect(pagina1.movimientos).toBe(2);
		expect(pagina1.productos).toEqual(['p1', 'p2']);
		expect(pagina1.cursor).toBe('2026-12-01T10:00:00.000Z|mov-2');
		const pagina2 = await leer_productos_tocados(store, pagina1.cursor, { limite: 2 });
		expect(pagina2.productos).toEqual(['p3']);
		expect(pagina2.movimientos).toBe(1);
	});

	test('los apartados y liberaciones del servicio de reservas aparecen como tocados', async () => {
		const store = memory_store({
			configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
			products: [{ _id: 'p1', name: 'Codo', codigo: 'COD-1', existencia: 3, existenciaApartada: 0 }],
			'inventory-internal-location': [
				{ _id: 'loc-general', codigo: 'GEN', name: 'Almacén general', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
				{ _id: 'loc-cen', codigo: 'CEN', name: 'Almacén Centro', tipo: 'almacen', nivel: 0 },
			],
			'inventory-stock-quant': [
				{
					_id: 'q-1',
					producto: 'p1',
					producto_id: 'p1',
					ubicacion: 'loc-cen',
					ubicacion_id: 'loc-cen',
					cantidad: 3,
					cantidad_apartada: 0,
					cantidad_disponible: 3,
				},
			],
			'inventory-movement': [],
		});
		await reservar(store, { dedupe_key: 'tocado-1', producto_id: 'p1', cantidad: 2, almacen_id: 'loc-cen' });
		const tras_apartar = await leer_productos_tocados(store);
		expect(tras_apartar.productos).toEqual(['p1']);
		expect(tras_apartar.tocados[0]).toMatchObject({ tipo_movimiento: 'apartado_logistica', cantidad: 2 });

		await liberar(store, 'tocado-1', { producto_id: 'p1' });
		const tras_liberar = await leer_productos_tocados(store, tras_apartar.cursor);
		expect(tras_liberar.productos).toContain('p1');
		expect(tras_liberar.tocados).toEqual(
			expect.arrayContaining([expect.objectContaining({ tipo_movimiento: 'liberacion_logistica' })]),
		);
	});

	test('sin el recurso de movimientos devuelve vacío con el mismo cursor', async () => {
		const store = memory_store({});
		const lectura = await leer_productos_tocados(store, '2026-12-01T00:00:00.000Z|mov-9');
		expect(lectura).toEqual({
			cursor: '2026-12-01T00:00:00.000Z|mov-9',
			productos: [],
			tocados: [],
			movimientos: 0,
		});
	});
});
