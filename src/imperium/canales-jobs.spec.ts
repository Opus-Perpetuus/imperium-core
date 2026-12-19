import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import {
	CURSOR_REF,
	JOBS_CANALES,
	correr_conciliacion,
	correr_inbox,
	correr_job_canales,
	correr_limpieza,
	correr_outbox,
	correr_tokens,
	detener_canales_jobs,
	jobs_del_catalogo,
	pasar_stock_delta,
	start_canales_jobs,
	type ConectorJob,
	type RegistroConectores,
} from './canales-jobs.ts';

const CEN = 'loc-centro';
const AHORA = new Date('2026-12-15T15:00:00.000Z');

function catalogo(relative: string) {
	return JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8')) as {
		subjects: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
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
				alias: 'Tienda',
				external_account_id: 'shop-1',
				almacenes_origen: [CEN],
			},
		],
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
		'evento-entrante': [],
	});
}

function registro(conector: ConectorJob): RegistroConectores {
	return { para: () => conector };
}

function lecturas(store: ReturnType<typeof tienda>): string[] {
	const vistas: string[] = [];
	const metodos = store as unknown as Record<string, (resource: string, ...rest: unknown[]) => unknown>;
	for (const metodo of ['find_many', 'find_where', 'find_id', 'scan']) {
		const original = metodos[metodo]!;
		metodos[metodo] = (resource, ...rest) => {
			vistas.push(`${metodo}:${resource}`);
			return original(resource, ...rest);
		};
	}
	return vistas;
}

const NO_CONECTA: RegistroConectores = { para: () => null };

