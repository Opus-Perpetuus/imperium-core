import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import {
	consultar_reserva,
	consumir,
	liberar,
	reservar,
} from './inventory-reservation.ts';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc;

const GEN = 'loc-general';
const CEN = 'loc-centro';
const A1 = 'loc-a1';
const A2 = 'loc-a2';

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
				if ('gt' in v) return String(row[key] ?? '') > String(v.gt);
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

function quant(id: string, ubicacion: string, cantidad: number, extra: Row = {}): Row {
	return {
		_id: id,
		producto: 'p1',
		producto_id: 'p1',
		ubicacion,
		ubicacion_id: ubicacion,
		cantidad,
		cantidad_apartada: 0,
		cantidad_disponible: cantidad,
		...extra,
	};
}

function base_store(extra: Record<string, Row[]> = {}) {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [{ _id: 'p1', name: 'Codo', codigo: 'COD-1', existencia: 6, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: GEN, codigo: 'GEN', name: 'Almacén general', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
			{ _id: CEN, codigo: 'CEN', name: 'Almacén Centro', tipo: 'almacen', nivel: 0 },
			{ _id: A1, codigo: 'CEN-A1', name: 'Anaquel 1', tipo: 'almacen', nivel: 1, parent: CEN, secuencia_surtido: 1 },
			{ _id: A2, codigo: 'CEN-A2', name: 'Anaquel 2', tipo: 'almacen', nivel: 1, parent: CEN, secuencia_surtido: 2 },
		],
		'inventory-stock-quant': [
			quant('q-a1-sin', A1, 1),
			quant('q-a1-l1', A1, 2, { lote: 'lote-uno', lote_codigo: 'L1', fecha_caducidad: '2027-01-01' }),
			quant('q-a2-l2', A2, 3, { lote: 'lote-dos', lote_codigo: 'L2', fecha_caducidad: '2027-06-01' }),
		],
		'inventory-movement': [],
		...extra,
	});
}

const fila = (store: ReturnType<typeof base_store>, id: string) =>
	store.data['inventory-stock-quant'].find((row) => row._id === id)!;

