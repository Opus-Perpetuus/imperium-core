import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import extra_routes from './extra-routes.json';
import {
	build_replenishment,
	nivel_efectivo,
	products_to_replenish,
	replenishment_row,
	replenishment_row_almacen,
	sugerir_traslado,
} from './inventory-replenishment.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

describe('reabastecimiento por mínimos y máximos', () => {
	test('sugiere llegar al máximo descontando lo apartado', () => {
		const row = replenishment_row({
			_id: 'p1',
			name: 'Cemento',
			existencia: 12,
			existenciaApartada: 4,
			stockMinimo: 10,
			stockMaximo: '50',
			ultimoCostoCompra: 180,
		});
		expect(row).toMatchObject({ disponible: 8, maximo: 50, sugerido: 42, importe_estimado: 7560 });
	});

	test('sin máximo (o máximo menor al mínimo) sugiere llegar al mínimo', () => {
		expect(replenishment_row({ existencia: 3, stockMinimo: 5 })!.sugerido).toBe(2);
		expect(replenishment_row({ existencia: 3, stockMinimo: 5, stockMaximo: '4' })!.sugerido).toBe(2);
		expect(replenishment_row({ existencia: 5, stockMinimo: 5 })!.sugerido).toBe(0);
	});

	test('sobre el mínimo o sin mínimo no aparece', () => {
		expect(replenishment_row({ existencia: 6, stockMinimo: 5 })).toBeNull();
		expect(replenishment_row({ existencia: -2, stockMinimo: 0 })).toBeNull();
	});

	test('filtra por proveedor, omite inactivos y no comprables, ordena por proveedor y urgencia', () => {
		const r = build_replenishment(
			[
				{ _id: 'a', name: 'A', existencia: 4, stockMinimo: 5, proveedor: 'P2', proveedor_nombre: 'Zeta' },
				{ _id: 'b', name: 'B', existencia: 0, stockMinimo: 5, proveedor: { _id: 'P1' }, proveedor_nombre: 'Alfa' },
				{ _id: 'c', name: 'C', existencia: 4, stockMinimo: 5, proveedor: 'P1', proveedor_nombre: 'Alfa' },
				{ _id: 'd', name: 'D', existencia: 0, stockMinimo: 5, is_active: false },
				{ _id: 'e', name: 'E', existencia: 0, stockMinimo: 5, puedoComprarlo: false },
			],
		);
		expect(r.productos.map((p) => p.producto_id)).toEqual(['b', 'c', 'a']);
		expect(build_replenishment([{ _id: 'b', existencia: 0, stockMinimo: 1, proveedor: 'P1' }], 'P2').total_productos).toBe(0);
	});

	test('lee todos los productos y la ruta GET está declarada', async () => {
		const store = {
			has: () => true,
			async *scan() {
				yield [{ _id: 'a', existencia: 0, stockMinimo: 2 }];
				yield [{ _id: 'b', existencia: 9, stockMinimo: 2 }];
			},
		} as unknown as ImperiumStore;
		expect((await products_to_replenish(store)).productos.map((p) => p.producto_id)).toEqual(['a']);
		expect(
			(extra_routes as Array<Record<string, string>>).some(
				(e) => e.resource === 'products' && e.method === 'get' && e.path === '/reabastecer' && e.action === 'read_replenishment',
			),
		).toBe(true);
	});
});