describe('jobs de canales', () => {
	test('el catálogo declara los intervalos de la pasada y el scheduler los usa', () => {
		const esperado = JOBS_CANALES.map((job) => ({ id: job.id, every_ms: job.every_ms }));
		expect(jobs_del_catalogo(catalogo('../../../catalog.json'))).toEqual(esperado);
		expect(jobs_del_catalogo(catalogo('../../catalog.json'))).toEqual(esperado);
		const vistos: number[] = [];
		const original = globalThis.setInterval;
		globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
			vistos.push(Number(args[1]));
			return 0 as unknown as ReturnType<typeof setInterval>;
		}) as typeof setInterval;
		try {
			start_canales_jobs(tienda(), { jobs: esperado, conectores: { para: () => null } });
			expect(vistos).toEqual(esperado.map((job) => job.every_ms));
		} finally {
			detener_canales_jobs();
			globalThis.setInterval = original;
		}
	});

	test('el inbox deja un pedido y una reserva aunque el evento llegue otra vez', async () => {
		const store = tienda();
		store.data['evento-entrante'].push({
			_id: 'ev-1',
			conector: 'shopify',
			cuenta_ext: 'shop-1',
			topic: 'orders',
			resource: 'ORD-9',
			dedupe_key: 'shopify|orders|ORD-9|shop-1|abc',
			estado: 'nuevo',
			intentos: 0,
			payload: '{}',
		});
		const conector: ConectorJob = {
			health: async () => ({ token_ok: true, expira_en: null, webhooks_ok: true, rate: 10 }),
			fetch_order: async () => ({
				external_order_id: 'ORD-9',
				estado: 'pagado',
				estado_canal: 'paid',
				comprador_min: { nombre: 'Ana Pérez', ciudad: 'Guadalajara', cp: '44100' },
				moneda: 'MXN',
				total: 199,
				lineas: [{ external_line_id: 'L1', sku: 'PLY-1', cantidad: 1, precio: 199 }],
			}),
			push_stock: async () => ({ ok: true }),
		};
		const primera = await correr_inbox(store, registro(conector), AHORA);
		const segunda = await correr_inbox(store, registro(conector), AHORA);
		expect(primera.aplicados).toBe(1);
		expect(segunda.aplicados).toBe(0);
		expect(store.data['pedido-externo']).toHaveLength(1);
		expect(store.data['reserva-canal']).toHaveLength(1);
		expect(store.data.pedidos).toHaveLength(1);
		expect(store.data['evento-entrante'][0]?.estado).toBe('aplicado');
		expect(store.data['pedido-externo'][0]?.comprador_min).toEqual({
			nombre: 'Ana Pérez',
			ciudad: 'Guadalajara',
			cp: '44100',
		});
	});

	test('el inbox del hub deja el evento de la tienda propia para su job', async () => {
		const store = tienda();
		store.data['evento-entrante'].push({
			_id: 'ev-tienda',
			conector: 'tienda-propia',
			cuenta_ext: 'c1',
			topic: 'checkout.reservar',
			resource: 'cart-1',
			estado: 'nuevo',
			intentos: 0,
			payload: '{}',
		});
		const conector: ConectorJob = {
			health: async () => ({ token_ok: true, expira_en: null, webhooks_ok: true, rate: 10 }),
			fetch_order: async () => {
				throw new Error('el hub no pide el pedido de la tienda');
			},
			push_stock: async () => ({ ok: true }),
		};
		await correr_inbox(store, registro(conector), AHORA);
		expect(store.data['evento-entrante'][0]?.estado).toBe('nuevo');
		expect(store.data['pedido-externo']).toHaveLength(0);
	});

	test('el outbox manda por prioridad y se detiene al agotar el presupuesto', async () => {
		const store = tienda();
		store.data['cuenta-canal'].push({
			_id: 'c2',
			canal: 'shopify',
			alias: 'Otra',
			external_account_id: 'shop-2',
			almacenes_origen: [CEN],
		});
		store.data['trabajo-salida'].push(
			{
				_id: 't-alta',
				tipo: 'push_stock',
				cuenta_id: 'c1',
				prioridad: 'alta',
				estado: 'pendiente',
				intentos: 0,
				payload: { items: [{ publicacion: 'pub-1', cantidad: 4 }] },
				idempotency_key: 'stock:c1:p1',
				created_at: '2026-12-15T15:00:00.000Z',
			},
			{
				_id: 't-normal',
				tipo: 'push_stock',
				cuenta_id: 'c1',
				prioridad: 'normal',
				estado: 'pendiente',
				intentos: 0,
				payload: { items: [{ publicacion: 'pub-1', cantidad: 3 }] },
				created_at: '2026-12-15T15:00:01.000Z',
			},
			{
				_id: 't-otra',
				tipo: 'push_stock',
				cuenta_id: 'c2',
				prioridad: 'normal',
				estado: 'pendiente',
				intentos: 0,
				payload: { items: [{ publicacion: 'pub-2', cantidad: 1 }] },
				created_at: '2026-12-15T15:00:02.000Z',
			},
		);
		const enviados: string[] = [];
		const conector: ConectorJob = {
			health: async (cuenta_id) => ({
				token_ok: true,
				expira_en: null,
				webhooks_ok: true,
				rate: cuenta_id === 'c2' ? 0 : 1,
			}),
			fetch_order: async () => {
				throw new Error('no');
			},
			push_stock: async (input) => {
				enviados.push(input.cuenta);
				return { ok: true };
			},
		};
		const resultado = await correr_outbox(store, registro(conector), AHORA);
		expect(resultado.enviados).toBe(1);
		expect(enviados).toEqual(['c1']);
		expect(store.data['trabajo-salida'].find((row) => row._id === 't-alta')?.estado).toBe('enviado');
		expect(store.data['trabajo-salida'].find((row) => row._id === 't-normal')?.estado).toBe('pendiente');
		expect(store.data['trabajo-salida'].find((row) => row._id === 't-otra')?.estado).toBe('pendiente');
	});

	test('el octavo fallo del outbox deja el trabajo en error y avisa', async () => {
		const store = tienda();
		store.data['trabajo-salida'].push({
			_id: 't-err',
			tipo: 'push_stock',
			cuenta_id: 'c1',
			prioridad: 'normal',
			estado: 'pendiente',
			intentos: 7,
			payload: { items: [{ publicacion: 'pub-1', cantidad: 1 }] },
			created_at: '2026-12-15T15:00:00.000Z',
		});
		const conector: ConectorJob = {
			health: async () => ({ token_ok: true, expira_en: null, webhooks_ok: true, rate: 5 }),
			fetch_order: async () => {
				throw new Error('no');
			},
			push_stock: async () => {
				throw new Error('canal caído');
			},
		};
		const resultado = await correr_outbox(store, registro(conector), AHORA);
		expect(resultado.avisos).toBe(1);
		expect(store.data['trabajo-salida'][0]?.estado).toBe('error');
		expect(store.data['bitacora-api'][0]).toMatchObject({ endpoint: 'outbox:t-err', status: 'alerta' });
	});

	test('stock-delta guarda el cursor y no vuelve a encolar el mismo movimiento', async () => {
		const store = tienda();
		await pasar_stock_delta(store, AHORA);
		store.data['inventory-movement'].push({
			_id: 'm01',
			producto: 'p1',
			fecha_movimiento: '2026-12-15T12:00:01.000Z',
			tipo_movimiento: 'salida',
			cantidad: 1,
		});
		const primera = await pasar_stock_delta(store, AHORA);
		expect(primera.trabajos).toBe(1);
		expect(store.data.configuration.find((row) => row._ref === CURSOR_REF)?.value).toBe(primera.cursor);
		const segunda = await pasar_stock_delta(store, AHORA);
		expect(segunda.trabajos).toBe(0);
		expect(store.data['trabajo-salida']).toHaveLength(1);
		await correr_job_canales(store, 'stock-delta', { now: AHORA });
		expect(store.data['trabajo-salida']).toHaveLength(1);
	});

	test('sin cuenta activa ninguna pasada lee productos, movimientos ni configuración', async () => {
		const store = tienda();
		store.data['cuenta-canal'][0]!.is_active = false;
		store.data['inventory-movement'].push({
			_id: 'm01',
			producto: 'p1',
			fecha_movimiento: '2026-12-15T12:00:01.000Z',
			tipo_movimiento: 'salida',
			cantidad: 1,
		});
		store.data['evento-entrante'].push({ _id: 'ev-1', cuenta_ext: 'shop-1', topic: 'orders', estado: 'nuevo' });
		const vistas = lecturas(store);
		for (const job of JOBS_CANALES) {
			await correr_job_canales(store, job.id, { conectores: NO_CONECTA, now: AHORA });
		}
		expect(vistas.length).toBe(JOBS_CANALES.length);
		expect(vistas.every((vista) => vista === 'find_many:cuenta-canal')).toBe(true);
		expect(store.data.configuration.some((row) => row._ref === CURSOR_REF)).toBe(false);
		expect(store.data['evento-entrante'][0]?.estado).toBe('nuevo');

		const sin_app = tienda();
		delete sin_app.data['cuenta-canal'];
		const nada = lecturas(sin_app);
		for (const job of JOBS_CANALES) {
			await correr_job_canales(sin_app, job.id, { conectores: NO_CONECTA, now: AHORA });
		}
		expect(nada).toEqual([]);
	});

	test('el inbox sin eventos nuevos no carga el catálogo de productos', async () => {
		const store = tienda();
		store.data['evento-entrante'].push({ _id: 'ev-1', cuenta_ext: 'shop-1', topic: 'orders', estado: 'aplicado' });
		const vistas = lecturas(store);
		await correr_job_canales(store, 'inbox', { conectores: NO_CONECTA, now: AHORA });
		expect(vistas).toEqual(['find_many:cuenta-canal', 'find_many:cuenta-canal', 'find_many:evento-entrante']);
	});

