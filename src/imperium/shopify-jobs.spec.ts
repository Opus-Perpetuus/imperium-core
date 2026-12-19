import { describe, expect, test } from 'bun:test';
import { secret_field, ConectorShopify, type ShopifyFetch } from '@opus-perpetuus/imperium-core-kit';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import { correr_inbox } from './canales-jobs.ts';
import type { ConectorJob, RegistroConectores } from './canales-jobs.ts';
import { correr_importacion_shopify } from './shopify-jobs.ts';

const SHOP = 'cuenta-prueba.myshopify.com';
const TOKEN = 'token-acceso-prueba';
const LLAVE = 'material-de-prueba';
const ENV = {
	SHOPIFY_CLIENT_ID: 'app-cliente-prueba',
	SHOPIFY_CLIENT_SECRET: 'secreto-de-prueba',
	SHOPIFY_REDIRECT_URI: 'https://tenant.example/canal-shopify/oauth/callback',
	CANAL_SHOPIFY_TOKEN_KEY: LLAVE,
};

function tienda() {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [
			{ _id: 'p1', name: 'Playera', codigo: 'PLY-1', existencia: 8, existenciaApartada: 0 },
			{ _id: 'p2', name: 'Gorra', codigo: 'GOR-1', existencia: 4, existenciaApartada: 0 },
		],
		'inventory-internal-location': [
			{ _id: 'loc-general', codigo: 'GEN', name: 'General', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
			{ _id: 'loc-centro', codigo: 'CEN', name: 'Centro', tipo: 'almacen', nivel: 0 },
		],
		'inventory-stock-quant': [
			{
				_id: 'q1',
				producto: 'p1',
				ubicacion: 'loc-centro',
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
				external_account_id: SHOP,
				almacenes_origen: ['loc-centro'],
			},
		],
		publicacion: [],
		'mapeo-sku': [{ _id: 'm1', cuenta_id: 'c1', sku_externo: 'PLY-1', producto_id: 'p1', factor: 1 }],
		'pedido-externo': [],
		'pedido-externo-linea': [],
		'reserva-canal': [],
		pedidos: [],
		'bitacora-api': [],
		'evento-entrante': [],
		'shopify-masivo': [],
	});
}

function orden() {
	return {
		id: 'gid://shopify/Order/1001',
		name: '#1001',
		displayFinancialStatus: 'PAID',
		displayFulfillmentStatus: 'UNFULFILLED',
		cancelledAt: null,
		currencyCode: 'MXN',
		currentTotalPriceSet: { shopMoney: { amount: '110.00', currencyCode: 'MXN' } },
		shippingAddress: { name: 'Ana Pérez', city: 'Guadalajara', zip: '44100', address1: 'Calle 1' },
		customer: { id: 'gid://shopify/Customer/7', displayName: 'Ana Pérez' },
		lineItems: {
			nodes: [{ id: 'gid://shopify/LineItem/1', sku: 'PLY-1', quantity: 1, originalUnitPriceSet: { shopMoney: { amount: '110.00' } } }],
		},
	};
}

function doble(): { fetch: ShopifyFetch; llamadas: Array<{ url: string; body: string }> } {
	const llamadas: Array<{ url: string; body: string }> = [];
	let operacion = 0;
	const fetch: ShopifyFetch = async (input, init) => {
		const url = String(input);
		const body = String(init?.body ?? '');
		llamadas.push({ url, body });
		const respuesta = (cuerpo: unknown, status = 200) =>
			new Response(typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo), { status });
		if (url.includes('/oauth/access_token')) {
			return respuesta({ access_token: TOKEN, refresh_token: 'refresh-prueba', expires_in: 3600, scope: 'read_orders' });
		}
		if (url.includes('cdn.example')) {
			return respuesta(
				[
					'{"id":"gid://shopify/Product/1","title":"Gorra"}',
					'{"id":"gid://shopify/ProductVariant/2","sku":"GOR-1","price":"80.00","__parentId":"gid://shopify/Product/1","inventoryItem":{"id":"gid://shopify/InventoryItem/3"}}',
					'{"id":"gid://shopify/ProductVariant/4","sku":"GOR-1","price":"80.00","__parentId":"gid://shopify/Product/1"}',
				].join('\n'),
			);
		}
		const query = body ? (JSON.parse(body) as { query?: string }).query ?? '' : '';
		if (query.includes('query Orden')) {
			return respuesta({ data: { order: orden() } });
		}
		if (query.includes('BulkOperation')) {
			operacion += 1;
			const status = operacion === 1 ? 'RUNNING' : 'COMPLETED';
			return respuesta({
				data: {
					node: {
						id: 'gid://shopify/BulkOperation/job-1',
						status,
						url: status === 'COMPLETED' ? 'https://cdn.example/lote.jsonl' : null,
					},
				},
			});
		}
		return respuesta({ data: {} });
	};
	return { fetch, llamadas };
}

