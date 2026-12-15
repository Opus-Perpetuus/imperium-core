import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	ConectorAmazon,
	MemoryKirletDataClient,
	create_token_keyring,
	type ConfigAmazon,
	type LectorSqs,
	type MensajeSqs,
} from '@opus-perpetuus/imperium-core-kit';
import { memory_store } from './canales-memory-store.ts';
import {
	JOBS_AMAZON,
	JOBS_CANALES,
	correr_fba,
	correr_finanzas,
	correr_inbox,
	correr_job_canales,
	correr_limpieza,
	detener_canales_jobs,
	jobs_amazon_del_catalogo,
	start_canales_jobs,
	type RegistroConectores,
} from './canales-jobs.ts';

const AHORA = new Date('2026-12-15T15:00:00.000Z');
const CEN = 'loc-centro';
const PRODUCTO = '507f1f77bcf86cd799439013';
const DIA = 24 * 60 * 60 * 1000;

function lecturas(store: ReturnType<typeof memory_store>): Array<{ resource: string; opts: unknown }> {
	const vistas: Array<{ resource: string; opts: unknown }> = [];
	const metodos = store as unknown as Record<string, (resource: string, ...rest: unknown[]) => unknown>;
	for (const metodo of ['find_many', 'find_where', 'find_id', 'scan']) {
		const original = metodos[metodo]!;
		metodos[metodo] = (resource, ...rest) => {
			vistas.push({ resource: `${metodo}:${resource}`, opts: rest[0] });
			return original(resource, ...rest);
		};
	}
	return vistas;
}

const CONFIG: ConfigAmazon = {
	client_id: 'app-cliente-prueba',
	client_secret: 'secreto-de-prueba-no-real',
	application_id: 'amzn1.sellerapps.app.prueba',
	redirect_uri: 'https://tenant.example/canal-amazon/oauth/callback',
	borrador: false,
};

function aviso(tipo: string, id: string, orden = ''): MensajeSqs {
	return {
		message_id: id,
		receipt_handle: `rh-${id}`,
		body: JSON.stringify({
			NotificationType: tipo,
			NotificationMetadata: { NotificationId: id },
			Payload: {
				OrderChangeNotification: orden ? { AmazonOrderId: orden, SellerId: 'SELLER-1' } : {},
			},
		}),
	};
}

function armar(mensajes: MensajeSqs[]) {
	const data = new MemoryKirletDataClient();
	const cola = [...mensajes];
	const borrados: string[] = [];
	const lector: LectorSqs = {
		recibir: async () => cola.splice(0, cola.length),
		borrar: async (handle) => {
			borrados.push(handle);
		},
	};
	let ordenes = 0;
	const conector = new ConectorAmazon({
		config: CONFIG,
		data,
		keyring: create_token_keyring({
			keys: { v1: 'material-de-prueba-no-es-secreto' },
			current_key_id: 'v1',
		}),
		ahora: () => AHORA,
		lector,
		cuentas: [
			{
				id: 'c1',
				selling_partner_id: 'SELLER-1',
				refresh_token: 'Atzr|prueba',
				access_token: 'Atza|acceso',
				expira_en: '2026-12-15T18:00:00.000Z',
				alias: 'Tienda',
			},
		],
		fetch: async (url) => {
			if (url.includes('/auth/o2/token')) throw new Error('el job no debe pedir token');
			if (url.includes('/orders/2026-01-01/orders/ORD-9')) {
				ordenes += 1;
				return Response.json({
					order: {
						orderId: 'ORD-9',
						orderStatus: 'UNSHIPPED',
						buyer: { buyerName: 'Ana Pérez' },
						recipient: { deliveryAddress: { city: 'Guadalajara', postalCode: '44100' } },
						orderTotal: { amount: '199.00', currencyCode: 'MXN' },
						fulfillment: { fulfilledBy: 'MERCHANT' },
						orderItems: [{ orderItemId: 'L1', sellerSku: 'PLY-1', quantityOrdered: 1, unitPrice: 199 }],
					},
				});
			}
			if (url.includes('/fba/inventory/v1/summaries')) {
				return Response.json({
					payload: {
						inventorySummaries: [
							{ sellerSku: 'PLY-1', inventoryDetails: { fulfillableQuantity: 4 } },
						],
					},
				});
			}
			if (url.includes('/finances/2024-06-19/transactions')) {
				return Response.json({
					transactions: [
						{
							transactionId: 'tx-1',
							transactionType: 'Shipment',
							transactionStatus: 'DEFERRED',
							postedDate: '2026-12-14T00:00:00.000Z',
							totalAmount: { currencyAmount: -29.85, currencyCode: 'MXN' },
							relatedIdentifiers: [
								{ relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: 'ORD-9' },
								{ relatedIdentifierName: 'SETTLEMENT_ID', relatedIdentifierValue: 'set-1' },
							],
							breakdowns: [{ breakdownType: 'Commission', breakdownAmount: { currencyAmount: -29.85 } }],
						},
					],
				});
			}
			throw new Error(`url inesperada ${url}`);
		},
	});
	const registro: RegistroConectores = {
		para: (canal) => (canal === 'amazon' ? conector : null),
	};
	return { data, conector, registro, borrados, ordenes: () => ordenes };
}

