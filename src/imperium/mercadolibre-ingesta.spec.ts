import { describe, expect, test } from 'bun:test';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import { ingerir_pedido_ml, purgar_direcciones_ml } from './mercadolibre-ingesta.ts';
import type { PedidoNormalizado } from '@opus-perpetuus/imperium-core-kit';

const CEN = 'loc-centro';

function tienda() {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [{ _id: 'p1', name: 'Playera', codigo: 'PLY-1', existencia: 8, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: 'loc-general', codigo: 'GEN', name: 'General', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
			{ _id: CEN, codigo: 'CEN', name: 'Centro', tipo: 'almacen', nivel: 0 },
		],
		'inventory-stock-quant': [
			{
				_id: 'q1',
				producto: 'p1',
				ubicacion: CEN,
				cantidad: 8,
				cantidad_apartada: 0,
				cantidad_disponible: 8,
			},
		],
		'inventory-movement': [],
		'cuenta-canal': [{ _id: 'ml-1', canal: 'mercadolibre', alias: 'Tienda Norte', almacenes_origen: [CEN] }],
		publicacion: [],
		'regla-reparto': [],
		'trabajo-salida': [],
		'pedido-externo': [],
		'pedido-externo-linea': [],
		'reserva-canal': [],
		pedidos: [],
	});
}

const pedido: PedidoNormalizado = {
	external_order_id: 'ORD-1',
	pack_id: '900',
	estado_canal: 'paid',
	estado: 'pagado',
	comprador_min: { nombre: 'Ana Pérez', ciudad: 'Guadalajara', cp: '44100' },
	moneda: 'MXN',
	total: 199,
	logistica: 'me2',
	lineas: [{ external_line_id: 'ORD-1-1', external_id: 'MLM1', sku: 'PLY-1', cantidad: 1, precio: 199 }],
};

describe('ingesta de Mercado Libre en el hub', () => {
	test('la orden aparta una vez y la cancelación libera', async () => {
		const store = tienda();
		const cifrada = 'enc:v1:v1:direccion-cifrada-de-prueba';
		const primera = await ingerir_pedido_ml(store, pedido, {
			cuenta_id: 'ml-1',
			producto_por_sku: { 'PLY-1': 'p1' },
			direccion_enc: cifrada,
		});
		const segunda = await ingerir_pedido_ml(store, pedido, {
			cuenta_id: 'ml-1',
			producto_por_sku: { 'PLY-1': 'p1' },
			direccion_enc: cifrada,
		});
		expect(primera.creado).toBe(true);
		expect(segunda.creado).toBe(false);
		expect(store.data.pedidos).toHaveLength(1);
		expect(store.data.pedidos[0]).toMatchObject({ origen: 'canal', cuenta_canal: 'ml-1' });
		expect(store.data['pedido-externo'][0]).toMatchObject({ pack_id: '900', direccion_enc: cifrada });
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(1);

		const cancelada = await ingerir_pedido_ml(
			store,
			{ ...pedido, estado: 'cancelado', estado_canal: 'cancelled' },
			{ cuenta_id: 'ml-1', producto_por_sku: { 'PLY-1': 'p1' } },
		);
		expect(cancelada.liberado).toBe(true);
		expect(store.data['reserva-canal'][0]?.estado).toBe('liberada');
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(0);
		expect(store.data.pedidos[0]?.estado).toBe('cancelado');
	});

	test('a los 90 días del cierre se borra la dirección y queda el mínimo del comprador', async () => {
		const store = tienda();
		const cerrado = new Date('2026-01-01T00:00:00.000Z');
		await ingerir_pedido_ml(
			store,
			{ ...pedido, estado: 'entregado' },
			{ cuenta_id: 'ml-1', producto_por_sku: { 'PLY-1': 'p1' }, direccion_enc: 'enc:v1:v1:calle' },
		);
		await store.update('pedido-externo', String(store.data['pedido-externo'][0]?._id), {
			estado: 'entregado',
			actualizado_canal_en: cerrado.toISOString(),
			raw_enc: 'enc:v1:v1:crudo',
		});
		const antes = new Date(cerrado.getTime() + 89 * 24 * 60 * 60 * 1000);
		expect(await purgar_direcciones_ml(store, antes)).toBe(0);
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBe('enc:v1:v1:calle');
		const despues = new Date(cerrado.getTime() + 91 * 24 * 60 * 60 * 1000);
		expect(await purgar_direcciones_ml(store, despues)).toBe(1);
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBeNull();
		expect(store.data['pedido-externo'][0]?.raw_enc).toBeNull();
		expect(store.data['pedido-externo'][0]?.comprador_min).toMatchObject({ nombre: 'Ana Pérez', cp: '44100' });
	});
});