async function conectar(envio: ReturnType<typeof doble>) {
	const conector = new ConectorShopify({ env: ENV, fetch: envio.fetch, ahora: () => new Date('2026-12-15T12:00:00.000Z') });
	conector.registrar_shop('c1', SHOP);
	const { authorize_url } = await conector.start_oauth('c1');
	const state = new URL(authorize_url).searchParams.get('state') ?? '';
	await conector.completar_oauth({ shop: SHOP, code: 'codigo-prueba', state });
	return conector;
}

function registro(conector: ConectorJob): RegistroConectores {
	return { para: (canal) => (canal === 'shopify' ? conector : null) };
}

describe('jobs de Shopify en el hub', () => {
	test('el inbox lee el pedido, aparta y no repite; la redacción y la baja no llaman a GraphQL', async () => {
		process.env.CANAL_SHOPIFY_TOKEN_KEY = LLAVE;
		const envio = doble();
		const conector = await conectar(envio);
		const store = tienda();
		const antes = envio.llamadas.length;
		store.data['evento-entrante'].push({
			_id: 'ev-1',
			conector: 'shopify',
			cuenta_ext: SHOP,
			topic: 'orders/create',
			resource: 'gid://shopify/Order/1001',
			estado: 'nuevo',
			intentos: 0,
			payload: '{}',
		});
		const cifrado = secret_field({ slug: 'shopify', env: { CANAL_SHOPIFY_TOKEN_KEY: LLAVE } });
		const primera = await correr_inbox(store, registro(conector), new Date('2026-12-15T12:00:00.000Z'));
		const segunda = await correr_inbox(store, registro(conector), new Date('2026-12-15T12:00:00.000Z'));
		expect(primera.aplicados).toBe(1);
		expect(segunda.aplicados).toBe(0);
		expect(store.data.pedidos[0]).toMatchObject({ origen: 'canal', facturacion: 'global' });
		expect(store.data['reserva-canal']).toHaveLength(1);
		const guardado = JSON.stringify(store.data['pedido-externo'][0]);
		expect(guardado).toContain('enc:v1:');
		expect(guardado).not.toContain('Calle 1');
		expect(cifrado.decrypt(String(store.data['pedido-externo'][0]?.direccion_enc))).toBe('Calle 1');
		const ordenes = envio.llamadas.filter((llamada) => llamada.body.includes('query Orden'));
		expect(ordenes).toHaveLength(1);
		expect(ordenes[0]?.body).not.toContain(ENV.SHOPIFY_CLIENT_SECRET);

		store.data['evento-entrante'].push({
			_id: 'ev-2',
			cuenta_ext: SHOP,
			topic: 'customers/redact',
			resource: '7',
			estado: 'nuevo',
			payload: JSON.stringify({ customer: { id: 7 } }),
		});
		const marcas = envio.llamadas.length;
		await correr_inbox(store, registro(conector), new Date('2026-12-15T12:05:00.000Z'));
		expect(envio.llamadas.length).toBe(marcas);
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBeNull();

		store.data['pedido-externo'][0]!.direccion_enc = 'enc:v1:v1:otra';
		store.data['evento-entrante'].push({
			_id: 'ev-3',
			cuenta_ext: SHOP,
			topic: 'shop/redact',
			resource: SHOP,
			estado: 'nuevo',
			payload: '{}',
		});
		await correr_inbox(store, registro(conector), new Date('2026-12-15T12:06:00.000Z'));
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBeNull();

		store.data['evento-entrante'].push({
			_id: 'ev-4',
			cuenta_ext: SHOP,
			topic: 'app/uninstalled',
			resource: SHOP,
			estado: 'nuevo',
			payload: '{}',
		});
		const antes_baja = envio.llamadas.length;
		await correr_inbox(store, registro(conector), new Date('2026-12-15T12:07:00.000Z'));
		expect(envio.llamadas.length).toBe(antes_baja);
		expect(conector.vista('c1')?.access_token_enc).toBeNull();
		expect(envio.llamadas.length).toBeGreaterThan(antes);
	});

	test('la importación espera el bulk, baja el JSONL una vez y no duplica el mapeo', async () => {
		const envio = doble();
		const conector = await conectar(envio);
		const store = tienda();
		store.data['shopify-masivo'].push({
			_id: 'op-1',
			cuenta_id: 'c1',
			job_id: 'gid://shopify/BulkOperation/job-1',
			estado: 'creada',
		});
		const primera = await correr_importacion_shopify(store, conector);
		expect(primera).toEqual({ vinculados: 0, pendientes: 1 });
		expect(store.data['shopify-masivo'][0]?.estado).toBe('corriendo');
		expect(store.data['mapeo-sku']).toHaveLength(1);

		const segunda = await correr_importacion_shopify(store, conector);
		expect(segunda.vinculados).toBe(1);
		expect(store.data['shopify-masivo'][0]?.estado).toBe('lista');
		expect(store.data['mapeo-sku']).toContainEqual(
			expect.objectContaining({ cuenta_id: 'c1', sku_externo: 'GOR-1', producto_id: 'p2', origen: 'auto_codigo' }),
		);
		const descargas = envio.llamadas.filter((llamada) => llamada.url.includes('cdn.example'));
		expect(descargas).toHaveLength(1);
		const consultas = envio.llamadas.filter((llamada) => llamada.body.includes('BulkOperation'));
		expect(consultas).toHaveLength(2);
		expect(consultas[0]?.body).toContain('gid://shopify/BulkOperation/job-1');
		expect(consultas[0]?.body).not.toContain(ENV.SHOPIFY_CLIENT_SECRET);

		const tercera = await correr_importacion_shopify(store, conector);
		expect(tercera).toEqual({ vinculados: 0, pendientes: 0 });
		expect(store.data['mapeo-sku'].filter((row) => row.sku_externo === 'GOR-1')).toHaveLength(1);
		expect(envio.llamadas.filter((llamada) => llamada.url.includes('cdn.example'))).toHaveLength(1);
	});

	test('una fila que falla queda en error y la otra avanza en el mismo tick', async () => {
		const store = tienda();
		store.data['shopify-masivo'].push(
			{ _id: 'op-falla', cuenta_id: 'c1', job_id: 'job-falla', estado: 'creada' },
			{ _id: 'op-ok', cuenta_id: 'c1', job_id: 'job-ok', estado: 'creada' },
		);
		const consultadas: string[] = [];
		const resultado = await correr_importacion_shopify(store, {
			consultar_operacion: async (_cuenta, job_id) => {
				consultadas.push(job_id);
				if (job_id === 'job-falla') throw new Error('token');
				return { status: 'COMPLETED', url: 'https://cdn.example/lote.jsonl', error: null };
			},
			descargar_jsonl: async () =>
				'{"id":"gid://shopify/ProductVariant/2","sku":"GOR-1","__parentId":"gid://shopify/Product/1"}',
		});
		expect(consultadas).toEqual(['job-falla', 'job-ok']);
		expect(store.data['shopify-masivo'].find((row) => row._id === 'op-falla')).toMatchObject({
			estado: 'error',
			error: 'token',
		});
		expect(store.data['shopify-masivo'].find((row) => row._id === 'op-ok')?.estado).toBe('lista');
		expect(resultado.vinculados).toBe(1);
		expect(resultado.pendientes).toBe(0);
	});
});
