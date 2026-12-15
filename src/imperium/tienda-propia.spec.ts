import { describe, expect, test } from 'bun:test';
import { create_token_keyring } from '@opus-perpetuus/imperium-core-kit';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import { dedupe_reserva, ingerir_pedido_externo } from './canales-pedidos.ts';
import {
	RFC_PUBLICO_EN_GENERAL,
	TTL_CHECKOUT_MS,
	apartar_checkout,
	confirmar_checkout,
	dedupe_checkout,
	direccion_visible,
	guardar_direccion,
	liberar_checkout,
	modo_facturacion,
	publicar_seleccion,
	purgar_direcciones,
	registrar_entrega,
	vencer_reservas,
	cerrar_pedido_tienda,
} from './tienda-propia.ts';

const CEN = 'loc-centro';
const FULL = 'loc-full';
const AHORA = new Date('2026-12-15T12:00:00.000Z');
const KEYRING = create_token_keyring({
	keys: { v1: 'material-de-prueba-tienda' },
	current_key_id: 'v1',
});

function tienda() {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [{ _id: 'p1', name: 'Playera marina', codigo: 'PLY-1', precio_venta: 100, existencia: 10, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: 'loc-general', codigo: 'GEN', name: 'General', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
			{ _id: CEN, codigo: 'CEN', name: 'Centro', tipo: 'almacen', nivel: 0 },
			{ _id: FULL, codigo: 'FULL', name: 'Canal', tipo: 'canal_externo', nivel: 1, parent: CEN },
		],
		'inventory-stock-quant': [
			{ _id: 'q1', producto: 'p1', ubicacion: CEN, cantidad: 8, cantidad_apartada: 0, cantidad_disponible: 8 },
			{ _id: 'q-viejo', producto: 'p1', ubicacion: CEN, cantidad: 2, cantidad_apartada: 0, fecha_caducidad: '2020-01-01', lote: 'viejo' },
			{ _id: 'q-full', producto: 'p1', ubicacion: FULL, cantidad: 100, cantidad_apartada: 0, cantidad_disponible: 100 },
		],
		'inventory-movement': [],
		'cuenta-canal': [
			{
				_id: 'c1',
				canal: 'tienda-propia',
				alias: 'Tienda',
				almacenes_origen: [CEN],
				sucursales: ['Centro'],
				envio_local: true,
			},
		],
		publicacion: [
			{
				_id: 'pub-1',
				cuenta_id: 'c1',
				producto_id: 'p1',
				external_id: 'tp-PLY-1',
				logistica: 'envio_local',
				stock_publicado: 0,
			},
		],
		'regla-reparto': [],
		'trabajo-salida': [],
		'pedido-externo': [],
		'pedido-externo-linea': [],
		'reserva-canal': [],
		'reserva-checkout': [],
		'pedido-tienda': [],
		'entrega-tienda': [],
		'publicacion-tienda': [],
		pedidos: [],
	});
}

const checkout = {
	cuenta_id: 'c1',
	carrito_id: 'cart-1',
	lineas: [{ linea_id: 'L1', producto_id: 'p1', cantidad: 1, precio: 110 }],
};

const pedido = {
	cuenta_id: 'c1',
	carrito_id: 'cart-1',
	external_order_id: 'ORD-1',
	estado: 'pagado',
	estado_canal: 'paid',
	comprador_min: { nombre: 'Ana Pérez', ciudad: 'Guadalajara', cp: '44100' },
	moneda: 'MXN',
	total: 110,
	lineas: [{ external_line_id: 'L1', producto_id: 'p1', cantidad: 1, precio: 110, publicacion_id: 'pub-1' }],
};

describe('publicar inventario', () => {
	test('manda source inventario, stock vivo y precio de lista más el porcentaje', async () => {
		const store = tienda();
		const cuerpos: unknown[] = [];
		const hecha = await publicar_seleccion(
			store,
			{
				cuenta_id: 'c1',
				producto_id: 'p1',
				sku: 'PLY-1',
				titulo: 'Playera marina',
				precio_lista: 100,
				porcentaje: 10,
				familia: 'Sportoc',
				atributos: { talla: 'M' },
				destacado: true,
			},
			async (route, body) => {
				cuerpos.push({ route, body });
				return { id: 'tp-PLY-1' };
			},
			AHORA,
		);
		expect(hecha).toMatchObject({
			external_id: 'tp-PLY-1',
			source: 'inventario',
			stock: 7,
			precio: 110,
			base_price_cents: 11000,
		});
		expect(cuerpos[0]).toMatchObject({
			route: 'POST /catalog/inventario',
			body: { source: 'inventario', stock: 7, base_price_cents: 11000, destacado: true },
		});
		expect(store.data['publicacion-tienda'][0]?.source).toBe('inventario');
	});
});