describe('servicio de reservas', () => {
	test('aparta por ubicación y lote en el orden de surtido, sin sacar existencia', async () => {
		const store = base_store();
		const r = await reservar(store, {
			dedupe_key: 'canal:ml:cuenta1:pedido9:linea1',
			producto_id: 'p1',
			cantidad: 4,
			almacen_id: CEN,
			documento_tipo: 'pedido-canal',
			documento_id: 'pedido9',
		});
		expect(r.estado).toBe('apartada');
		expect(r.porciones.map((p) => [p.ubicacion_id, p.lote_codigo, p.cantidad])).toEqual([
			[A1, '', 1],
			[A1, 'L1', 2],
			[A2, 'L2', 1],
		]);
		expect(fila(store, 'q-a1-sin').cantidad_apartada).toBe(1);
		expect(fila(store, 'q-a1-l1').cantidad_apartada).toBe(2);
		expect(fila(store, 'q-a2-l2').cantidad_apartada).toBe(1);
		const producto = await store.find_id('products', 'p1');
		expect(producto).toMatchObject({ existencia: 6, existenciaApartada: 4 });
		const movimientos = store.data['inventory-movement'];
		expect(movimientos.map((m) => m.dedupe_key)).toEqual([
			'canal:ml:cuenta1:pedido9:linea1@loc-a1',
			'canal:ml:cuenta1:pedido9:linea1@loc-a1#L1',
			'canal:ml:cuenta1:pedido9:linea1@loc-a2#L2',
		]);
		expect(movimientos.map((m) => [m.stock_apartado_previo, m.stock_apartado_resultante])).toEqual([
			[0, 1],
			[1, 3],
			[3, 4],
		]);
	});

	test('con lote pedido solo aparta de ese lote', async () => {
		const store = base_store();
		const r = await reservar(store, {
			dedupe_key: 'reserva-lote',
			producto_id: 'p1',
			cantidad: 1,
			almacen_id: CEN,
			lote_codigo: 'L2',
		});
		expect(r.porciones).toHaveLength(1);
		expect(fila(store, 'q-a2-l2').cantidad_apartada).toBe(1);
		expect(fila(store, 'q-a1-sin').cantidad_apartada).toBe(0);
		expect(fila(store, 'q-a1-l1').cantidad_apartada).toBe(0);
		await expect(
			reservar(store, {
				dedupe_key: 'reserva-lote-agotado',
				producto_id: 'p1',
				cantidad: 3,
				almacen_id: CEN,
				lote_codigo: 'L2',
			}),
		).rejects.toThrow(/No hay existencia libre para apartar 3 de Codo en Almacén Centro \(libre 2\)/);
	});

	test('repetir la dedupe_key no duplica el apartado', async () => {
		const store = base_store();
		const entrada = {
			dedupe_key: 'canal:shopify:tienda1:orden5:linea2',
			producto_id: 'p1',
			cantidad: 2,
			almacen_id: CEN,
		};
		await reservar(store, entrada);
		const repetida = await reservar(store, entrada);
		expect(repetida.repetida).toBe(true);
		expect(repetida.estado).toBe('apartada');
		expect(repetida.cantidad).toBe(2);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(2);
		expect(store.data['inventory-movement']).toHaveLength(2);
		const consulta = await consultar_reserva(store, entrada.dedupe_key, { producto_id: 'p1' });
		expect(consulta).toMatchObject({ estado: 'apartada', cantidad: 2 });
	});

	test('dos reservas concurrentes del último artículo: una pasa y la otra recibe el error claro', async () => {
		const store = memory_store({
			configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
			products: [{ _id: 'p1', name: 'Codo', codigo: 'COD-1', existencia: 1, existenciaApartada: 0 }],
			'inventory-internal-location': [
				{ _id: GEN, codigo: 'GEN', name: 'Almacén general', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
				{ _id: CEN, codigo: 'CEN', name: 'Almacén Centro', tipo: 'almacen', nivel: 0 },
			],
			'inventory-stock-quant': [quant('q-unico', CEN, 1)],
			'inventory-movement': [],
		});
		const intento = (dedupe_key: string) =>
			reservar(store, { dedupe_key, producto_id: 'p1', cantidad: 1, almacen_id: CEN });
		const resultados = await Promise.allSettled([intento('concurrente-uno'), intento('concurrente-dos')]);
		const cumplidas = resultados.filter((r) => r.status === 'fulfilled');
		const rechazadas = resultados.filter((r) => r.status === 'rejected');
		expect(cumplidas).toHaveLength(1);
		expect(rechazadas).toHaveLength(1);
		expect((rechazadas[0] as PromiseRejectedResult).reason.message).toMatch(
			/No hay existencia libre para apartar 1 de Codo en Almacén Centro \(libre 0\)/,
		);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(1);
		expect(fila(store, 'q-unico').cantidad_apartada).toBe(1);
	});

	test('sin existencia y con negativos bloqueados no escribe nada; con permiso sí aparta', async () => {
		const store = base_store({
			products: [{ _id: 'p1', name: 'Codo', codigo: 'COD-1', existencia: 0, existenciaApartada: 0 }],
			'inventory-stock-quant': [quant('q-vacio', CEN, 0)],
		});
		await expect(
			reservar(store, { dedupe_key: 'sin-stock', producto_id: 'p1', cantidad: 1, almacen_id: CEN }),
		).rejects.toThrow(/\(libre 0\)/);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(0);
		expect(store.data['inventory-movement']).toHaveLength(0);

		const store_negativo = base_store({
			configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: true }],
			products: [{ _id: 'p1', name: 'Codo', codigo: 'COD-1', existencia: 0, existenciaApartada: 0 }],
			'inventory-stock-quant': [quant('q-vacio', CEN, 0)],
		});
		const r = await reservar(store_negativo, {
			dedupe_key: 'con-permiso',
			producto_id: 'p1',
			cantidad: 1,
			almacen_id: CEN,
		});
		expect(r.estado).toBe('apartada');
		expect(fila(store_negativo, 'q-vacio').cantidad_apartada).toBe(1);
		expect(fila(store_negativo, 'q-vacio').cantidad_disponible).toBe(-1);
	});

	test('liberar regresa lo apartado a sus filas y repetir no duplica', async () => {
		const store = base_store();
		await reservar(store, { dedupe_key: 'reserva-liberar', producto_id: 'p1', cantidad: 3, almacen_id: CEN });
		const liberada = await liberar(store, 'reserva-liberar', { producto_id: 'p1' });
		expect(liberada).toMatchObject({ estado: 'liberada', cantidad: 3 });
		expect(fila(store, 'q-a1-sin').cantidad_apartada).toBe(0);
		expect(fila(store, 'q-a1-l1').cantidad_apartada).toBe(0);
		expect(fila(store, 'q-a2-l2').cantidad_apartada).toBe(0);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(0);
		const movimientos = store.data['inventory-movement'];
		expect(movimientos.filter((m) => m.tipo_movimiento === 'liberacion_logistica')).toHaveLength(2);

		const otra_vez = await liberar(store, 'reserva-liberar', { producto_id: 'p1' });
		expect(otra_vez).toMatchObject({ estado: 'liberada', cantidad: 0, repetida: true });
		expect(store.data['inventory-movement']).toHaveLength(movimientos.length);
	});

	test('liberar parcial deja el resto apartado', async () => {
		const store = base_store();
		await reservar(store, { dedupe_key: 'reserva-parcial', producto_id: 'p1', cantidad: 3, almacen_id: CEN });
		const parcial = await liberar(store, 'reserva-parcial', { producto_id: 'p1', cantidad: 1 });
		expect(parcial).toMatchObject({ estado: 'apartada', cantidad: 1 });
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(2);
		const consulta = await consultar_reserva(store, 'reserva-parcial', { producto_id: 'p1' });
		expect(consulta).toMatchObject({ estado: 'apartada', cantidad: 2 });
	});

	test('consumir saca la existencia de las mismas ubicaciones y lotes, una sola vez', async () => {
		const store = base_store();
		await reservar(store, { dedupe_key: 'reserva-consumir', producto_id: 'p1', cantidad: 2, almacen_id: CEN });
		const consumida = await consumir(store, 'reserva-consumir', { producto_id: 'p1' });
		expect(consumida).toMatchObject({ estado: 'consumida', cantidad: 2 });
		expect(await store.find_id('products', 'p1')).toMatchObject({ existencia: 4, existenciaApartada: 0 });
		expect([fila(store, 'q-a1-sin').cantidad, fila(store, 'q-a1-sin').cantidad_apartada]).toEqual([0, 0]);
		expect([fila(store, 'q-a1-l1').cantidad, fila(store, 'q-a1-l1').cantidad_apartada]).toEqual([1, 0]);
		expect(fila(store, 'q-a2-l2').cantidad).toBe(3);
		const salidas = store.data['inventory-movement'].filter((m) => m.tipo_movimiento === 'salida_entrega');
		expect(salidas.map((m) => m.dedupe_key)).toEqual([
			'reserva-consumir:consumir@loc-a1',
			'reserva-consumir:consumir@loc-a1#L1',
		]);
		expect(salidas.map((m) => [m.stock_total_previo, m.stock_total_resultante])).toEqual([
			[6, 5],
			[5, 4],
		]);

		const otra_vez = await consumir(store, 'reserva-consumir', { producto_id: 'p1' });
		expect(otra_vez).toMatchObject({ estado: 'consumida', cantidad: 0, repetida: true });
		expect((await store.find_id('products', 'p1'))?.existencia).toBe(4);
	});

	test('sin almacén usa la existencia global y deja el movimiento en el almacén general', async () => {
		const store = memory_store({
			configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
			products: [{ _id: 'p1', name: 'Codo', codigo: 'COD-1', existencia: 5, existenciaApartada: 1 }],
			'inventory-internal-location': [
				{ _id: GEN, codigo: 'GEN', name: 'Almacén general', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
			],
			'inventory-stock-quant': [],
			'inventory-movement': [],
		});
		await expect(
			reservar(store, { dedupe_key: 'global-agotado', producto_id: 'p1', cantidad: 5 }),
		).rejects.toThrow(/No hay existencia libre para apartar 5 de Codo \(libre 4\)/);
		const r = await reservar(store, { dedupe_key: 'global-ok', producto_id: 'p1', cantidad: 4 });
		expect(r.estado).toBe('apartada');
		expect(store.data['inventory-movement'][0]).toMatchObject({
			dedupe_key: 'global-ok',
			ubicacion_origen: GEN,
			stock_apartado_previo: 1,
			stock_apartado_resultante: 5,
		});
	});

	test('liberar una clave inexistente no escribe nada', async () => {
		const store = base_store();
		const r = await liberar(store, 'nunca-existio', { producto_id: 'p1' });
		expect(r).toMatchObject({ estado: 'sin_reserva', cantidad: 0 });
		expect(store.data['inventory-movement']).toHaveLength(0);
	});
});
