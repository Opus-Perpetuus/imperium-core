import { describe, expect, test } from 'bun:test';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import {
	cantidad_publicable,
	correr_stock_delta,
	disponible_de_cuenta,
	elegir_regla,
	exclusivo_ajeno,
	precio_de_canal,
	regla_por_defecto,
} from './canales-stock.ts';
import type { ImperiumDoc } from './envelope.ts';

const CEN = 'loc-centro';
const FULL = 'loc-full';
const HOY = new Date('2026-12-15T12:00:00.000Z');

function quant(id: string, ubicacion: string, cantidad: number, extra: ImperiumDoc = {}): ImperiumDoc {
	return {
		_id: id,
		producto: 'p1',
		ubicacion,
		cantidad,
		cantidad_apartada: 0,
		cantidad_disponible: cantidad,
		...extra,
	};
}

function base(extra: Record<string, ImperiumDoc[]> = {}) {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [{ _id: 'p1', name: 'Playera', codigo: 'PLY-1', existencia: 107, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: CEN, codigo: 'CEN', name: 'Centro', tipo: 'almacen', nivel: 0 },
			{ _id: FULL, codigo: 'FULL', name: 'ML Full', tipo: 'canal_externo', nivel: 1, parent: CEN },
		],
		'inventory-stock-quant': [
			quant('q-ok', CEN, 5),
			quant('q-viejo', CEN, 2, { fecha_caducidad: '2020-01-01', lote: 'viejo' }),
			quant('q-full', FULL, 100),
		],
		'inventory-movement': [],
		'cuenta-canal': [{ _id: 'c1', canal: 'mercadolibre', alias: 'Tienda 1', almacenes_origen: [CEN] }],
		publicacion: [
			{
				_id: 'pub-1',
				cuenta_id: 'c1',
				producto_id: 'p1',
				external_id: 'MLM1',
				logistica: 'me2',
				stock_publicado: 0,
				stock_version: 'v1',
			},
		],
		'regla-reparto': [],
		'trabajo-salida': [],
		...extra,
	});
}

describe('stock publicable', () => {
	test('el disponible ignora canal externo y lotes caducados', async () => {
		const store = base();
		expect(await disponible_de_cuenta(store, 'p1', [CEN], HOY)).toBe(5);
		expect(await disponible_de_cuenta(store, 'p1', [FULL], HOY)).toBe(0);
	});

	test('compartido al 100 % con colchón de 1, y el resto de modos', () => {
		const base_regla = regla_por_defecto('c1');
		expect(cantidad_publicable(10, base_regla, false)).toBe(9);
		expect(cantidad_publicable(10, { ...base_regla, modo: 'porcentaje', valor: 50, colchon: 0 }, false)).toBe(5);
		expect(cantidad_publicable(10, { ...base_regla, modo: 'cuota_fija', valor: 3, colchon: 1 }, false)).toBe(3);
		expect(cantidad_publicable(10, { ...base_regla, modo: 'cuota_fija', valor: 20, colchon: 1 }, false)).toBe(9);
		expect(
			cantidad_publicable(10, { ...base_regla, colchon: 0, minimo_para_publicar: 5, tope: 4 }, false),
		).toBe(0);
		expect(cantidad_publicable(10, { ...base_regla, colchon: 0, tope: 2 }, false)).toBe(2);
		expect(cantidad_publicable(10, { ...base_regla, modo: 'no_publicar' }, false)).toBe(0);
		expect(cantidad_publicable(10, base_regla, true)).toBe(0);
	});

	test('la regla más específica gana y el exclusivo apaga a las demás cuentas', () => {
		const reglas = [
			regla_por_defecto('c1'),
			{ cuenta_id: 'c1', producto_id: 'p1', modo: 'porcentaje' as const, valor: 50, colchon: 0 },
			{ cuenta_id: 'c2', modo: 'exclusivo' as const, colchon: 1 },
		];
		expect(elegir_regla(reglas, 'c1', 'p1', '').modo).toBe('porcentaje');
		expect(exclusivo_ajeno(reglas, 'c1', 'p1', '', ['c1', 'c2'])).toBe(true);
		expect(exclusivo_ajeno(reglas, 'c2', 'p1', '', ['c1', 'c2'])).toBe(false);
	});

	test('el precio es la lista más el porcentaje, en pesos', () => {
		expect(precio_de_canal(100, 10)).toBe(110);
		expect(precio_de_canal(99, 2.5)).toBe(101);
		expect(precio_de_canal(10.4, 0)).toBe(10);
	});

	test('diez movimientos seguidos generan un solo push_stock', async () => {
		const store = base();
		for (let n = 1; n <= 10; n++) {
			store.data['inventory-movement'].push({
				_id: `m${String(n).padStart(2, '0')}`,
				producto: 'p1',
				fecha_movimiento: `2026-12-15T12:00:${String(n).padStart(2, '0')}.000Z`,
				tipo_movimiento: 'salida',
				cantidad: 1,
			});
		}
		const lectura = await correr_stock_delta(store, '', HOY);
		expect(lectura.productos).toEqual(['p1']);
		expect(lectura.trabajos).toBe(1);
		expect(store.data['trabajo-salida']).toHaveLength(1);
		expect(store.data['trabajo-salida'][0]).toMatchObject({
			tipo: 'push_stock',
			coalesce_key: 'stock:c1:p1',
			prioridad: 'normal',
		});
		const segunda = await correr_stock_delta(store, lectura.cursor, HOY);
		expect(segunda.trabajos).toBe(0);
		expect(store.data['trabajo-salida']).toHaveLength(1);
	});
});
