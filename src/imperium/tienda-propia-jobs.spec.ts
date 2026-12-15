import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import { apartar_checkout, dedupe_checkout } from './tienda-propia.ts';
import {
	JOBS_TIENDA_PROPIA,
	correr_inbox_tienda,
	correr_job_tienda,
	detener_tienda_propia_jobs,
	jobs_tienda_del_catalogo,
	start_tienda_propia_jobs,
} from './tienda-propia-jobs.ts';

const CEN = 'loc-centro';
const AHORA = new Date('2026-12-15T12:00:00.000Z');

function catalogo(relative: string) {
	return JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8')) as {
		subjects: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
	};
}

function tienda() {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [{ _id: 'p1', name: 'Playera marina', codigo: 'PLY-1', existencia: 8, existenciaApartada: 0 }],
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
				canal: 'tienda-propia',
				alias: 'Tienda',
				external_account_id: 'cuenta-1',
				almacenes_origen: [CEN],
			},
		],
		'pedido-externo': [],
		'pedido-externo-linea': [],
		'reserva-canal': [],
		'reserva-checkout': [],
		'pedido-tienda': [],
		pedidos: [],
		'evento-entrante': [],
	});
}

type Lectura = { resource: string; where?: Record<string, unknown>; ids?: string[] };

function leidos(store: ReturnType<typeof tienda>): Lectura[] {
	const lecturas: Lectura[] = [];
	const find_many = store.find_many.bind(store);
	store.find_many = ((resource: string, opts?: Parameters<typeof find_many>[1]) => {
		lecturas.push({ resource, where: opts?.where, ids: opts?.ids });
		return find_many(resource, opts);
	}) as typeof store.find_many;
	return lecturas;
}

const EVENTO_NUEVO = {
	_id: 'ev-1',
	conector: 'tienda-propia',
	cuenta_ext: 'cuenta-1',
	topic: 'checkout.reservar',
	resource: 'cart-1',
	estado: 'nuevo',
	intentos: 0,
	payload: JSON.stringify({ carrito_id: 'cart-1', lineas: [{ linea_id: 'L1', sku: 'PLY-1', cantidad: 1, precio: 110 }] }),
};