test('sin cuenta Shopify activa el inbox no procesa eventos Shopify ni carga el catálogo', async () => {
		const store = tienda();
		store.data['cuenta-canal'][0]!.is_active = false;
		store.data['cuenta-canal'].push({ _id: 'c2', canal: 'mercadolibre', alias: 'ML', external_account_id: 'ml-1' });
		store.data['evento-entrante'].push(
			{ _id: 'ev-1', cuenta_ext: 'shop-1', topic: 'orders/create', resource: 'ORD-9', estado: 'nuevo', intentos: 0 },
			{ _id: 'ev-2', cuenta_ext: 'shop-1', topic: 'orders', resource: 'ORD-9', estado: 'nuevo', intentos: 0 },
			{ _id: 'ev-ml', conector: 'mercadolibre', cuenta_ext: 'ml-1', topic: 'questions', resource: 'Q-1', estado: 'nuevo', intentos: 0 },
		);
		const pedidos: string[] = [];
		const conector: ConectorJob = {
			health: async () => ({ token_ok: true, expira_en: null, webhooks_ok: true, rate: 10 }),
			fetch_order: async (input) => {
				pedidos.push(input.external_order_id);
				return {
					external_order_id: input.external_order_id,
					estado: 'pagado',
					lineas: [{ external_line_id: 'L1', producto_id: 'p1', cantidad: 1, precio: 199 }],
				};
			},
			push_stock: async () => ({ ok: true }),
		};
		const vistas = lecturas(store);
		await correr_job_canales(store, 'inbox', { conectores: registro(conector), now: AHORA });
		expect(vistas).toEqual([
			'find_many:cuenta-canal',
			'find_many:cuenta-canal',
			'find_many:evento-entrante',
			'find_many:cuenta-canal',
		]);
		expect(pedidos).toEqual([]);
		expect(store.data['evento-entrante'].map((row) => row.estado)).toEqual(['aplicado', 'aplicado', 'aplicado']);

		store.data['cuenta-canal'][0]!.is_active = true;
		store.data['evento-entrante'].push(
			{ _id: 'ev-3', cuenta_ext: 'shop-1', topic: 'orders/create', resource: 'ORD-9', estado: 'nuevo', intentos: 0 },
			{ _id: 'ev-4', cuenta_ext: 'shop-1', topic: 'orders', resource: 'ORD-9', estado: 'nuevo', intentos: 0 },
		);
		await correr_job_canales(store, 'inbox', { conectores: registro(conector), now: AHORA });
		expect(pedidos).toEqual(['ORD-9', 'ORD-9']);
		expect(store.data['evento-entrante'].find((row) => row._id === 'ev-ml')?.estado).toBe('aplicado');
		expect(store.data['pedido-externo']).toHaveLength(1);
	});