function tienda_pedidos() {
	return memory_store({
		configuration: [],
		products: [{ _id: 'p1', name: 'Playera', codigo: 'PLY-1', existencia: 8, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: CEN, codigo: 'CEN', name: 'Centro', tipo: 'almacen', nivel: 0 },
		],
		'inventory-stock-quant': [
			{ _id: 'q1', producto: 'p1', ubicacion: CEN, cantidad: 8, cantidad_apartada: 0, cantidad_disponible: 8 },
		],
		'inventory-movement': [],
		'cuenta-canal': [
			{
				_id: 'c1',
				canal: 'amazon',
				alias: 'Tienda',
				external_account_id: 'SELLER-1',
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

describe('jobs de Amazon sobre el scheduler del hub', () => {
	test('el catálogo programa FBA cada 30 min y finanzas cada día', () => {
		const esperado = JOBS_AMAZON.map((job) => ({ id: job.id, every_ms: job.every_ms }));
		expect(esperado).toEqual([
			{ id: 'fba', every_ms: 30 * 60_000 },
			{ id: 'finanzas', every_ms: 24 * 60 * 60_000 },
		]);
		const leer = (relative: string) =>
			JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8')) as {
				subjects: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
			};
		expect(jobs_amazon_del_catalogo(leer('../../../catalog.json'))).toEqual(esperado);
		expect(jobs_amazon_del_catalogo(leer('../../catalog.json'))).toEqual(esperado);
		const vistos: number[] = [];
		const original = globalThis.setInterval;
		globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
			vistos.push(Number(args[1]));
			return 0 as unknown as ReturnType<typeof setInterval>;
		}) as typeof setInterval;
		try {
			start_canales_jobs(tienda_pedidos());
			expect(vistos).toEqual([...JOBS_CANALES, ...JOBS_AMAZON].map((job) => job.every_ms));
		} finally {
			detener_canales_jobs();
			globalThis.setInterval = original;
		}
	});

	test('el inbox lee SQS, pide la orden una vez y aparta en Ventas', async () => {
		const { conector, registro, borrados, ordenes } = armar([
			aviso('ORDER_CHANGE', 'n-1', 'ORD-9'),
			aviso('LISTINGS_ITEM_STATUS_CHANGE', 'n-2'),
		]);
		const store = tienda_pedidos();
		const primera = await correr_inbox(store, registro, AHORA);
		expect(primera.aplicados).toBe(2);
		expect(ordenes()).toBe(1);
		expect(borrados).toEqual(['rh-n-1', 'rh-n-2']);
		expect(conector.llamadas.some((llamada) => llamada.url.includes('/orders/'))).toBe(true);
		expect(store.data.pedidos[0]).toMatchObject({ origen: 'canal', almacen: CEN });
		expect(store.data['reserva-canal']).toHaveLength(1);
		expect(store.data['pedido-externo'][0]).toMatchObject({
			external_order_id: 'ORD-9',
			facturacion: 'global',
		});

		const segunda = await correr_inbox(store, registro, AHORA);
		expect(segunda.aplicados).toBe(0);
		expect(ordenes()).toBe(1);
		expect(store.data.pedidos).toHaveLength(1);
	});

	test('FBA corre cada pasada como valor absoluto y finanzas guardan el cursor', async () => {
		const { conector, registro } = armar([]);
		const store = memory_store({
			products: [{ _id: PRODUCTO, name: 'Playera', codigo: 'PLY-1', existencia: 0 }],
			'inventory-internal-location': [],
			'inventory-stock-quant': [],
			'inventory-movement': [],
			configuration: [],
			'cuenta-canal': [{ _id: 'c1', canal: 'amazon', alias: 'Tienda', external_account_id: 'SELLER-1' }],
		});
		const fba = await correr_fba(store, registro);
		expect(fba).toEqual({ cuentas: 1, ajustados: 1 });
		expect(store.data['inventory-internal-location'][0]).toMatchObject({ tipo: 'canal_externo' });
		expect(store.data['inventory-stock-quant'][0]?.cantidad).toBe(4);
		const otra = await correr_fba(store, registro);
		expect(otra.ajustados).toBe(0);
		expect(store.data['inventory-movement']).toHaveLength(1);

		const fin = await correr_finanzas(store, registro, AHORA);
		expect(fin.cuentas).toBe(1);
		expect(store.data['cuenta-canal'][0]?.finanzas_desde).toBe(AHORA.toISOString());
		const urls = conector.llamadas.filter((llamada) => llamada.url.includes('/finances/')).map((llamada) => llamada.url);
		expect(urls).toHaveLength(1);
		expect(urls[0]).toContain('postedAfter=2026-12-14T15%3A00%3A00.000Z');
		await correr_finanzas(store, registro, AHORA);
		const segunda = conector.llamadas.filter((llamada) => llamada.url.includes('/finances/')).at(-1)?.url ?? '';
		expect(segunda).toContain(`postedAfter=${encodeURIComponent(AHORA.toISOString())}`);
	});

	test('sin cuenta de Amazon activa FBA y finanzas no leen cuentas, productos ni movimientos', async () => {
		const { conector, registro } = armar([]);
		const store = tienda_pedidos();
		store.data['cuenta-canal'][0]!.is_active = false;
		store.data['cuenta-canal'].push({ _id: 'shop', canal: 'shopify', alias: 'Otra', is_active: true });
		const vistas = lecturas(store);
		await correr_job_canales(store, 'fba', { conectores: registro, now: AHORA });
		await correr_job_canales(store, 'finanzas', { conectores: registro, now: AHORA });
		expect(vistas.map((vista) => vista.resource)).toEqual(['find_many:cuenta-canal', 'find_many:cuenta-canal']);
		expect(conector.llamadas).toHaveLength(0);
		expect(store.data['inventory-movement']).toHaveLength(0);
	});

	test('FBA busca solo los productos de los SKU que reporta Amazon', async () => {
		const { registro } = armar([]);
		const store = memory_store({
			products: [
				{ _id: PRODUCTO, name: 'Playera', codigo: 'PLY-1', existencia: 0 },
				{ _id: '507f1f77bcf86cd799439014', name: 'Gorra', codigo: 'GOR-1', existencia: 3 },
			],
			'inventory-internal-location': [],
			'inventory-stock-quant': [],
			'inventory-movement': [],
			configuration: [],
			'cuenta-canal': [{ _id: 'c1', canal: 'amazon', alias: 'Tienda', external_account_id: 'SELLER-1' }],
		});
		const vistas = lecturas(store);
		await correr_job_canales(store, 'fba', { conectores: registro, now: AHORA });
		const productos = vistas.filter((vista) => vista.resource === 'find_many:products');
		expect(productos).toHaveLength(1);
		expect(productos[0]?.opts).toMatchObject({ where: { codigo: { in: ['PLY-1'] } }, take: 1 });
	});

	test('la limpieza usa 30 días en Amazon y 90 en el otro canal', async () => {
		const { registro } = armar([]);
		const store = tienda_pedidos();
		const hace = (dias: number) => new Date(AHORA.getTime() - dias * DIA).toISOString();
		store.data['cuenta-canal'].push({ _id: 'shop', canal: 'shopify', alias: 'Otra' });
		store.data['pedido-externo'].push(
			{
				_id: 'az-30',
				cuenta_id: 'c1',
				estado: 'entregado',
				entregado_en: hace(30),
				direccion_enc: 'enc:v1:v1:amazon',
			},
			{
				_id: 'az-29',
				cuenta_id: 'c1',
				estado: 'entregado',
				entregado_en: hace(29),
				direccion_enc: 'enc:v1:v1:reciente',
			},
			{
				_id: 'shop-40',
				cuenta_id: 'shop',
				estado: 'entregado',
				cerrado_en: hace(40),
				direccion_enc: 'enc:v1:v1:shop',
			},
		);
		const resultado = await correr_limpieza(store, AHORA, registro);
		expect(resultado.personales).toBe(1);
		expect(store.data['pedido-externo'].find((row) => row._id === 'az-30')?.direccion_enc).toBeNull();
		expect(store.data['pedido-externo'].find((row) => row._id === 'az-29')?.direccion_enc).toBe('enc:v1:v1:reciente');
		expect(store.data['pedido-externo'].find((row) => row._id === 'shop-40')?.direccion_enc).toBe('enc:v1:v1:shop');
	});
});
