import { describe, expect, test } from 'bun:test';
import { secret_field } from '@opus-perpetuus/imperium-core-kit';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import { precio_de_canal } from './canales-stock.ts';
import {
	ingerir_pedido_shopify,
	purgar_direcciones_vencidas,
	redactar_cliente_shopify,
	redactar_tienda_shopify,
} from './shopify-ingesta.ts';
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
		'cuenta-canal': [
			{
				_id: 'c1',
				canal: 'shopify',
				alias: 'Norte',
				external_account_id: 'norte.myshopify.com',
				almacenes_origen: [CEN],
			},
		],
		publicacion: [],
		'mapeo-sku': [{ _id: 'm1', cuenta_id: 'c1', sku_externo: 'SKU-1', producto_id: 'p1', factor: 1 }],
		'pedido-externo': [],
		'pedido-externo-linea': [],
		'reserva-canal': [],
		pedidos: [],
	});
}

const pedido: PedidoNormalizado = {
	external_order_id: '1001',
	estado: 'pagado',
	estado_canal: 'paid',
	comprador_min: { nombre: 'Ana Pérez', ciudad: 'Guadalajara', cp: '44100' },
	moneda: 'MXN',
	total: 110,
	logistica: 'shopify',
	lineas: [{ external_line_id: 'gid://shopify/LineItem/1', sku: 'SKU-1', cantidad: 1, precio: 110 }],
};

describe('pedido de Shopify en Ventas', () => {
	test('aparta al recibir, factura global y no guarda la calle en claro', async () => {
		const store = tienda();
		const cifrado = secret_field({ slug: 'shopify', env: { CANAL_SHOPIFY_TOKEN_KEY: 'material-de-prueba' } });
		const direccion_enc = cifrado.encrypt('Calle 1');
		expect(precio_de_canal(100, 10)).toBe(110);
		const ingreso = await ingerir_pedido_shopify(store, pedido, {
			cuenta_id: 'c1',
			direccion_enc,
			cliente_id: 'gid://shopify/Customer/7',
		});
		expect(ingreso.creado).toBe(true);
		expect(ingreso.facturacion).toBe('global');
		expect(store.data.pedidos[0]).toMatchObject({ origen: 'canal', cuenta_canal: 'c1', facturacion: 'global' });
		expect(store.data['reserva-canal']).toHaveLength(1);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(1);
		const guardado = JSON.stringify(store.data['pedido-externo'][0]);
		expect(guardado).toContain('enc:v1:');
		expect(guardado).not.toContain('Calle 1');
		expect(store.data['pedido-externo'][0]?.comprador_min).toMatchObject({ ciudad: 'Guadalajara', cp: '44100' });

		const otra = await ingerir_pedido_shopify(store, { ...pedido, pide_factura: true } as PedidoNormalizado, {
			cuenta_id: 'c1',
			direccion_enc,
			pide_factura: true,
		});
		expect(otra.creado).toBe(false);
		expect(otra.facturacion).toBe('individual');
		expect(store.data.pedidos[0]?.facturacion).toBe('individual');
	});

	test('la dirección se borra a los 90 días y al pedido de cumplimiento', async () => {
		const store = tienda();
		await ingerir_pedido_shopify(store, pedido, { cuenta_id: 'c1', direccion_enc: 'enc:v1:v1:direccion', cliente_id: 'gid://shopify/Customer/7' });
		store.data['pedido-externo'][0]!.estado = 'entregado';
		store.data['pedido-externo'][0]!.actualizado_canal_en = '2026-01-01T00:00:00.000Z';
		store.data['pedido-externo'][0]!.raw_enc = 'enc:v1:v1:crudo';
		expect(await purgar_direcciones_vencidas(store, new Date('2026-03-01T00:00:00.000Z'))).toBe(0);
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBe('enc:v1:v1:direccion');
		expect(await purgar_direcciones_vencidas(store, new Date('2026-04-02T00:00:00.000Z'))).toBe(1);
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBeNull();
		expect(store.data['pedido-externo'][0]?.raw_enc).toBeNull();

		await store.update('pedido-externo', String(store.data['pedido-externo'][0]?._id), {
			direccion_enc: 'enc:v1:v1:otra',
			raw_enc: 'enc:v1:v1:crudo',
		});
		expect(await redactar_cliente_shopify(store, 'norte.myshopify.com', 'gid://shopify/Customer/9')).toBe(0);
		expect(await redactar_cliente_shopify(store, 'norte', 'gid://shopify/Customer/7')).toBe(1);
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBeNull();

		await store.update('pedido-externo', String(store.data['pedido-externo'][0]?._id), { direccion_enc: 'enc:v1:v1:tienda' });
		expect(await redactar_tienda_shopify(store, 'https://norte.myshopify.com/admin')).toBe(1);
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBeNull();
	});
});
