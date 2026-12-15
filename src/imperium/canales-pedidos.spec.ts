import { describe, expect, test } from 'bun:test';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import { dedupe_reserva, ingerir_pedido_externo } from './canales-pedidos.ts';
import { conciliar_publicaciones, purgar_bitacora } from './canales-conciliacion.ts';
import type { ImperiumDoc } from './envelope.ts';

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
		'cuenta-canal': [{ _id: 'c1', canal: 'shopify', alias: 'Tienda', almacenes_origen: [CEN] }],
		publicacion: [
			{
				_id: 'pub-1',
				cuenta_id: 'c1',
				producto_id: 'p1',
				external_id: 'gid-1',
				logistica: 'mfn',
				stock_publicado: 10,
				stock_version: 'v1',
			},
		],
		'regla-reparto': [],
		'trabajo-salida': [],
		'pedido-externo': [],
		'pedido-externo-linea': [],
		'reserva-canal': [],
		pedidos: [],
		'bitacora-api': [],
	});
}

const entrada = {
	cuenta_id: 'c1',
	external_order_id: 'ORD-9',
	estado: 'pagado',
	estado_canal: 'paid',
	comprador_min: { nombre: 'Ana Pérez', ciudad: 'Guadalajara', cp: '44100' },
	moneda: 'MXN',
	total: 199,
	direccion_enc: 'enc:v1:v1:direccion-cifrada-de-prueba',
	lineas: [{ external_line_id: 'L1', producto_id: 'p1', cantidad: 1, precio: 199, publicacion_id: 'pub-1' }],
};

describe('ingesta de pedidos externos', () => {
	test('tres llegadas crean un pedido y una reserva; cancelar libera', async () => {
		const store = tienda();
		const primera = await ingerir_pedido_externo(store, entrada);
		const segunda = await ingerir_pedido_externo(store, entrada);
		const tercera = await ingerir_pedido_externo(store, entrada);
		expect(primera.creado).toBe(true);
		expect(segunda.creado).toBe(false);
		expect(tercera.creado).toBe(false);
		expect(segunda.pedido_id).toBe(primera.pedido_id);
		expect(tercera.pedido_imperium_id).toBe(primera.pedido_imperium_id);
		expect(store.data['pedido-externo']).toHaveLength(1);
		expect(store.data.pedidos).toHaveLength(1);
		expect(store.data.pedidos[0]).toMatchObject({ origen: 'canal', cuenta_canal: 'c1' });
		expect(store.data['reserva-canal']).toHaveLength(1);
		expect(store.data['reserva-canal'][0]?.dedupe_key).toBe(dedupe_reserva('c1', 'ORD-9', 'L1'));
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBe('enc:v1:v1:direccion-cifrada-de-prueba');
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(1);
		const alta = store.data['trabajo-salida'].filter((row) => row.prioridad === 'alta');
		expect(alta.length).toBeGreaterThan(0);

		const cancelada = await ingerir_pedido_externo(store, { ...entrada, estado: 'cancelado' });
		expect(cancelada.liberado).toBe(true);
		expect(store.data['pedido-externo']).toHaveLength(1);
		expect(store.data['reserva-canal'][0]?.estado).toBe('liberada');
		expect((await store.find_id('products', 'p1'))?.existenciaApartada).toBe(0);
		expect(store.data.pedidos[0]?.estado).toBe('cancelado');
	});
});

describe('conciliación', () => {
	test('un desfase se corrige con un push y deja alerta', async () => {
		const store = tienda();
		const resultado = await conciliar_publicaciones(
			store,
			[{ publicacion_id: 'pub-1', stock_canal: 10 }],
			new Date('2026-12-15T15:00:00.000Z'),
		);
		expect(resultado.publicable['pub-1']).toBe(7);
		expect(resultado.corregidas).toBe(1);
		expect(resultado.alertas).toBe(1);
		expect(store.data['trabajo-salida']).toHaveLength(1);
		const payload = store.data['trabajo-salida'][0]?.payload as {
			items: Array<{ cantidad: number }>;
		};
		expect(payload.items[0]?.cantidad).toBe(7);
		expect(store.data['bitacora-api'][0]).toMatchObject({
			status: 'alerta',
			endpoint: 'conciliacion:pub-1',
		});
		const viejas: ImperiumDoc[] = [
			{ _id: 'b1', ts: '2026-10-01T00:00:00.000Z' },
			{ _id: 'b2', ts: '2026-12-15T15:00:00.000Z' },
		];
		expect(purgar_bitacora(viejas, new Date('2026-12-15T15:00:00.000Z'))).toEqual(['b1']);
	});
});
