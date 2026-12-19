import { describe, expect, spyOn, test } from 'bun:test';
import { ConectorMercadoLibre, create_token_keyring } from '@opus-perpetuus/imperium-core-kit';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import {
	conectores_registrados,
	correr_inbox,
	correr_job_canales,
	correr_tokens,
	type RegistroConectores,
} from './canales-jobs.ts';
import { conector_job_mercadolibre, registrar_mercadolibre_desde_entorno } from './mercadolibre-hub.ts';

const CEN = 'loc-centro';
const AHORA_0 = Date.parse('2026-12-15T12:00:00.000Z');

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '40' },
	});
}

function armar() {
	const llamadas: string[] = [];
	let refresh = 0;
	let ahora = AHORA_0;
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
		const method = (init?.method ?? 'GET').toUpperCase();
		let body = '';
		if (typeof init?.body === 'string') body = init.body;
		else if (init?.body instanceof URLSearchParams) body = init.body.toString();
		llamadas.push(`${method} ${url.pathname}`);
		if (url.pathname === '/oauth/token') {
			const params = new URLSearchParams(body);
			if (params.get('grant_type') === 'refresh_token') {
				refresh += 1;
				return json({
					access_token: `access-r${refresh}`,
					refresh_token: `refresh-r${refresh}`,
					expires_in: 21600,
					user_id: 555,
				});
			}
			return json({
				access_token: 'access-555',
				refresh_token: 'refresh-555',
				expires_in: 21600,
				user_id: 555,
			});
		}
		if (url.pathname === '/users/me') return json({ id: 555, tags: ['warehouse_management'] });
		if (url.pathname === '/orders/ORD-1') {
			return json({
				id: 'ORD-1',
				status: 'paid',
				pack_id: 900,
				currency_id: 'MXN',
				total_amount: 199,
				buyer: { first_name: 'Ana', last_name: 'Pérez' },
				shipping: { id: 55 },
				order_items: [{ item: { id: 'MLM1', seller_sku: 'PLY-1' }, quantity: 1, unit_price: 199 }],
			});
		}
		if (url.pathname === '/shipments/55') {
			return json({
				id: 55,
				order_id: 'ORD-1',
				status: 'ready_to_ship',
				substatus: 'ready_to_print',
				logistic_type: 'drop_off',
				receiver_address: { street_name: 'Calle Secreta', street_number: '10', zip_code: '44100', city: { name: 'Guadalajara' } },
			});
		}
		if (url.pathname === '/items/MLM9') {
			return json({
				id: 'MLM9',
				available_quantity: 4,
				inventory_id: 'INV-FULL-9',
				seller_custom_field: 'PLY-1',
				status: 'active',
			});
		}
		return json({ id: 'ok' });
	};
	const ml = new ConectorMercadoLibre({
		client_id: 'app-cliente-prueba',
		client_secret: 'secreto-de-prueba',
		redirect_uri: 'https://tenant.example/canal-mercadolibre/oauth/callback',
		application_id: 'app-cliente-prueba',
		state_key: 'llave-state-prueba',
		keyring: create_token_keyring({ current_key_id: 'v1', keys: { v1: 'llave-de-prueba-mercadolibre' } }),
		fetch,
		now: () => ahora,
		esperar: async () => {},
	});
	const job = conector_job_mercadolibre(ml);
	const registro: RegistroConectores = {
		para: (canal) => (canal === 'mercadolibre' ? job : null),
		canales: () => ['mercadolibre'],
	};
	return {
		ml,
		registro,
		llamadas,
		refrescos: () => refresh,
		avanzar: (ms: number) => {
			ahora += ms;
		},
		ahora: () => new Date(ahora),
	};
}