describe('checkout', () => {
	test('aparta 30 min, confirma sin segunda reserva y cancelar libera', async () => {
		const store = tienda();
		const primero = await apartar_checkout(store, checkout, AHORA);
		const segundo = await apartar_checkout(store, checkout, AHORA);
		const llave = dedupe_checkout('c1', 'cart-1', 'L1');
		expect(primero.dedupe_keys).toEqual([llave]);
		expect(segundo.dedupe_keys).toEqual([llave]);
		expect(Date.parse(primero.expira_en) - AHORA.getTime()).toBe(TTL_CHECKOUT_MS);
		expect(store.data['reserva-checkout']).toHaveLength(1);
		expect(store.data['inventory-movement'].filter((row) => String(row.dedupe_key).startsWith(llave))).toHaveLength(1);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(1);

		const venta = await confirmar_checkout(store, pedido, AHORA);
		expect(venta.via).toBe('checkout');
		expect(venta.creado).toBe(true);
		expect(venta.reservas).toEqual([llave]);
		expect(store.data.pedidos[0]).toMatchObject({ origen: 'canal', cuenta_canal: 'c1' });
		expect(store.data['pedido-externo-linea'][0]?.dedupe_key).toBe(llave);
		expect(store.data['pedido-externo-linea'][0]?.dedupe_key).not.toBe(dedupe_reserva('c1', 'ORD-1', 'L1'));
		expect(store.data['inventory-movement'].filter((row) => String(row.dedupe_key).startsWith(llave))).toHaveLength(1);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(1);
		expect(store.data['reserva-checkout'][0]?.expira_en).toBeNull();

		const otra = await confirmar_checkout(store, pedido, AHORA);
		expect(otra.creado).toBe(false);
		expect(store.data.pedidos).toHaveLength(1);

		const tarde = new Date(AHORA.getTime() + TTL_CHECKOUT_MS + 1000);
		expect(await vencer_reservas(store, tarde)).toEqual([]);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(1);

		const cancelada = await ingerir_pedido_externo(store, { ...pedido, estado: 'cancelado' });
		expect(cancelada.liberado).toBe(true);
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(0);
	});

	test('sin apartado previo, el pedido reserva al recibirse', async () => {
		const store = tienda();
		const venta = await confirmar_checkout(store, { ...pedido, carrito_id: '' }, AHORA);
		expect(venta.via).toBe('ingesta');
		expect(store.data['reserva-canal'][0]?.dedupe_key).toBe(dedupe_reserva('c1', 'ORD-1', 'L1'));
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(1);
	});

	test('al vencer o cancelar el carrito se libera', async () => {
		const store = tienda();
		await apartar_checkout(store, checkout, AHORA);
		const tarde = new Date(AHORA.getTime() + TTL_CHECKOUT_MS + 1);
		const vencidas = await vencer_reservas(store, tarde);
		expect(vencidas).toEqual([dedupe_checkout('c1', 'cart-1', 'L1')]);
		expect(store.data['reserva-checkout'][0]?.estado).toBe('liberada');
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(0);
		expect(store.data.pedidos).toHaveLength(0);

		const otro = tienda();
		await apartar_checkout(otro, checkout, AHORA);
		expect(await liberar_checkout(otro, 'c1', 'cart-1')).toEqual([dedupe_checkout('c1', 'cart-1', 'L1')]);
		expect((await otro.find_id('products', 'p1'))?.existenciaApartada).toBe(0);
	});
});

describe('entrega, factura y dirección', () => {
	test('recoger en sucursal y envío local', async () => {
		const store = tienda();
		const cuerpos: unknown[] = [];
		const recoger = await registrar_entrega(
			store,
			{ cuenta_id: 'c1', pedido_id: 'ORD-1', modo: 'recoger_sucursal', sucursal_id: 'Centro', sucursales: ['Centro'], envio_local: true },
			async (route, body) => {
				cuerpos.push({ route, body });
			},
		);
		const envio = await registrar_entrega(store, {
			cuenta_id: 'c1',
			pedido_id: 'ORD-2',
			modo: 'envio_local',
			sucursales: ['Centro'],
			envio_local: true,
		});
		const ajena = await registrar_entrega(store, {
			cuenta_id: 'c1',
			pedido_id: 'ORD-3',
			modo: 'recoger_sucursal',
			sucursal_id: 'Norte',
			sucursales: ['Centro'],
			envio_local: true,
		});
		const apagado = await registrar_entrega(store, {
			cuenta_id: 'c1',
			pedido_id: 'ORD-4',
			modo: 'envio_local',
			sucursales: ['Centro'],
			envio_local: false,
		});
		expect(recoger.ok).toBe(true);
		expect(envio.ok).toBe(true);
		expect(ajena.ok).toBe(false);
		expect(apagado.ok).toBe(false);
		expect(cuerpos[0]).toMatchObject({ route: 'POST /orders/ORD-1/fulfillment', body: { modo: 'recoger_sucursal', sucursal_id: 'Centro' } });
		expect(store.data['entrega-tienda']).toHaveLength(2);
	});

	test('factura individual si la piden y global al público en general si no', () => {
		expect(modo_facturacion({ pide_factura: true, rfc: 'AAA010101AAA' })).toEqual({
			modo: 'individual',
			rfc: 'AAA010101AAA',
		});
		expect(modo_facturacion({})).toEqual({ modo: 'global_publico_general', rfc: RFC_PUBLICO_EN_GENERAL });
	});

	test('la dirección cifrada no sale en la vista y se borra a los 90 días del cierre', async () => {
		const store = tienda();
		const vista = await guardar_direccion(store, 'c1', 'ORD-1', 'Calle Falsa 123', KEYRING);
		expect(vista).toEqual({ direccion: 'configurado' });
		expect(JSON.stringify(direccion_visible(store.data['pedido-tienda'][0] ?? null))).not.toContain('Calle Falsa');
		expect(String(store.data['pedido-tienda'][0]?.direccion_enc)).toContain('enc:v1:');
		await cerrar_pedido_tienda(store, 'c1', 'ORD-1', AHORA);
		const antes = new Date(AHORA.getTime() + 89 * 24 * 60 * 60 * 1000);
		expect(await purgar_direcciones(store, antes)).toEqual([]);
		expect(store.data['pedido-tienda'][0]?.direccion_enc).toBeTruthy();
		const despues = new Date(AHORA.getTime() + 90 * 24 * 60 * 60 * 1000);
		expect(await purgar_direcciones(store, despues)).toHaveLength(1);
		expect(store.data['pedido-tienda'][0]?.direccion_enc).toBeNull();
	});
});
