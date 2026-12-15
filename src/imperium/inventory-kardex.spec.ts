import { describe, expect, test } from 'bun:test';
import extra_routes from './extra-routes.json';
import type { ImperiumDoc } from './envelope.ts';
import {
	build_kardex,
	kardex_bounds,
	movement_delta,
	movement_warehouse_delta,
	product_kardex,
} from './inventory-kardex.ts';
import { build_stock_matrix } from './inventory-stock-matrix.ts';
import type { ImperiumStore } from './store.ts';

const PRODUCTO = '507f1f77bcf86cd799439013';
const product: ImperiumDoc = {
	_id: PRODUCTO,
	name: 'Tornillo',
	codigo: 'T-1',
	unidad: 'pza',
	costoCompraPromedio: 2.5,
};

function mov(fecha: string, tipo: string, previo: number | null, resultante: number | null, extra: ImperiumDoc = {}) {
	return {
		_id: `${fecha}-${tipo}`,
		producto: PRODUCTO,
		tipo_movimiento: tipo,
		fecha_movimiento: fecha,
		cantidad: Math.abs((resultante ?? 0) - (previo ?? 0)) || extra.cantidad,
		stock_total_previo: previo,
		stock_total_resultante: resultante,
		...extra,
	};
}

describe('kárdex de producto', () => {
	test('entradas, salidas y existencia en orden cronológico aunque lleguen desordenados', () => {
		const k = build_kardex(product, [
			mov('2026-10-03T10:00:00.000Z', 'salida_entrega', 10, 7, { documento_referencia: 'T-0001' }),
			mov('2026-10-01T10:00:00.000Z', 'recepcion_compra', 0, 10, { costo_unitario: 2.4 }),
			mov('2026-10-04T10:00:00.000Z', 'ajuste_manual', 7, 8),
		]);
		expect(k.movimientos.map((r) => [r.entrada, r.salida, r.existencia])).toEqual([
			[10, 0, 10],
			[0, 3, 7],
			[1, 0, 8],
		]);
		expect(k.saldo_inicial).toBe(0);
		expect(k.total_entradas).toBe(11);
		expect(k.total_salidas).toBe(3);
		expect(k.saldo_final).toBe(8);
		expect(k.valor_final).toBe(20);
		expect(k.movimientos[0]!.costo_unitario).toBe(2.4);
		expect(k.movimientos[1]!.documento).toBe('T-0001');
	});

	test('el rango deja fuera lo anterior como saldo inicial y corta lo posterior', () => {
		const k = build_kardex(
			product,
			[
				mov('2026-09-20T10:00:00', 'recepcion_compra', 0, 50),
				mov('2026-10-02T10:00:00', 'salida_entrega', 50, 45),
				mov('2026-11-01T10:00:00', 'salida_entrega', 45, 40),
			],
			{ desde: '2026-10-01', hasta: '2026-10-31' },
		);
		expect(k.saldo_inicial).toBe(50);
		expect(k.movimientos).toHaveLength(1);
		expect(k.saldo_final).toBe(45);
	});

	test('sin movimientos en el rango el saldo final es el inicial', () => {
		const k = build_kardex(product, [mov('2026-09-20T10:00:00', 'recepcion_compra', 0, 12)], {
			desde: '2026-10-01',
		});
		expect(k.movimientos).toHaveLength(0);
		expect(k.saldo_inicial).toBe(12);
		expect(k.saldo_final).toBe(12);
	});

	test('apartados y traslados no cambian la existencia; sin columnas de stock se deduce del tipo', () => {
		expect(movement_delta(mov('2026-10-01', 'apartado_logistica', 10, 10))).toBe(0);
		expect(movement_delta({ tipo_movimiento: 'transferencia_interna', cantidad: 4 })).toBe(0);
		expect(movement_delta({ tipo_movimiento: 'recepcion_compra', cantidad: 4 })).toBe(4);
		expect(movement_delta({ tipo_movimiento: 'salida_entrega', cantidad: 4 })).toBe(-4);
	});

	test('el traslado muestra origen y destino con su existencia antes y después (#216)', () => {
		const k = build_kardex(product, [
			mov('2026-10-01', 'recepcion_compra', 0, 500),
			{
				...mov('2026-10-02', 'transferencia_interna', 500, 500),
				ubicacion_origen_nombre: 'PRUEBAALBA/ALMACEN',
				ubicacion_destino_nombre: 'PRUEBAALBA/ESTANTE2',
				stock_ubicacion_origen_previo: 500,
				stock_ubicacion_origen_resultante: 490,
				stock_ubicacion_destino_previo: 0,
				stock_ubicacion_destino_resultante: 10,
			},
		]);
		const traslado = k.movimientos[1]!;
		expect(traslado.ubicacion).toBe('PRUEBAALBA/ALMACEN (500 → 490) → PRUEBAALBA/ESTANTE2 (0 → 10)');
		expect(traslado.existencia).toBe(500);
		expect(traslado.entrada).toBe(0);
		expect(traslado.salida).toBe(0);
	});

	test('por almacén: el saldo corrido cuadra con la matriz en un producto con 3 almacenes', () => {
		const CEN = 'cen00000000000000000001';
		const CEN_A1 = 'cen00000000000000000002';
		const CEN_A2 = 'cen00000000000000000003';
		const NOR = 'nor00000000000000000001';
		const GEN = 'gen00000000000000000001';
		const scope_cen = new Set([CEN, CEN_A1, CEN_A2]);
		const scope_nor = new Set([NOR]);
		const movs = [
			mov('2026-10-01T10:00:00', 'recepcion_compra', 0, 100, {
				cantidad: 100,
				ubicacion_destino_id: CEN_A1,
				ubicacion_destino_nombre: 'CEN-A1',
			}),
			mov('2026-10-02T10:00:00', 'recepcion_compra', 100, 150, {
				cantidad: 50,
				ubicacion_destino_id: NOR,
				ubicacion_destino_nombre: 'NOR',
			}),
			mov('2026-10-03T10:00:00', 'salida_entrega', 150, 140, {
				cantidad: 10,
				ubicacion_origen_id: CEN_A2,
				ubicacion_origen_nombre: 'CEN-A2',
			}),
			{
				...mov('2026-10-04T10:00:00', 'transferencia_interna', 140, 140, {
					cantidad: 20,
					ubicacion_origen_id: CEN_A1,
					ubicacion_origen_nombre: 'CEN-A1',
					ubicacion_destino_id: NOR,
					ubicacion_destino_nombre: 'NOR',
				}),
				stock_ubicacion_origen_previo: 100,
				stock_ubicacion_origen_resultante: 80,
				stock_ubicacion_destino_previo: 50,
				stock_ubicacion_destino_resultante: 70,
			},
			mov('2026-10-05T10:00:00', 'apartado_logistica', 140, 140, {
				cantidad: 5,
				ubicacion_origen_id: CEN_A1,
				ubicacion_origen_nombre: 'CEN-A1',
			}),
			mov('2026-10-06T10:00:00', 'salida_entrega', 140, 135, {
				cantidad: 5,
				ubicacion_origen_id: NOR,
				ubicacion_origen_nombre: 'NOR',
			}),
		];
		expect(build_kardex(product, movs).saldo_final).toBe(135);

		const cen = build_kardex(product, movs, { almacen: CEN, almacen_ids: scope_cen });
		expect(cen.movimientos.map((r) => [r.entrada, r.salida, r.existencia])).toEqual([
			[100, 0, 100],
			[0, 10, 90],
			[0, 20, 70],
			[0, 0, 70],
		]);
		expect(cen.saldo_final).toBe(70);
		expect(cen.total_entradas).toBe(100);
		expect(cen.total_salidas).toBe(30);
		expect(cen.almacen_id).toBe(CEN);

		const nor = build_kardex(product, movs, { almacen_ids: scope_nor });
		expect(nor.movimientos.map((r) => r.existencia)).toEqual([50, 70, 65]);
		expect(nor.saldo_final).toBe(65);
		expect(build_kardex(product, movs, { almacen_ids: new Set([GEN]) }).saldo_final).toBe(0);

		const matriz = build_stock_matrix(
			[
				{ producto: PRODUCTO, ubicacion: CEN_A1, cantidad: 70, cantidad_apartada: 5, cantidad_disponible: 65 },
				{ producto: PRODUCTO, ubicacion: NOR, cantidad: 65, cantidad_apartada: 0, cantidad_disponible: 65 },
			],
			new Map([[PRODUCTO, product]]),
			new Map<string, ImperiumDoc>([
				[CEN, { _id: CEN, codigo: 'CEN', name: 'Centro', tipo: 'almacen', sucursal: 's1' }],
				[CEN_A1, { _id: CEN_A1, codigo: 'CEN-A1', name: 'A1', tipo: 'almacen', parent: CEN }],
				[NOR, { _id: NOR, codigo: 'NOR', name: 'Norte', tipo: 'almacen', sucursal: 's2' }],
			]),
		);
		expect(matriz.filas.find((r) => r.almacen_id === CEN)?.cantidad).toBe(cen.saldo_final);
		expect(matriz.filas.find((r) => r.almacen_id === NOR)?.cantidad).toBe(nor.saldo_final);

		const rango = build_kardex(product, movs, {
			desde: '2026-10-04',
			almacen_ids: scope_cen,
		});
		expect(rango.saldo_inicial).toBe(90);
		expect(rango.saldo_final).toBe(70);
		expect(movement_warehouse_delta(movs[2]!, scope_nor)).toEqual({ delta: 0, touched: false });
		expect(movement_warehouse_delta(movs[4]!, scope_cen)).toEqual({ delta: 0, touched: true });
	});

	test('canal y cuenta preparados: filtran solo movimientos que ya los traen', () => {
		const CEN_A1 = 'cen00000000000000000002';
		const movs = [
			mov('2026-10-01T10:00:00', 'recepcion_compra', 0, 10, {
				cantidad: 10,
				ubicacion_destino_id: CEN_A1,
			}),
			mov('2026-10-02T10:00:00', 'salida_entrega', 10, 7, {
				cantidad: 3,
				ubicacion_origen_id: CEN_A1,
				canal: 'mercadolibre',
				cuenta_canal: 'ml-2',
			}),
			mov('2026-10-03T10:00:00', 'salida_entrega', 7, 5, {
				cantidad: 2,
				ubicacion_origen_id: CEN_A1,
				canal: 'pos',
			}),
		];
		const por_canal = build_kardex(product, movs, { canal: 'MercadoLibre' });
		expect(por_canal.movimientos).toHaveLength(1);
		expect(por_canal.movimientos[0]).toMatchObject({ canal: 'mercadolibre', cuenta_canal: 'ml-2', salida: 3 });
		expect(por_canal.canal).toBe('MercadoLibre');
		const por_cuenta = build_kardex(product, movs, { cuenta_canal: 'ML-2' });
		expect(por_cuenta.movimientos).toHaveLength(1);
		expect(por_cuenta.cuenta_canal).toBe('ML-2');
		expect(build_kardex(product, movs).movimientos).toHaveLength(3);
	});

	test('fechas inválidas o invertidas se rechazan', () => {
		expect(() => kardex_bounds({ desde: 'ayer' })).toThrow('Fecha inválida');
		expect(() => kardex_bounds({ desde: '2026-10-05', hasta: '2026-10-01' })).toThrow('posterior');
	});

	test('lee movimientos por producto o producto_id sin duplicar y ruta GET declarada', async () => {
		const rows = [
			mov('2026-10-01T10:00:00', 'recepcion_compra', 0, 5),
			{ ...mov('2026-10-02T10:00:00', 'salida_entrega', 5, 4), producto: undefined, producto_id: PRODUCTO },
			mov('2026-10-03T10:00:00', 'salida_entrega', 4, 3, { producto: 'otro' }),
		];
		const store = {
			has: (r: string) => r === 'products' || r === 'inventory-movement',
			find_id: async (_r: string, id: string) => (id === PRODUCTO ? product : null),
			async *scan(_r: string, opts: { where: Record<string, unknown> }) {
				const [k, v] = Object.entries(opts.where)[0]!;
				yield rows.filter((row) => (row as Record<string, unknown>)[k] === v);
			},
		} as unknown as ImperiumStore;
		const k = await product_kardex(store, PRODUCTO);
		expect(k.movimientos.map((r) => r.existencia)).toEqual([5, 4]);
		await expect(product_kardex(store, 'nada')).rejects.toThrow('El producto no existe');
		expect(
			(extra_routes as Array<Record<string, string>>).some(
				(r) => r.resource === 'inventory-movement' && r.method === 'get' && r.path === '/kardex/:producto_id' && r.action === 'read_kardex',
			),
		).toBe(true);
	});

	test('con almacén resuelve su alcance (y rechaza uno inexistente)', async () => {
		const CEN = 'cen00000000000000000001';
		const CEN_A1 = 'cen00000000000000000002';
		const NOR = 'nor00000000000000000001';
		const locations: ImperiumDoc[] = [
			{ _id: CEN, codigo: 'CEN', name: 'Centro', tipo: 'almacen', sucursal: 's1' },
			{ _id: CEN_A1, codigo: 'CEN-A1', name: 'A1', tipo: 'almacen', parent: CEN },
			{ _id: NOR, codigo: 'NOR', name: 'Norte', tipo: 'almacen', sucursal: 's2' },
		];
		const rows = [
			mov('2026-10-01T10:00:00', 'recepcion_compra', 0, 40, {
				cantidad: 40,
				ubicacion_destino_id: CEN_A1,
			}),
			mov('2026-10-02T10:00:00', 'recepcion_compra', 40, 55, {
				cantidad: 15,
				ubicacion_destino_id: NOR,
			}),
		];
		const store = {
			has: (r: string) => ['products', 'inventory-movement', 'inventory-internal-location'].includes(r),
			find_id: async (r: string, id: string) => {
				if (r === 'products') return id === PRODUCTO ? product : null;
				if (r === 'inventory-internal-location') return locations.find((l) => l._id === id) ?? null;
				return null;
			},
			async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
				if (resource === 'inventory-internal-location') {
					yield locations;
					return;
				}
				const [k, v] = Object.entries(opts.where ?? {})[0] ?? [];
				yield rows.filter((row) => k && (row as Record<string, unknown>)[k] === v);
			},
		} as unknown as ImperiumStore;
		const k = await product_kardex(store, PRODUCTO, { almacen: CEN });
		expect(k.saldo_final).toBe(40);
		expect(k.movimientos).toHaveLength(1);
		expect(k.almacen_id).toBe(CEN);
		await expect(product_kardex(store, PRODUCTO, { almacen: 'no-existe' })).rejects.toThrow(
			'El almacén indicado no existe',
		);
	});
});