function tienda() {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [{ _id: 'p1', name: 'Playera', codigo: 'PLY-1', existencia: 8, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: 'loc-general', codigo: 'GEN', name: 'General', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
			{ _id: CEN, codigo: 'CEN', name: 'Centro', tipo: 'almacen', nivel: 0 },
		],
		'inventory-stock-quant': [
			{ _id: 'q1', producto: 'p1', ubicacion: CEN, cantidad: 8, cantidad_apartada: 0, cantidad_disponible: 8 },
		],
		'inventory-movement': [],
		'cuenta-canal': [
			{
				_id: 'cuenta-prueba',
				canal: 'mercadolibre',
				alias: 'Tienda Norte',
				external_account_id: '555',
				almacenes_origen: [CEN],
			},
		],
		publicacion: [],
		'regla-reparto': [],
		'trabajo-salida': [],
		'pedido-externo': [],
		'pedido-externo-linea': [],
		'reserva-canal': [],
		pedidos: [],
		'bitacora-api': [],
		'evento-entrante': [],
	});
}

async function conectar(app: ReturnType<typeof armar>) {
	const oauth = await app.ml.start_oauth('cuenta-prueba');
	const state = new URL(oauth.authorize_url).searchParams.get('state') ?? '';
	await app.ml.completar_oauth({ code: 'code-a', state });
}

function aviso(extra: Record<string, unknown>) {
	return JSON.stringify({
		_id: 'evt-1',
		user_id: 555,
		application_id: 'app-cliente-prueba',
		attempts: 1,
		...extra,
	});
}

describe('jobs de Mercado Libre en el hub', () => {
	test('el inbox vuelca el aviso, pide la orden una vez y no duplica el pedido', async () => {
		const app = armar();
		await conectar(app);
		const store = tienda();
		await app.ml.recibir_webhook(aviso({ resource: '/orders/ORD-1', topic: 'orders_v2' }));
		const primera = await correr_inbox(store, app.registro, app.ahora());
		const ordenes = app.llamadas.filter((fila) => fila === 'GET /orders/ORD-1');
		expect(primera.aplicados).toBe(1);
		expect(ordenes).toHaveLength(1);
		expect(store.data.pedidos).toHaveLength(1);
		expect(store.data['pedido-externo'][0]).toMatchObject({ pack_id: '900', external_order_id: 'ORD-1' });
		expect(String(store.data['pedido-externo'][0]?.direccion_enc)).toContain('enc:v1:');
		expect(JSON.stringify(store.data['pedido-externo'])).not.toContain('Calle Secreta');
		const segunda = await correr_inbox(store, app.registro, app.ahora());
		expect(segunda.aplicados).toBe(0);
		expect(store.data.pedidos).toHaveLength(1);
		expect(app.llamadas.filter((fila) => fila === 'GET /orders/ORD-1')).toHaveLength(1);
	});

	test('el inbox busca solo los productos de las líneas del pedido', async () => {
		const app = armar();
		await conectar(app);
		const store = tienda();
		const consultas: unknown[] = [];
		const find_many = store.find_many.bind(store);
		store.find_many = ((resource: string, opts: Record<string, unknown>) => {
			if (resource === 'products') consultas.push(opts);
			return find_many(resource, opts);
		}) as typeof store.find_many;
		await app.ml.recibir_webhook(aviso({ resource: '/orders/ORD-1', topic: 'orders_v2' }));
		await correr_inbox(store, app.registro, app.ahora());
		expect(store.data.pedidos).toHaveLength(1);
		expect(consultas).toContainEqual(expect.objectContaining({ where: { codigo: { in: ['PLY-1'] } }, take: 1 }));
		expect(consultas).toContainEqual(expect.objectContaining({ ids: ['PLY-1'], take: 1 }));
	});

	test('sin cuenta activa de Mercado Libre el inbox no vuelca sus avisos', async () => {
		const app = armar();
		await conectar(app);
		const store = tienda();
		store.data['cuenta-canal']![0]!.is_active = false;
		store.data['cuenta-canal']!.push({ _id: 'cuenta-otra', canal: 'otro', external_account_id: 'x-1' });
		await app.ml.recibir_webhook(aviso({ resource: '/orders/ORD-1', topic: 'orders_v2' }));
		await correr_job_canales(store, 'inbox', { conectores: app.registro, now: app.ahora() });
		expect(store.data['evento-entrante']).toHaveLength(0);
		expect(await app.ml.eventos_pendientes()).toHaveLength(1);

		store.data['cuenta-canal']![0]!.is_active = true;
		await correr_job_canales(store, 'inbox', { conectores: app.registro, now: app.ahora() });
		expect(store.data['evento-entrante']).toHaveLength(1);
		expect(store.data.pedidos).toHaveLength(1);
	});

	test('un envío y una publicación leen el recurso y el upsert no duplica', async () => {
		const app = armar();
		await conectar(app);
		const store = tienda();
		await app.ml.recibir_webhook(aviso({ _id: 'shp-1', resource: '/shipments/55', topic: 'shipments' }));
		await app.ml.recibir_webhook(aviso({ _id: 'it-1', resource: '/items/MLM9', topic: 'items' }));
		await app.ml.recibir_webhook(aviso({ _id: 'it-2', resource: '/items/MLM9', topic: 'items' }));
		const resultado = await correr_inbox(store, app.registro, app.ahora());
		expect(resultado.aplicados).toBe(3);
		expect(store.data.pedidos).toHaveLength(1);
		expect(store.data.publicacion).toHaveLength(1);
		expect(store.data.publicacion[0]).toMatchObject({
			external_id: 'MLM9',
			stock_publicado: 4,
			inventory_id: 'INV-FULL-9',
			cuenta_id: 'cuenta-prueba',
		});
		expect(app.llamadas.filter((fila) => fila === 'GET /items/MLM9')).toHaveLength(2);
	});

	test('el job de tokens renueva una sola vez y no guarda el token en el hub', async () => {
		const app = armar();
		await conectar(app);
		const store = tienda();
		app.avanzar(5 * 60 * 60_000 + 31 * 60_000);
		const resultado = await correr_tokens(store, app.registro, app.ahora());
		expect(resultado.renovados).toBe(1);
		expect(app.refrescos()).toBe(1);
		const cuenta = store.data['cuenta-canal'][0];
		expect(String(cuenta?.token_expira_en).length).toBeGreaterThan(10);
		expect(cuenta?.token_lock_hasta).toBeNull();
		expect(JSON.stringify(cuenta)).not.toContain('access-r1');
		expect(JSON.stringify(cuenta)).not.toContain('refresh-r1');
		const otra = await correr_tokens(store, app.registro, app.ahora());
		expect(otra.renovados).toBe(0);
		expect(app.refrescos()).toBe(1);
	});
});