describe('jobs de tienda propia', () => {
	test('sin cuenta activa de tienda la pasada no lee productos, cuentas ni eventos', async () => {
		const inactiva = tienda();
		inactiva.data['cuenta-canal'][0]!.is_active = false;
		inactiva.data['cuenta-canal'].push({ _id: 'c2', canal: 'shopify', external_account_id: 'shop-1' });
		inactiva.data['evento-entrante'].push({ ...EVENTO_NUEVO });
		const lecturas = leidos(inactiva);
		for (const job of JOBS_TIENDA_PROPIA) await correr_job_tienda(inactiva, job.id, { now: AHORA });
		expect(lecturas.every((lectura) => lectura.resource === 'cuenta-canal')).toBe(true);
		expect(inactiva.data['evento-entrante'][0]?.estado).toBe('nuevo');

		const sin_tabla = tienda();
		delete sin_tabla.data['cuenta-canal'];
		const vistos = leidos(sin_tabla);
		await correr_job_tienda(sin_tabla, 'inbox', { now: AHORA });
		expect(vistos).toEqual([]);
	});

	test('el inbox sin eventos nuevos de tienda no carga el catálogo y con eventos busca solo sus SKU', async () => {
		const store = tienda();
		store.data.products.push({ _id: 'p2', name: 'Gorra', codigo: 'GOR-1', existencia: 3 });
		store.data['evento-entrante'].push(
			{ ...EVENTO_NUEVO, _id: 'ev-ajeno', conector: 'shopify', cuenta_ext: 'shop-1' },
			{ ...EVENTO_NUEVO, _id: 'ev-hecho', estado: 'aplicado' },
		);
		const lecturas = leidos(store);
		await correr_job_tienda(store, 'inbox', { now: AHORA });
		expect(lecturas.map((lectura) => lectura.resource)).toEqual(['cuenta-canal', 'evento-entrante']);

		lecturas.length = 0;
		store.data['evento-entrante'].push({ ...EVENTO_NUEVO });
		const corrida = await correr_inbox_tienda(store, AHORA);
		expect(corrida.aplicados).toBe(1);
		const de_productos = lecturas.filter((lectura) => lectura.resource === 'products');
		expect(de_productos.length).toBeGreaterThan(0);
		for (const lectura of de_productos) {
			expect(lectura.ids ?? (lectura.where?.codigo as { in: string[] }).in).toEqual(['PLY-1']);
		}
	});

	test('el catálogo declara el inbox, el vencimiento y la purga', () => {
		const esperado = JOBS_TIENDA_PROPIA.map((job) => ({ id: job.id, every_ms: job.every_ms }));
		expect(jobs_tienda_del_catalogo(catalogo('../../../catalog.json'))).toEqual(esperado);
		expect(jobs_tienda_del_catalogo(catalogo('../../catalog.json'))).toEqual(esperado);
		expect(esperado).toEqual([
			{ id: 'inbox', every_ms: 5_000 },
			{ id: 'vencer-reservas', every_ms: 60_000 },
			{ id: 'purgar-direcciones', every_ms: 86_400_000 },
		]);
		const vistos: number[] = [];
		const original = globalThis.setInterval;
		globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
			vistos.push(Number(args[1]));
			return 0 as unknown as ReturnType<typeof setInterval>;
		}) as typeof setInterval;
		try {
			start_tienda_propia_jobs(tienda(), { jobs: esperado });
			expect(vistos).toEqual(esperado.map((job) => job.every_ms));
		} finally {
			detener_tienda_propia_jobs();
			globalThis.setInterval = original;
		}
	});

	test('el inbox aparta y confirma fuera del request, y un duplicado no reserva otra vez', async () => {
		const store = tienda();
		const cuerpo = {
			carrito_id: 'cart-1',
			external_order_id: 'ORD-1',
			estado: 'pagado',
			total: 110,
			lineas: [{ linea_id: 'L1', sku: 'PLY-1', cantidad: 1, precio: 110 }],
		};
		store.data['evento-entrante'].push(
			{
				_id: 'ev-apartar',
				conector: 'tienda-propia',
				cuenta_ext: 'cuenta-1',
				topic: 'checkout.reservar',
				resource: 'cart-1',
				estado: 'nuevo',
				intentos: 0,
				payload: JSON.stringify(cuerpo),
			},
			{
				_id: 'ev-ajeno',
				conector: 'shopify',
				cuenta_ext: 'shop-1',
				topic: 'orders',
				resource: 'ORD-9',
				estado: 'nuevo',
				intentos: 0,
				payload: '{}',
			},
		);
		const apartado = await correr_inbox_tienda(store, AHORA);
		expect(apartado.aplicados).toBe(1);
		expect(store.data['reserva-checkout']).toHaveLength(1);
		expect(store.data['reserva-checkout'][0]?.dedupe_key).toBe(dedupe_checkout('c1', 'cart-1', 'L1'));
		expect(store.data['evento-entrante'][0]?.estado).toBe('aplicado');
		expect(store.data['evento-entrante'][1]?.estado).toBe('nuevo');
		expect(store.data.pedidos).toHaveLength(0);

		store.data['evento-entrante'].push({
			_id: 'ev-confirmar',
			conector: 'tienda-propia',
			cuenta_ext: 'cuenta-1',
			topic: 'checkout.confirmar',
			resource: 'ORD-1',
			estado: 'nuevo',
			intentos: 0,
			payload: JSON.stringify(cuerpo),
		});
		const confirmado = await correr_inbox_tienda(store, AHORA);
		expect(confirmado.aplicados).toBe(1);
		expect(store.data.pedidos).toHaveLength(1);
		expect(store.data.pedidos[0]?.origen).toBe('canal');
		expect(store.data['inventory-movement']).toHaveLength(1);
		const otra = await correr_inbox_tienda(store, AHORA);
		expect(otra.aplicados).toBe(0);
		expect(store.data['inventory-movement']).toHaveLength(1);
	});

	test('vencer libera el apartado y la purga borra la dirección cerrada', async () => {
		const store = tienda();
		await apartar_checkout(
			store,
			{
				cuenta_id: 'c1',
				carrito_id: 'cart-1',
				lineas: [{ linea_id: 'L1', producto_id: 'p1', cantidad: 1, precio: 110 }],
			},
			AHORA,
		);
		expect(store.data['reserva-checkout'][0]?.estado).toBe('apartada');
		await correr_job_tienda(store, 'vencer-reservas', { now: new Date(AHORA.getTime() + 31 * 60_000) });
		expect(store.data['reserva-checkout'][0]?.estado).toBe('liberada');

		store.data['pedido-tienda'].push({
			_id: 'pt-1',
			cuenta_id: 'c1',
			pedido_ext: 'ORD-1',
			direccion_enc: 'enc:v1:v1:cifrado',
			cerrado_en: '2026-09-01T12:00:00.000Z',
			is_active: true,
		});
		await correr_job_tienda(store, 'purgar-direcciones', { now: AHORA });
		expect(store.data['pedido-tienda'][0]?.direccion_enc).toBeNull();
	});
});