test('sin conector los eventos Shopify no quedan en nuevo y el de Mercado Libre queda aplicado', async () => {
		const store = tienda();
		store.data['cuenta-canal'].push({ _id: 'c2', canal: 'mercadolibre', alias: 'ML', external_account_id: 'ml-1' });
		store.data['evento-entrante'].push(
			{ _id: 'ev-1', conector: 'shopify', cuenta_ext: 'shop-1', topic: 'orders/create', resource: 'ORD-9', estado: 'nuevo' },
			{ _id: 'ev-2', conector: 'shopify', cuenta_ext: 'shop-1', topic: 'orders', resource: 'ORD-8', estado: 'nuevo' },
			{ _id: 'ev-ml', conector: 'mercadolibre', cuenta_ext: 'ml-1', topic: 'questions', resource: 'Q-1', estado: 'nuevo' },
		);
		await correr_job_canales(store, 'inbox', { conectores: NO_CONECTA, now: AHORA });
		const estado = (id: string) => store.data['evento-entrante'].find((row) => row._id === id)?.estado;
		expect(estado('ev-1')).toBe('aplicado');
		expect(estado('ev-2')).toBe('aplicado');
		expect(estado('ev-ml')).toBe('aplicado');
	});

test('sin cuenta Shopify activa la importación no lee shopify-masivo, productos ni mapeos', async () => {
		const store = tienda();
		store.data['cuenta-canal'][0]!.is_active = false;
		store.data['cuenta-canal'].push({ _id: 'c2', canal: 'mercadolibre', alias: 'ML', external_account_id: 'ml-1' });
		store.data['shopify-masivo'] = [{ _id: 'op-1', cuenta_id: 'c1', job_id: 'job-1', estado: 'creada' }];
		store.data['mapeo-sku'] = [];
		const consultas: string[] = [];
		const shopify = {
			health: async () => ({ token_ok: true, expira_en: null, webhooks_ok: true, rate: 10 }),
			fetch_order: async () => {
				throw new Error('no');
			},
			push_stock: async () => ({ ok: true }),
			consultar_operacion: async (_cuenta: string, job_id: string) => {
				consultas.push(job_id);
				return { status: 'RUNNING', url: null, error: null };
			},
			descargar_jsonl: async () => '',
		};
		const vistas = lecturas(store);
		await correr_job_canales(store, 'importacion', { conectores: registro(shopify), now: AHORA });
		expect(vistas).toEqual(['find_many:cuenta-canal', 'find_many:cuenta-canal']);
		expect(consultas).toEqual([]);
		expect(store.data['shopify-masivo'][0]?.estado).toBe('creada');

		store.data['cuenta-canal'][0]!.is_active = true;
		await correr_job_canales(store, 'importacion', { conectores: registro(shopify), now: AHORA });
		expect(consultas).toEqual(['job-1']);
		expect(store.data['shopify-masivo'][0]?.estado).toBe('corriendo');
	});

	test('sin cuenta activa de Mercado Libre ni Full ni el volcado del inbox leen el núcleo', async () => {
		const store = tienda();
		store.data['cuenta-canal'].push({ _id: 'c-ml', canal: 'mercadolibre', is_active: false });
		let volcados = 0;
		let barridos = 0;
		const ml: ConectorJob = {
			health: async () => ({ token_ok: true, expira_en: null, webhooks_ok: true, rate: 1 }),
			fetch_order: async () => {
				throw new Error('no');
			},
			push_stock: async () => ({ ok: true }),
			volcar_inbox: async () => {
				volcados += 1;
				return 0;
			},
			sincronizar_full: async () => {
				barridos += 1;
				return [];
			},
			leer_stock_full: async () => {
				throw new Error('no');
			},
		};
		const conectores: RegistroConectores = {
			para: (canal) => (canal === 'mercadolibre' ? ml : null),
			canales: () => ['mercadolibre'],
		};
		const vistas = lecturas(store);
		for (const id of ['full-barrido', 'full-snapshot']) {
			await correr_job_canales(store, id, { conectores, now: AHORA });
		}
		await correr_job_canales(store, 'inbox', { conectores, now: AHORA });
		expect(volcados).toBe(0);
		expect(barridos).toBe(0);
		expect(vistas.every((vista) => vista === 'find_many:cuenta-canal' || vista === 'find_many:evento-entrante')).toBe(
			true,
		);

		store.data['cuenta-canal'][1]!.is_active = true;
		await correr_job_canales(store, 'inbox', { conectores, now: AHORA });
		expect(volcados).toBe(1);
	});

	test('sin cursor guardado stock-delta arranca en el último movimiento sin recorrer el historial', async () => {
		const store = tienda();
		store.data['inventory-movement'].push(
			{ _id: 'm01', producto: 'p1', fecha_movimiento: '2026-12-15T12:00:01.000Z', cantidad: 1 },
			{ _id: 'm03', producto: 'p1', fecha_movimiento: '2026-12-15T12:00:05.000Z', cantidad: 1 },
			{ _id: 'm02', producto: 'p1', fecha_movimiento: '2026-12-15T12:00:03.000Z', cantidad: 1 },
		);
		const vistas = lecturas(store);
		const primera = await pasar_stock_delta(store, AHORA);
		expect(primera).toEqual({ cursor: '2026-12-15T12:00:05.000Z|m03', trabajos: 0 });
		expect(store.data.configuration.find((row) => row._ref === CURSOR_REF)?.value).toBe(primera.cursor);
		expect(vistas).not.toContain('scan:inventory-movement');
		expect(store.data['trabajo-salida']).toHaveLength(0);
	});

	test('renueva el token que vence en menos de 30 min y solo una vez por cuenta', async () => {
		const store = tienda();
		let renovaciones = 0;
		let soltar: () => void = () => {};
		const espera = new Promise<void>((resolve) => {
			soltar = resolve;
		});
		const pronto = new Date(AHORA.getTime() + 10 * 60_000).toISOString();
		const lejos = new Date(AHORA.getTime() + 2 * 60 * 60_000).toISOString();
		const conector: ConectorJob = {
			health: async () => ({ token_ok: true, expira_en: pronto, webhooks_ok: true, rate: 10 }),
			fetch_order: async () => {
				throw new Error('no');
			},
			push_stock: async () => ({ ok: true }),
			renovar_token: async () => {
				renovaciones += 1;
				await espera;
				return { expira_en: lejos };
			},
		};
		const reg = registro(conector);
		const primera = correr_tokens(store, reg, AHORA);
		const segunda = correr_tokens(store, reg, AHORA);
		soltar();
		const [a, b] = await Promise.all([primera, segunda]);
		expect(a.renovados + b.renovados).toBe(1);
		expect(renovaciones).toBe(1);
		const cuenta = store.data['cuenta-canal'][0];
		expect(cuenta?.token_expira_en).toBe(lejos);
		expect(cuenta?.token_lock_hasta).toBeNull();
		expect(cuenta).not.toHaveProperty('access_token');
		expect(cuenta).not.toHaveProperty('refresh_token');

		const quieta = tienda();
		let llamadas = 0;
		await correr_tokens(
			quieta,
			registro({
				...conector,
				health: async () => ({ token_ok: true, expira_en: lejos, webhooks_ok: true, rate: 10 }),
				renovar_token: async () => {
					llamadas += 1;
					return { expira_en: lejos };
				},
			}),
			AHORA,
		);
		expect(llamadas).toBe(0);

		const bloqueada = tienda();
		bloqueada.data['cuenta-canal'][0]!.token_lock_hasta = new Date(AHORA.getTime() + 60_000).toISOString();
		await correr_tokens(bloqueada, reg, AHORA);
		expect(renovaciones).toBe(1);
	});

	test('la conciliación corrige el desfase y a las 3 avisa la publicación en error', async () => {
		const store = tienda();
		store.data.publicacion.push({
			_id: 'pub-2',
			cuenta_id: 'c1',
			producto_id: 'p1',
			external_id: 'gid-2',
			logistica: 'mfn',
			estado: 'error',
			stock_publicado: 7,
			stock_version: 'v1',
		});
		const tarde = await correr_conciliacion(store, AHORA);
		expect(tarde.corregidas).toBe(1);
		expect(tarde.profundas).toBe(0);
		expect(store.data['bitacora-api'].some((row) => row.endpoint === 'publicacion-error:pub-2')).toBe(false);
		const a_las_tres = new Date(2026, 11, 15, 3, 0, 0, 0);
		const noche = await correr_conciliacion(store, a_las_tres);
		expect(noche.profundas).toBe(1);
		expect(store.data['bitacora-api'].some((row) => row.endpoint === 'publicacion-error:pub-2')).toBe(true);
		expect(store.data['trabajo-salida'].length).toBeGreaterThan(0);
	});

	test('la limpieza quita dirección y bitácora vencidas y conserva el nombre', async () => {
		const store = tienda();
		store.data['pedido-externo'].push(
			{
				_id: 'pe-viejo',
				estado: 'entregado',
				cerrado_en: '2026-08-01T00:00:00.000Z',
				comprador_min: { nombre: 'Ana Pérez', ciudad: 'Guadalajara', cp: '44100' },
				direccion_enc: 'enc:v1:v1:direccion-cifrada-de-prueba',
				raw_enc: 'enc:v1:v1:cuerpo-cifrado-de-prueba',
			},
			{
				_id: 'pe-nuevo',
				estado: 'entregado',
				cerrado_en: '2026-12-01T00:00:00.000Z',
				comprador_min: { nombre: 'Ana Pérez', ciudad: 'Guadalajara', cp: '44100' },
				direccion_enc: 'enc:v1:v1:direccion-reciente',
			},
		);
		store.data['bitacora-api'].push(
			{ _id: 'b-vieja', ts: '2026-10-01T00:00:00.000Z', status: 'alerta', is_active: true },
			{ _id: 'b-nueva', ts: '2026-12-15T15:00:00.000Z', status: 'ok', is_active: true },
		);
		const resultado = await correr_limpieza(store, AHORA);
		expect(resultado.personales).toBe(1);
		expect(resultado.bitacora).toBe(1);
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBeNull();
		expect(store.data['pedido-externo'][0]?.raw_enc).toBeNull();
		expect(store.data['pedido-externo'][0]?.comprador_min).toEqual({
			nombre: 'Ana Pérez',
			ciudad: 'Guadalajara',
			cp: '44100',
		});
		expect(store.data['pedido-externo'][1]?.direccion_enc).toBe('enc:v1:v1:direccion-reciente');
		expect(store.data['bitacora-api'].find((row) => row._id === 'b-vieja')?.is_active).toBe(false);
		expect(store.data['bitacora-api'].find((row) => row._id === 'b-nueva')?.is_active).toBe(true);
	});

	test('el scheduler dispara el barrido de Full y el snapshot desde las 09:00 UTC', async () => {
		const store = tienda();
		store.data['cuenta-canal'][0] = {
			...store.data['cuenta-canal'][0],
			canal: 'mercadolibre',
			alias: 'Raúl',
			full_activo: true,
		};
		store.data.publicacion.push({
			_id: 'pub-full',
			cuenta_id: 'c1',
			producto_id: 'p1',
			inventory_id: 'INV',
			logistica: 'full',
		});
		let barridos = 0;
		let snapshots = 0;
		const conector: ConectorJob = {
			health: async () => ({ token_ok: true, expira_en: null, webhooks_ok: true, rate: 1 }),
			fetch_order: async () => {
				throw new Error('no');
			},
			push_stock: async () => ({ ok: true }),
			sincronizar_full: async () => {
				barridos += 1;
				return [
					{
						operation_id: 'OP9',
						tipo: 'transfer_reservation',
						inventory_id: 'INV',
						cantidad: 1,
						fecha: '2026-12-15T15:00:00.000Z',
						inbound_id: '',
						shipment_id: '',
					},
				];
			},
			leer_stock_full: async () => {
				snapshots += 1;
				return {
					inventory_id: 'INV',
					total: 0,
					available_quantity: 0,
					not_available_quantity: 0,
					not_available_detail: [],
				};
			},
		};
		await correr_job_canales(store, 'full-barrido', { conectores: registro(conector), now: AHORA });
		await correr_job_canales(store, 'full-snapshot', {
			conectores: registro(conector),
			now: new Date('2026-12-15T08:00:00.000Z'),
		});
		expect(barridos).toBe(1);
		expect(snapshots).toBe(0);
		expect(store.data['inventory-movement'].some((row) => row.dedupe_key === 'ml-full:OP9')).toBe(true);
		await correr_job_canales(store, 'full-snapshot', {
			conectores: registro(conector),
			now: new Date('2026-12-15T09:00:00.000Z'),
		});
		expect(snapshots).toBe(1);
	});
});