const ENV_COMPLETO = {
	ML_CLIENT_ID: 'app-cliente-prueba',
	ML_CLIENT_SECRET: 'secreto-de-prueba',
	ML_REDIRECT_URI: 'https://tenant.example/canal-mercadolibre/oauth/callback',
	ML_OAUTH_STATE_KEY: 'llave-state-prueba',
	CANAL_MERCADOLIBRE_TOKEN_KEY: 'llave-de-prueba-mercadolibre',
};

describe('registrar_mercadolibre_desde_entorno', () => {
	test('con el entorno incompleto no registra ni deja error en el log', () => {
		const log = spyOn(console, 'log');
		try {
			const job = registrar_mercadolibre_desde_entorno({ ML_CLIENT_ID: 'app' }, async () => null);
			expect(job).toBeNull();
			expect(conectores_registrados().para('mercadolibre')).toBeNull();
			expect(log).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
		}
	});

	test('con el entorno completo registra el conector sobre las tablas del subject', async () => {
		const llamadas: Array<{ technical_id: string; body: Record<string, unknown> }> = [];
		const job = registrar_mercadolibre_desde_entorno(ENV_COMPLETO, async (technical_id, body) => {
			llamadas.push({ technical_id, body });
			return [];
		});
		expect(job).not.toBeNull();
		expect(conectores_registrados().para('mercadolibre')).toBe(job);
		expect(await job!.volcar_inbox!(tienda())).toBe(0);
		expect(llamadas).toContainEqual({
			technical_id: 'subject-canal-mercadolibre',
			body: expect.objectContaining({ op: 'findMany', table: 'evento_entrante' }),
		});
	});
});
