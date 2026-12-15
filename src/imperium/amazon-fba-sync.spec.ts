import { describe, expect, test } from 'bun:test';
import { memory_store } from './canales-memory-store.ts';
import { register_manual_movement } from './inventory-manual-movement.ts';
import { sincronizar_existencia_fba } from './amazon-fba-sync.ts';

const PRODUCTO = '507f1f77bcf86cd799439013';

function tienda() {
	return memory_store({
		products: [{ _id: PRODUCTO, name: 'Playera', codigo: 'SKU-1', existencia: 0 }],
		'inventory-internal-location': [],
		'inventory-stock-quant': [],
		'inventory-movement': [],
		configuration: [],
	});
}

describe('sincronización FBA', () => {
	test('deja el fulfillable como valor absoluto y la segunda pasada no mueve', async () => {
		const store = tienda();
		const primera = await sincronizar_existencia_fba(store, [{ sku: 'SKU-1', fulfillable: 4 }], {
			cuenta_id: 'c1',
			alias: 'Tienda',
		});
		expect(primera.ajustados).toBe(1);
		expect(store.data['inventory-internal-location'][0]).toMatchObject({
			tipo: 'canal_externo',
			name: 'Amazon FBA · Tienda',
			canal: 'amazon',
		});
		expect(store.data['inventory-stock-quant'][0]?.cantidad).toBe(4);
		expect(store.data['inventory-movement'][0]).toMatchObject({ canal: 'amazon', documento_tipo: 'sync-fba' });

		const segunda = await sincronizar_existencia_fba(store, [{ sku: 'SKU-1', fulfillable: 4 }], {
			cuenta_id: 'c1',
			alias: 'Tienda',
		});
		expect(segunda.iguales).toBe(1);
		expect(segunda.ajustados).toBe(0);
		expect(store.data['inventory-movement']).toHaveLength(1);

		const tercera = await sincronizar_existencia_fba(store, [{ sku: 'SKU-1', fulfillable: 1 }], {
			cuenta_id: 'c1',
			alias: 'Tienda',
		});
		expect(tercera.ajustados).toBe(1);
		expect(store.data['inventory-stock-quant'][0]?.cantidad).toBe(1);

		const almacen = String(store.data['inventory-internal-location'][0]?._id);
		await expect(
			register_manual_movement(store, {
				tipo: 'entrada_manual',
				producto: PRODUCTO,
				ubicacion: almacen,
				cantidad: 2,
			}),
		).rejects.toThrow(/canal externo/);
		expect(store.data['inventory-stock-quant'][0]?.cantidad).toBe(1);
	});

	test('un sku sin producto queda en desconocidos', async () => {
		const store = tienda();
		const resultado = await sincronizar_existencia_fba(store, [{ sku: 'NO-ESTA', fulfillable: 3 }], {
			cuenta_id: 'c1',
			alias: 'Tienda',
		});
		expect(resultado.desconocidos).toEqual(['NO-ESTA']);
		expect(store.data['inventory-movement']).toHaveLength(0);
	});
});
