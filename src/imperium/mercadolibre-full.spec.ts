import { describe, expect, test } from 'bun:test';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { es_canal_externo } from './location-flow.ts';
import { memory_store } from './canales-memory-store.ts';
import { stock_propio_y_canal } from './warehouse-scope.ts';
import {
	apartar_envio_full,
	aplicar_operaciones_full,
	asegurar_almacenes_full,
	cancelar_apartado_full,
	cuadre_almacen_full,
	despachar_envio_full,
} from './mercadolibre-full.ts';

const ORIGEN = 'loc-principal';

function tienda() {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [{ _id: 'p1', name: 'Codo', codigo: 'COD-1', existencia: 10, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: ORIGEN, codigo: 'PRIN', name: 'Almacén principal', tipo: 'almacen', segmento_codigo: 'PRIN', nivel: 0 },
		],
		'inventory-stock-quant': [
			{
				_id: 'q1',
				producto: 'p1',
				producto_id: 'p1',
				ubicacion: ORIGEN,
				ubicacion_id: ORIGEN,
				cantidad: 10,
				cantidad_apartada: 0,
				cantidad_disponible: 10,
			},
		],
		'inventory-movement': [],
	});
}

describe('almacén virtual y movimientos de Full', () => {
	test('crea ML Full y su tránsito, y repetir la operación no duplica', async () => {
		const store = tienda();
		const lugares = await asegurar_almacenes_full(store, {
			cuenta_id: 'cuenta-1',
			alias: 'Raúl',
			almacen_origen_id: ORIGEN,
		});
		const otra = await asegurar_almacenes_full(store, {
			cuenta_id: 'cuenta-1',
			alias: 'Raúl',
			almacen_origen_id: ORIGEN,
		});
		expect(otra).toEqual(lugares);
		const full = await store.find_id('inventory-internal-location', lugares.full_id);
		const transito = await store.find_id('inventory-internal-location', lugares.transito_id);
		expect(full?.name).toBe('ML Full · Raúl');
		expect(es_canal_externo(full)).toBe(true);
		expect(transito?.name).toBe('En tránsito a Full · Raúl');
		expect(transito?.tipo).toBe('transito');
		await store.insert('inventory-stock-quant', {
			_id: 'qt',
			producto: 'p1',
			ubicacion: lugares.transito_id,
			cantidad: 10,
			cantidad_apartada: 0,
			cantidad_disponible: 10,
		});
		const ctx = { ...lugares, cuenta_id: 'cuenta-1', producto_por_inventory: { INV: 'p1' } };
		const ops = [
			{ operation_id: 'IN1', tipo: 'inbound_reception', inventory_id: 'INV', cantidad: 10, fecha: '2026-12-01', inbound_id: 'INB', shipment_id: '' },
			{ operation_id: 'V1', tipo: 'sale_confirmation', inventory_id: 'INV', cantidad: 2, fecha: '2026-12-02', inbound_id: '', shipment_id: 'SH' },
			{ operation_id: 'D1', tipo: 'damaged_removal', inventory_id: 'INV', cantidad: 1, fecha: '2026-12-03', inbound_id: '', shipment_id: '' },
		];
		await aplicar_operaciones_full(store, ops, ctx);
		const repetida = await aplicar_operaciones_full(store, [ops[1]!], ctx);
		expect(repetida[0]?.repetida).toBe(true);
		expect(store.data['inventory-movement']?.filter((row) => row.dedupe_key === 'ml-full:V1')).toHaveLength(1);
		const cuadre = await cuadre_almacen_full(store, 'p1', lugares, { available_quantity: 7, not_available_quantity: 1 });
		expect(cuadre.cuadra).toBe(true);
		const producto = await store.find_id('products', 'p1');
		const partes = await stock_propio_y_canal(store, producto!);
		expect(partes.canal).toBe(7);
		expect(partes.propio).toBe(11);
	});

	test('el retiro vuelve al almacén propio y el apartado no deja negativo', async () => {
		const store = tienda();
		const lugares = await asegurar_almacenes_full(store, {
			cuenta_id: 'cuenta-1',
			alias: 'Principal',
			almacen_origen_id: ORIGEN,
		});
		await store.insert('inventory-stock-quant', {
			_id: 'qf',
			producto: 'p1',
			ubicacion: lugares.full_id,
			cantidad: 4,
			cantidad_apartada: 0,
			cantidad_disponible: 4,
		});
		const ctx = { ...lugares, cuenta_id: 'cuenta-1', producto_por_inventory: { INV: 'p1' } };
		await aplicar_operaciones_full(store, [
			{ operation_id: 'R1', tipo: 'withdrawal_reservation', inventory_id: 'INV', cantidad: 4, fecha: '', inbound_id: '', shipment_id: '' },
			{ operation_id: 'R2', tipo: 'withdrawal_delivery', inventory_id: 'INV', cantidad: 4, fecha: '', inbound_id: '', shipment_id: '' },
		], ctx);
		const propio = store.data['inventory-stock-quant']?.find((row) => row.ubicacion === ORIGEN);
		const full = store.data['inventory-stock-quant']?.find((row) => row.ubicacion === lugares.full_id);
		expect(Number(propio?.cantidad)).toBe(14);
		expect(Number(full?.cantidad)).toBe(0);
		await expect(apartar_envio_full(store, {
			envio_id: 'ev-mas',
			origen_id: ORIGEN,
			lineas: [{ producto_id: 'p1', cantidad: 20 }],
		})).rejects.toThrow(/negativa|existencia/i);
		expect(Number(store.data['inventory-stock-quant']?.find((row) => row._id === 'q1')?.cantidad)).toBe(14);
		await apartar_envio_full(store, {
			envio_id: 'ev-1',
			origen_id: ORIGEN,
			lineas: [{ producto_id: 'p1', cantidad: 4 }],
		});
		await apartar_envio_full(store, {
			envio_id: 'ev-1',
			origen_id: ORIGEN,
			lineas: [{ producto_id: 'p1', cantidad: 4 }],
		});
		const apartado = store.data['inventory-stock-quant']?.find((row) => row._id === 'q1');
		expect(Number(apartado?.cantidad_apartada)).toBe(4);
		await cancelar_apartado_full(store, { envio_id: 'ev-1', lineas: [{ producto_id: 'p1' }] });
		expect(Number(store.data['inventory-stock-quant']?.find((row) => row._id === 'q1')?.cantidad_apartada)).toBe(0);
		await apartar_envio_full(store, {
			envio_id: 'ev-2',
			origen_id: ORIGEN,
			lineas: [{ producto_id: 'p1', cantidad: 4 }],
		});
		await expect(despachar_envio_full(store, {
			envio_id: 'ev-2',
			cuenta_id: 'cuenta-1',
			origen_id: ORIGEN,
			transito_id: lugares.transito_id,
			lineas: [{ producto_id: 'p1', declarado: 4, enviado: 6 }],
		})).rejects.toThrow(/sobreenvío/i);
		expect(Number(store.data['inventory-stock-quant']?.find((row) => row._id === 'q1')?.cantidad)).toBe(14);
		await despachar_envio_full(store, {
			envio_id: 'ev-2',
			cuenta_id: 'cuenta-1',
			origen_id: ORIGEN,
			transito_id: lugares.transito_id,
			lineas: [{ producto_id: 'p1', declarado: 4, enviado: 4 }],
		});
		const origen = store.data['inventory-stock-quant']?.find((row) => row._id === 'q1');
		const transito = store.data['inventory-stock-quant']?.find((row) => row.ubicacion === lugares.transito_id);
		expect(Number(origen?.cantidad)).toBe(10);
		expect(Number(origen?.cantidad_apartada)).toBe(0);
		expect(Number(transito?.cantidad)).toBe(4);
	});
});