describe('A3: mínimos y máximos por almacén', () => {
	test('el nivel por almacén manda donde trae valor y el global respalda', () => {
		const producto = { stockMinimo: 10, stockMaximo: '60' };
		expect(nivel_efectivo(producto, { minimo: 5, maximo: 20 })).toEqual({
			minimo: 5,
			maximo: 20,
			origen: 'almacen',
		});
		expect(nivel_efectivo(producto, { minimo: 5 })).toEqual({
			minimo: 5,
			maximo: 60,
			origen: 'almacen',
		});
		expect(nivel_efectivo(producto, null)).toEqual({ minimo: 10, maximo: 60, origen: 'global' });
		expect(nivel_efectivo(producto)).toEqual({ minimo: 10, maximo: 60, origen: 'global' });
	});

	test('sugerir_traslado elige el mayor sobrante y topa la cantidad al faltante', () => {
		const traslado = sugerir_traslado(18, [
			{ almacen_id: 'b', almacen_nombre: 'B', almacen_codigo: 'B', disponible: 12, minimo: 10, maximo: 50 },
			{ almacen_id: 'c', almacen_nombre: 'C', almacen_codigo: 'C', disponible: 100, minimo: 10, maximo: 50 },
			{ almacen_id: 'd', almacen_nombre: 'D', almacen_codigo: 'D', disponible: 9, minimo: 10, maximo: 50 },
		]);
		expect(traslado).toMatchObject({ almacen_id: 'c', sobrante: 90, cantidad: 18 });
		expect(
			sugerir_traslado(5, [
				{ almacen_id: 'd', almacen_nombre: 'D', almacen_codigo: 'D', disponible: 9, minimo: 10, maximo: null },
			]),
		).toBeNull();
	});

	test('bajo el mínimo con sobrante en otro almacén sugiere traslado y no compra', () => {
		const row = replenishment_row_almacen(
			{ _id: 'p1', name: 'Codo', existencia: 602, stockMinimo: 10, stockMaximo: 60, ultimoCostoCompra: 100 },
			{
				almacen_id: 'almacen-a',
				existencia: 2,
				disponible: 2,
				nivel: { minimo: 5, maximo: 20 },
				fuentes: [
					{
						almacen_id: 'almacen-b',
						almacen_nombre: 'Norte',
						almacen_codigo: 'NOR',
						disponible: 100,
						minimo: 10,
						maximo: 50,
					},
				],
			},
		);
		expect(row).toMatchObject({
			disponible: 2,
			minimo: 5,
			maximo: 20,
			nivel_origen: 'almacen',
			sugerencia: 'traslado',
			sugerido: 0,
			importe_estimado: 0,
		});
		expect(row!.traslado_sugerido).toMatchObject({ almacen_id: 'almacen-b', cantidad: 18, sobrante: 90 });
	});

	test('si el sobrante no alcanza, sugiere el traslado y compra solo el resto', () => {
		const row = replenishment_row_almacen(
			{ _id: 'p1', name: 'Codo', stockMinimo: 10, stockMaximo: 60, ultimoCostoCompra: 100 },
			{
				almacen_id: 'almacen-a',
				existencia: 2,
				disponible: 2,
				nivel: { minimo: 5, maximo: 20 },
				fuentes: [
					{
						almacen_id: 'almacen-b',
						almacen_nombre: 'Norte',
						almacen_codigo: 'NOR',
						disponible: 12,
						minimo: 10,
						maximo: 50,
					},
				],
			},
		);
		expect(row).toMatchObject({ sugerencia: 'mixta', sugerido: 16, importe_estimado: 1600 });
		expect(row!.traslado_sugerido).toMatchObject({ cantidad: 2, sobrante: 2 });
	});

	test('sin sobrante en ningún almacén sugiere compra; sobre el mínimo no aparece', () => {
		const base = { _id: 'p1', name: 'Codo', stockMinimo: 10, stockMaximo: 60 };
		const ctx = { almacen_id: 'almacen-a', existencia: 2, disponible: 2, nivel: { minimo: 5, maximo: 20 } };
		expect(replenishment_row_almacen(base, ctx)).toMatchObject({
			sugerencia: 'compra',
			sugerido: 18,
			traslado_sugerido: null,
		});
		expect(replenishment_row_almacen(base, { ...ctx, disponible: 6, existencia: 6 })).toBeNull();
	});

	const ALM_A = '507f1f77bcf86cd799439022';
	const ALM_B = '507f1f77bcf86cd799439025';
	const CANAL = '507f1f77bcf86cd799439028';
	const P1 = '507f1f77bcf86cd799439011';
	const P2 = '507f1f77bcf86cd799439012';

	function store_reabastecer() {
		const data: Record<string, ImperiumDoc[]> = {
			products: [
				{
					_id: P1,
					name: 'Codo',
					codigo: 'C1',
					existencia: 602,
					existenciaApartada: 0,
					stockMinimo: 10,
					stockMaximo: 60,
					ultimoCostoCompra: 100,
				},
				{
					_id: P2,
					name: 'Tubo',
					codigo: 'T1',
					existencia: 4,
					existenciaApartada: 0,
					stockMinimo: 4,
					stockMaximo: 9,
					ultimoCostoCompra: 10,
				},
			],
			'inventory-internal-location': [
				{ _id: ALM_A, codigo: 'CEN', name: 'Almacén Centro', tipo: 'almacen', sucursal: 'suc-1' },
				{ _id: ALM_B, codigo: 'NOR', name: 'Almacén Norte', tipo: 'almacen', sucursal: 'suc-2' },
				{ _id: CANAL, codigo: 'MLFULL1', name: 'ML Full · Cuenta 1', tipo: 'canal_externo' },
			],
			'inventory-stock-level': [
				{ _id: 'n1', producto: P1, almacen: ALM_A, minimo: 5, maximo: 20 },
				{ _id: 'n2', producto: P1, almacen: ALM_B, minimo: 10, maximo: 50 },
			],
			'inventory-stock-quant': [
				{ _id: 'q1', producto: P1, ubicacion: ALM_A, cantidad: 2, cantidad_apartada: 0, cantidad_disponible: 2 },
				{ _id: 'q2', producto: P1, ubicacion: ALM_B, cantidad: 100, cantidad_apartada: 0, cantidad_disponible: 100 },
				{ _id: 'q3', producto: P1, ubicacion: CANAL, cantidad: 500, cantidad_apartada: 0, cantidad_disponible: 500 },
				{ _id: 'q4', producto: P2, ubicacion: ALM_A, cantidad: 1, cantidad_apartada: 0, cantidad_disponible: 1 },
				{ _id: 'q5', producto: P2, ubicacion: ALM_B, cantidad: 3, cantidad_apartada: 0, cantidad_disponible: 3 },
			],
			user: [],
			'inventory-movement': [],
			pedidos: [],
		};
		const matches = (row: ImperiumDoc, where?: Record<string, unknown>) =>
			!where ||
			Object.entries(where).every(([key, value]) => {
				if (value && typeof value === 'object' && 'in' in value) {
					return (value as { in: unknown[] }).in.includes(row[key]);
				}
				return row[key] === value;
			});
		return {
			has: (resource: string) => Object.hasOwn(data, resource),
			async find_id(resource: string, id: string) {
				return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
			},
			async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
				yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
			},
		} as unknown as ImperiumStore;
	}

	test('GET por almacén: traslado desde el sobrante, compra solo sin origen', async () => {
		const store = store_reabastecer();
		const res = await products_to_replenish(store, '', ALM_A);
		expect(res).toMatchObject({
			almacen_id: ALM_A,
			almacen_nombre: 'Almacén Centro',
			total_productos: 2,
			importe_estimado: 80,
		});
		const [p1, p2] = res.productos;
		expect(p1).toMatchObject({
			producto_id: P1,
			disponible: 2,
			minimo: 5,
			maximo: 20,
			nivel_origen: 'almacen',
			sugerencia: 'traslado',
			sugerido: 0,
		});
		expect(p1.traslado_sugerido).toMatchObject({
			almacen_id: ALM_B,
			almacen_codigo: 'NOR',
			cantidad: 18,
			sobrante: 90,
		});
		expect(p2).toMatchObject({
			producto_id: P2,
			disponible: 1,
			minimo: 4,
			maximo: 9,
			nivel_origen: 'global',
			sugerencia: 'compra',
			sugerido: 8,
		});
	});

	test('almacén inexistente se rechaza', async () => {
		await expect(products_to_replenish(store_reabastecer(), '', 'no-existe')).rejects.toThrow(
			'No se encontró el almacén indicado',
		);
	});

	test('ambos catálogos traen la tabla de niveles de Almacén', () => {
		for (const rel of ['../../catalog.json', '../../../catalog.json']) {
			const catalog = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
				subjects: Array<{ slug?: string; modules?: Array<{ resource?: string; columns?: Array<{ name: string }> }> }>;
			};
			const almacen = catalog.subjects.find((s) => s.slug === 'almacen');
			const modulo = almacen?.modules?.find((m) => m.resource === 'inventory-stock-level');
			expect(modulo).toBeTruthy();
			const columnas = (modulo?.columns ?? []).map((c) => c.name);
			expect(columnas).toEqual(expect.arrayContaining(['producto', 'almacen', 'minimo', 'maximo']));
		}
	});
});
