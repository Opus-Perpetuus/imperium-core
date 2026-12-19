/**
 * Pasadas del hub (§3.6). Los intervalos salen de `jobs` en el catálogo.
 * La de las 3 h es la conciliación horaria cuando el reloj marca las 3.
 * El token no se guarda: solo cuándo expira.
 */
import { readFileSync } from 'node:fs';
import type { OperacionFull, SnapshotFull } from '@opus-perpetuus/imperium-core-kit';
import type { ImperiumDoc } from './envelope.ts';
import { print_console_log } from './debug-request-log.ts';
import { is_missing_relation, type ImperiumStore } from './store.ts';
import { claim_trabajos, reportar_trabajo } from './canales-outbox.ts';
import { correr_stock_delta } from './canales-stock.ts';
import { cursor_de_movimiento } from './inventory-touched.ts';
import { ingerir_pedido_externo, type LineaExterna } from './canales-pedidos.ts';
import { conciliar_publicaciones, purgar_bitacora } from './canales-conciliacion.ts';
import { asegurar_almacen_fba, sincronizar_existencia_fba } from './amazon-fba-sync.ts';
import { purgar_datos_comprador, registrar_pedido_amazon } from './amazon-pedidos.ts';
import {
	aplicar_evento_shopify,
	correr_importacion_shopify,
	es_consultor_importacion,
	evento_shopify_accionable,
} from './shopify-jobs.ts';
import { JOBS_FULL, correr_barrido_full, correr_snapshot_full, puente_full } from './mercadolibre-full-jobs.ts';

export const JOBS_CANALES = [
	{ id: 'inbox', every_ms: 5_000 },
	{ id: 'outbox', every_ms: 5_000 },
	{ id: 'stock-delta', every_ms: 15_000 },
	{ id: 'tokens', every_ms: 10 * 60_000 },
	{ id: 'conciliacion', every_ms: 60 * 60_000 },
	{ id: 'limpieza', every_ms: 24 * 60 * 60_000 },
	{ id: 'importacion', every_ms: 15_000 },
	...JOBS_FULL,
] as const;

export const JOBS_AMAZON = [
	{ id: 'fba', every_ms: 30 * 60_000 },
	{ id: 'finanzas', every_ms: 24 * 60 * 60_000 },
] as const;

export const TOKEN_HOLGURA_MS = 30 * 60_000;
export const RETENCION_PERSONAL_DIAS = 90;
export const HORA_CONCILIACION = 3;
export const CURSOR_REF = 'canales.stock_delta_cursor';

const EVENTO = 'evento-entrante';
const CUENTA = 'cuenta-canal';
const TRABAJO = 'trabajo-salida';
const BITACORA = 'bitacora-api';
const PEDIDO = 'pedido-externo';
const PUBLICACION = 'publicacion';
const CONFIG = 'configuration';
const PRODUCTO = 'products';
const MOVIMIENTO = 'inventory-movement';
const WORKER = 'canales-scheduler';
const TOPICS_PEDIDO = new Set(['orders', 'orders_v2', 'ORDER_CHANGE']);
const PRESUPUESTO_SI_NO_DECLARA = 20;
const CANDADO_MS = 60_000;

const candados_token = new Set<string>();
const timers: ReturnType<typeof setInterval>[] = [];
const ocupado = new Set<string>();
let started = false;

export type SaludCuenta = {
	token_ok: boolean;
	expira_en: string | null;
	webhooks_ok: boolean;
	rate: number | null;
};

export type LineaConector = {
	external_line_id: string;
	producto_id?: string;
	sku?: string;
	cantidad: number;
	precio: number;
};

export type PedidoConector = {
	external_order_id: string;
	estado?: string;
	estado_canal?: string;
	comprador_min?: { nombre?: string; ciudad?: string; cp?: string };
	moneda?: string;
	total?: number;
	logistica?: string;
	comisiones?: number;
	facturacion?: 'individual' | 'global';
	pack_id?: string;
	direccion_enc?: string;
	lineas: LineaConector[];
};

export type AvisoCanal = {
	dedupe_key: string;
	cuenta_ext: string;
	topic: string;
	resource: string;
};

export type AplicacionEvento =
	| { tipo: 'pedido'; external_order_id: string }
	| {
			tipo: 'publicacion';
			external_id: string;
			sku?: string;
			stock?: number;
			estado?: string;
			inventory_id?: string;
	  }
	| { tipo: 'listo' };

export type ConectorJob = {
	health(cuenta_id: string): Promise<SaludCuenta>;
	fetch_order(input: { cuenta: string; external_order_id: string }): Promise<PedidoConector>;
	push_stock(input: {
		cuenta: string;
		items: Array<{ publicacion: string; cantidad: number }>;
		idempotency_key?: string;
	}): Promise<{ ok: boolean }>;
	push_price?(input: {
		cuenta: string;
		items: Array<{ publicacion: string; precio: number }>;
		idempotency_key?: string;
	}): Promise<{ ok: boolean }>;
	renovar_token?(cuenta_id: string): Promise<{ expira_en: string }>;
	aplicar_evento?(input: { cuenta: string; topic: string; resource: string }): Promise<AplicacionEvento>;
	volcar_inbox?(store: ImperiumStore): Promise<number>;
	sincronizar_full?(cuenta_id: string): Promise<OperacionFull[]>;
	leer_stock_full?(cuenta_id: string, inventory_id: string): Promise<SnapshotFull>;
	responder?(input: {
		cuenta: string;
		texto: string;
		question_id?: string;
		pack_id?: string;
		buyer_id?: string;
	}): Promise<{ ok: boolean }>;
	ship?(input: { cuenta: string; pedido: string; etiqueta?: string }): Promise<{ ok: boolean }>;
	tomar_avisos?(): Promise<AvisoCanal[]>;
	cerrar_aviso?(dedupe_key: string): Promise<void>;
	inventario_fba?(cuenta_id: string): Promise<Array<{ sku: string; fulfillable: number }>>;
	liquidaciones?(cuenta_id: string, posted_after: string): Promise<unknown>;
	retencion_direccion_dias?(cuenta_id: string): Promise<number>;
};

export type RegistroConectores = {
	para(canal: string): ConectorJob | null;
	canales?: () => string[];
};

const registro = new Map<string, ConectorJob>();

export function registrar_conector_canal(canal: string, conector: ConectorJob): void {
	registro.set(canal, conector);
}

export function conectores_registrados(): RegistroConectores {
	return {
		para: (canal) => registro.get(canal) ?? null,
		canales: () => [...registro.keys()],
	};
}

export function jobs_del_catalogo(catalog: {
	subjects?: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
}): Array<{ id: string; every_ms: number }> {
	const sujeto = catalog.subjects?.find((item) => item.slug === 'canales');
	return (sujeto?.jobs ?? [])
		.map((job) => ({ id: String(job.id ?? ''), every_ms: Number(job.every_ms) }))
		.filter((job) => job.id.length > 0 && Number.isFinite(job.every_ms) && job.every_ms > 0);
}

export function jobs_amazon_del_catalogo(catalog: {
	subjects?: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
}): Array<{ id: string; every_ms: number }> {
	const sujeto = catalog.subjects?.find((item) => item.slug === 'canal-amazon');
	return (sujeto?.jobs ?? [])
		.map((job) => ({ id: String(job.id ?? ''), every_ms: Number(job.every_ms) }))
		.filter((job) => job.id.length > 0 && Number.isFinite(job.every_ms) && job.every_ms > 0);
}

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function numero(value: unknown, fallback = 0): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

async function filas(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const { rows } = await store.find_many(resource, { take: 5000, include_inactive: true });
	return rows;
}

async function aviso(store: ImperiumStore, cuenta_id: string, endpoint: string, ahora: Date): Promise<void> {
	if (!store.has(BITACORA)) return;
	await store.insert(BITACORA, {
		cuenta_id,
		endpoint,
		status: 'alerta',
		ms: 0,
		ts: ahora.toISOString(),
		is_active: true,
	});
}

async function hay_cuenta_activa(store: ImperiumStore, canal?: string): Promise<boolean> {
	if (!store.has(CUENTA)) return false;
	const { rows } = await store.find_many(CUENTA, {
		...(canal ? { where: { canal } } : {}),
		take: 1,
		skip_total: true,
	});
	return rows.length > 0;
}

async function productos_de_lineas(store: ImperiumStore, lineas: LineaConector[]): Promise<ImperiumDoc[]> {
	const skus = [...new Set(lineas.filter((l) => !text(l.producto_id)).map((l) => text(l.sku)).filter(Boolean))];
	if (!skus.length || !store.has(PRODUCTO)) return [];
	const opts = { take: skus.length, include_inactive: true, skip_total: true };
	const [por_codigo, por_id] = await Promise.all([
		store.find_many(PRODUCTO, { ...opts, where: { codigo: { in: skus } } }),
		store.find_many(PRODUCTO, { ...opts, ids: skus }),
	]);
	return [...por_codigo.rows, ...por_id.rows];
}

function producto_de(productos: ImperiumDoc[], linea: LineaConector): string {
	const directo = text(linea.producto_id);
	if (directo) return directo;
	const sku = text(linea.sku);
	const hallado = productos.find((row) => text(row.codigo) === sku || text(row._id) === sku);
	return text(hallado?._id);
}

async function volcar_inboxes(store: ImperiumStore, conectores: RegistroConectores): Promise<void> {
	for (const canal of conectores.canales?.() ?? []) {
		const volcar = conectores.para(canal)?.volcar_inbox;
		if (volcar && (await hay_cuenta_activa(store, canal))) await volcar(store);
	}
}

async function ingerir_desde_conector(
	store: ImperiumStore,
	conector: ConectorJob,
	cuenta_id: string,
	external_order_id: string,
	ahora: Date,
): Promise<void> {
	const pedido = await conector.fetch_order({ cuenta: cuenta_id, external_order_id });
	const productos = await productos_de_lineas(store, pedido.lineas);
	const lineas: LineaExterna[] = [];
	for (const linea of pedido.lineas) {
		const producto_id = producto_de(productos, linea);
		if (!producto_id) throw new Error('La línea no tiene producto en el catálogo.');
		lineas.push({
			external_line_id: text(linea.external_line_id),
			producto_id,
			cantidad: numero(linea.cantidad),
			precio: numero(linea.precio),
			publicacion_id: text(linea.sku) || undefined,
		});
	}
	await ingerir_pedido_externo(
		store,
		{
			cuenta_id,
			external_order_id: text(pedido.external_order_id) || external_order_id,
			pack_id: pedido.pack_id,
			estado: pedido.estado,
			estado_canal: pedido.estado_canal,
			comprador_min: pedido.comprador_min,
			moneda: pedido.moneda,
			total: pedido.total,
			logistica: pedido.logistica,
			direccion_enc: pedido.direccion_enc,
			lineas,
		},
		() => ahora,
	);
}

async function upsert_publicacion_canal(
	store: ImperiumStore,
	cuenta_id: string,
	aplicado: Extract<AplicacionEvento, { tipo: 'publicacion' }>,
): Promise<void> {
	if (!store.has(PUBLICACION)) return;
	const previa = await store.find_where(PUBLICACION, { cuenta_id, external_id: aplicado.external_id });
	const patch = {
		cuenta_id,
		external_id: aplicado.external_id,
		stock_publicado: aplicado.stock ?? numero(previa?.stock_publicado),
		estado: aplicado.estado || text(previa?.estado) || 'activo',
		inventory_id: aplicado.inventory_id || text(previa?.inventory_id) || null,
		producto_id: text(previa?.producto_id) || null,
	};
	if (previa) await store.update(PUBLICACION, text(previa._id), patch);
	else await store.insert(PUBLICACION, { ...patch, is_active: true });
}

async function traer_avisos(store: ImperiumStore, conectores: RegistroConectores): Promise<void> {
	const cuentas = await filas(store, CUENTA);
	const vistos = new Set<ConectorJob>();
	for (const cuenta of cuentas) {
		const conector = conectores.para(text(cuenta.canal));
		if (!conector?.tomar_avisos || vistos.has(conector)) continue;
		vistos.add(conector);
		let avisos: AvisoCanal[] = [];
		try {
			avisos = await conector.tomar_avisos();
		} catch (err) {
			print_console_log('error', `canales inbox: ${err instanceof Error ? err.message : String(err)}`);
			continue;
		}
		const ya = new Set((await filas(store, EVENTO)).map((row) => text(row.dedupe_key)));
		for (const aviso of avisos) {
			if (!aviso.dedupe_key || ya.has(aviso.dedupe_key)) continue;
			await store.insert(EVENTO, {
				conector: text(cuenta.canal),
				cuenta_ext: aviso.cuenta_ext,
				topic: aviso.topic,
				resource: aviso.resource,
				dedupe_key: aviso.dedupe_key,
				estado: 'nuevo',
				intentos: 0,
				is_active: true,
			});
			ya.add(aviso.dedupe_key);
		}
	}
}

async function cerrar(conector: ConectorJob, dedupe_key: string): Promise<void> {
	if (!dedupe_key || !conector.cerrar_aviso) return;
	await conector.cerrar_aviso(dedupe_key);
}

export async function correr_inbox(
	store: ImperiumStore,
	conectores: RegistroConectores,
	ahora: Date = new Date(),
): Promise<{ aplicados: number }> {
	await volcar_inboxes(store, conectores);
	await traer_avisos(store, conectores);
	if (!store.has(EVENTO)) return { aplicados: 0 };
	const { rows: nuevos } = await store.find_many(EVENTO, {
		where: { estado: 'nuevo' },
		take: 5000,
		include_inactive: true,
		skip_total: true,
	});
	if (!nuevos.length) return { aplicados: 0 };
	const cuentas = await filas(store, CUENTA);
	const shopify_activa = cuentas.some((item) => text(item.canal) === 'shopify' && item.is_active !== false);
	let aplicados = 0;
	for (const row of nuevos) {
		const id = text(row._id);
		if (!id) continue;
		if (text(row.conector) === 'tienda-propia') continue;
		const topic = text(row.topic);
		const cuenta = cuentas.find((item) => text(item.external_account_id) === text(row.cuenta_ext));
		const conector = cuenta ? conectores.para(text(cuenta.canal)) : null;
		const conector_aviso = conectores.para(text(row.conector)) ?? conector;
		if ((text(cuenta?.canal) === 'shopify' || text(row.conector) === 'shopify') && (!shopify_activa || !conector)) {
			await store.update(EVENTO, id, { estado: 'aplicado' });
			if (conector_aviso) await cerrar(conector_aviso, text(row.dedupe_key));
			aplicados += 1;
			continue;
		}
		if (cuenta && evento_shopify_accionable(text(cuenta.canal), topic) && conector) {
			await store.update(EVENTO, id, { estado: 'procesando', intentos: numero(row.intentos) + 1 });
			try {
				await aplicar_evento_shopify(
					store,
					{
						cuenta_id: text(cuenta._id),
						shop: text(cuenta.external_account_id),
						topic,
						resource: text(row.resource),
						payload: text(row.payload),
					},
					conector,
				);
				await store.update(EVENTO, id, { estado: 'aplicado' });
				aplicados += 1;
			} catch (err) {
				await store.update(EVENTO, id, { estado: 'error' });
				await aviso(store, text(cuenta._id), `inbox:${id}`, ahora);
				print_console_log('error', `canales inbox: ${err instanceof Error ? err.message : String(err)}`);
			}
			continue;
		}
		const es_orden = TOPICS_PEDIDO.has(topic);
		if (!es_orden && !(cuenta && conector?.aplicar_evento)) {
			await store.update(EVENTO, id, { estado: 'aplicado' });
			if (conector_aviso) await cerrar(conector_aviso, text(row.dedupe_key));
			aplicados += 1;
			continue;
		}
		if (!cuenta || !conector) continue;
		const external_order_id = es_orden ? (text(row.resource).split('/').filter(Boolean).at(-1) ?? '') : '';
		if (es_orden && !external_order_id) {
			await store.update(EVENTO, id, { estado: 'aplicado' });
			await cerrar(conector, text(row.dedupe_key));
			aplicados += 1;
			continue;
		}
		await store.update(EVENTO, id, { estado: 'procesando', intentos: numero(row.intentos) + 1 });
		try {
			if (es_orden && text(cuenta.canal) === 'amazon') {
				const pedido = await conector.fetch_order({
					cuenta: text(cuenta._id),
					external_order_id,
				});
				const productos = await productos_de_lineas(store, pedido.lineas);
				const lineas: LineaExterna[] = [];
				for (const linea of pedido.lineas) {
					const producto_id = producto_de(productos, linea);
					if (!producto_id) throw new Error('La línea no tiene producto en el catálogo.');
					lineas.push({
						external_line_id: text(linea.external_line_id),
						producto_id,
						cantidad: numero(linea.cantidad),
						precio: numero(linea.precio),
						publicacion_id: text(linea.sku) || undefined,
					});
				}
				const origen = cuenta.almacenes_origen;
				const almacen_mfn = Array.isArray(origen) ? text(origen[0]) : text(origen);
				const fba = await asegurar_almacen_fba(store, text(cuenta._id), text(cuenta.alias));
				await registrar_pedido_amazon(
					store,
					{
						cuenta_id: text(cuenta._id),
						external_order_id: text(pedido.external_order_id),
						estado: text(pedido.estado) || 'pagado',
						estado_canal: pedido.estado_canal,
						comprador_min: pedido.comprador_min,
						moneda: pedido.moneda,
						total: pedido.total,
						comisiones: pedido.comisiones,
						logistica: pedido.logistica,
						facturacion: pedido.facturacion === 'individual' ? 'individual' : 'global',
						lineas,
						almacen_mfn,
						almacen_fba: text(fba._id),
					},
					() => ahora,
				);
			} else if (es_orden) {
				await ingerir_desde_conector(store, conector, text(cuenta._id), external_order_id, ahora);
			} else {
				const aplicado = await conector.aplicar_evento!({
					cuenta: text(cuenta._id),
					topic,
					resource: text(row.resource),
				});
				if (aplicado.tipo === 'pedido') {
					await ingerir_desde_conector(store, conector, text(cuenta._id), aplicado.external_order_id, ahora);
				} else if (aplicado.tipo === 'publicacion') {
					await upsert_publicacion_canal(store, text(cuenta._id), aplicado);
				}
			}
			await store.update(EVENTO, id, { estado: 'aplicado' });
			await cerrar(conector, text(row.dedupe_key));
			aplicados += 1;
		} catch (err) {
			await store.update(EVENTO, id, { estado: 'error' });
			await cerrar(conector, text(row.dedupe_key));
			await aviso(store, text(cuenta._id), `inbox:${id}`, ahora);
			print_console_log('error', `canales inbox: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return { aplicados };
}

async function presupuesto(conector: ConectorJob, cuenta_id: string): Promise<number> {
	try {
		const salud = await conector.health(cuenta_id);
		if (salud.rate == null) return PRESUPUESTO_SI_NO_DECLARA;
		return Math.max(0, Math.floor(salud.rate));
	} catch {
		return 0;
	}
}

export async function correr_outbox(
	store: ImperiumStore,
	conectores: RegistroConectores,
	ahora: Date = new Date(),
): Promise<{ enviados: number; avisos: number }> {
	const cuentas = await filas(store, CUENTA);
	const por_cuenta = new Map<string, ImperiumDoc>();
	for (const cuenta of cuentas) por_cuenta.set(text(cuenta._id), cuenta);
	const cupo = new Map<string, number>();
	const elegibles: string[] = [];
	const abiertos = (await filas(store, TRABAJO)).filter((row) => {
		const estado = text(row.estado);
		if (estado === 'pendiente') return true;
		if (estado !== 'reintento') return false;
		const when = Date.parse(text(row.proximo_intento));
		return Number.isFinite(when) && when <= ahora.getTime();
	});
	const ordenados = [...abiertos].sort((a, b) => {
		const pa = a.prioridad === 'alta' ? 0 : 1;
		const pb = b.prioridad === 'alta' ? 0 : 1;
		if (pa !== pb) return pa - pb;
		return text(a.created_at).localeCompare(text(b.created_at));
	});
	for (const row of ordenados) {
		const cuenta_id = text(row.cuenta_id);
		const cuenta = por_cuenta.get(cuenta_id);
		const conector = cuenta ? conectores.para(text(cuenta.canal)) : null;
		if (!conector) continue;
		if (!cupo.has(cuenta_id)) cupo.set(cuenta_id, await presupuesto(conector, cuenta_id));
		const queda = cupo.get(cuenta_id) ?? 0;
		if (queda < 1) continue;
		cupo.set(cuenta_id, queda - 1);
		elegibles.push(text(row._id));
	}
	if (!elegibles.length) return { enviados: 0, avisos: 0 };
	const tomados = await claim_trabajos(store, { worker_id: WORKER, max: elegibles.length, ids: elegibles }, () => ahora);
	let enviados = 0;
	let avisos = 0;
	for (const row of tomados) {
		const id = text(row._id);
		const cuenta = por_cuenta.get(text(row.cuenta_id));
		const conector = cuenta ? conectores.para(text(cuenta.canal)) : null;
		const payload = (row.payload ?? {}) as {
			items?: Array<{ publicacion?: string; cantidad?: number; precio?: number }>;
		};
		const llave = text(row.idempotency_key) || undefined;
		try {
			if (!conector) throw new Error('el conector no atiende este trabajo');
			if (text(row.tipo) === 'push_stock') {
				const resultado = await conector.push_stock({
					cuenta: text(row.cuenta_id),
					items: (payload.items ?? []).map((item) => ({
						publicacion: text(item.publicacion),
						cantidad: numero(item.cantidad),
					})),
					idempotency_key: llave,
				});
				if (!resultado.ok) throw new Error('el canal rechazó el stock');
			} else if (text(row.tipo) === 'push_precio' && conector.push_price) {
				const resultado = await conector.push_price({
					cuenta: text(row.cuenta_id),
					items: (payload.items ?? []).map((item) => ({
						publicacion: text(item.publicacion),
						precio: numero(item.precio),
					})),
					idempotency_key: llave,
				});
				if (!resultado.ok) throw new Error('el canal rechazó el precio');
			} else if (text(row.tipo) === 'responder' && conector.responder) {
				const cuerpo = payload as { texto?: string; question_id?: string; pack_id?: string; buyer_id?: string };
				const resultado = await conector.responder({
					cuenta: text(row.cuenta_id),
					texto: text(cuerpo.texto),
					question_id: text(cuerpo.question_id) || undefined,
					pack_id: text(cuerpo.pack_id) || undefined,
					buyer_id: text(cuerpo.buyer_id) || undefined,
				});
				if (!resultado.ok) throw new Error('el canal rechazó la respuesta');
			} else if (text(row.tipo) === 'confirmar_envio' && conector.ship) {
				const cuerpo = payload as { pedido?: string; etiqueta?: string };
				const resultado = await conector.ship({
					cuenta: text(row.cuenta_id),
					pedido: text(cuerpo.pedido),
					etiqueta: text(cuerpo.etiqueta) || undefined,
				});
				if (!resultado.ok) throw new Error('el canal rechazó la etiqueta');
			} else {
				throw new Error('el conector no atiende este trabajo');
			}
			await reportar_trabajo(store, id, { worker_id: WORKER, resultado: 'enviado' }, () => ahora);
			enviados += 1;
		} catch (err) {
			const mensaje = err instanceof Error ? err.message : String(err);
			const saved = await reportar_trabajo(
				store,
				id,
				{
					worker_id: WORKER,
					resultado: 'error',
					reintentable: mensaje !== 'el conector no atiende este trabajo',
					mensaje,
				},
				() => ahora,
			);
			if (text(saved.estado) === 'error') {
				await aviso(store, text(row.cuenta_id), `outbox:${id}`, ahora);
				avisos += 1;
			}
		}
	}
	return { enviados, avisos };
}

async function cursor_inicial(store: ImperiumStore): Promise<string> {
	if (!store.has(MOVIMIENTO)) return '';
	const { rows } = await store.find_many(MOVIMIENTO, {
		take: 1,
		sort: 'fecha_movimiento:desc',
		include_inactive: true,
		skip_total: true,
	});
	return rows[0] ? cursor_de_movimiento(rows[0]) : '';
}

export async function pasar_stock_delta(
	store: ImperiumStore,
	ahora: Date = new Date(),
): Promise<{ cursor: string; trabajos: number }> {
	if (!store.has(CONFIG)) return { cursor: '', trabajos: 0 };
	const cursor_row = await store.find_where(CONFIG, { _ref: CURSOR_REF });
	if (!cursor_row) {
		// Arranca en el último movimiento: lo anterior no se reenvía; si el canal quedó desfasado, lo corrige la conciliación.
		const cursor = await cursor_inicial(store);
		await store.insert(CONFIG, { _ref: CURSOR_REF, value: cursor, is_active: true });
		return { cursor, trabajos: 0 };
	}
	const previo = text(cursor_row.value);
	const lectura = await correr_stock_delta(store, previo, ahora);
	if (lectura.cursor !== previo) await store.update(CONFIG, text(cursor_row._id), { value: lectura.cursor });
	return { cursor: lectura.cursor, trabajos: lectura.trabajos };
}

export async function correr_tokens(
	store: ImperiumStore,
	conectores: RegistroConectores,
	ahora: Date = new Date(),
): Promise<{ renovados: number }> {
	let renovados = 0;
	for (const cuenta of await filas(store, CUENTA)) {
		const id = text(cuenta._id);
		if (!id || candados_token.has(id)) continue;
		const ocupado_hasta = Date.parse(text(cuenta.token_lock_hasta));
		if (Number.isFinite(ocupado_hasta) && ocupado_hasta > ahora.getTime()) continue;
		const conector = conectores.para(text(cuenta.canal));
		if (!conector?.renovar_token) continue;
		candados_token.add(id);
		try {
			const salud = await conector.health(id);
			const expira = Date.parse(text(salud.expira_en));
			if (!Number.isFinite(expira) || expira - ahora.getTime() >= TOKEN_HOLGURA_MS) continue;
			await store.update(CUENTA, id, {
				token_lock_hasta: new Date(ahora.getTime() + CANDADO_MS).toISOString(),
			});
			const renovado = await conector.renovar_token(id);
			await store.update(CUENTA, id, {
				token_expira_en: renovado.expira_en,
				token_lock_hasta: null,
			});
			renovados += 1;
		} catch (err) {
			await store.update(CUENTA, id, { token_lock_hasta: null });
			await aviso(store, id, `tokens:${id}`, ahora);
			print_console_log('error', `canales tokens: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			candados_token.delete(id);
		}
	}
	return { renovados };
}

export async function correr_conciliacion(
	store: ImperiumStore,
	ahora: Date = new Date(),
): Promise<{ corregidas: number; alertas: number; profundas: number }> {
	const publicaciones = await filas(store, PUBLICACION);
	const resultado = await conciliar_publicaciones(
		store,
		publicaciones.map((row) => ({
			publicacion_id: text(row._id),
			stock_canal: numero(row.stock_canal ?? row.stock_publicado),
		})),
		ahora,
	);
	let profundas = 0;
	if (ahora.getHours() === HORA_CONCILIACION) {
		for (const row of publicaciones) {
			if (text(row.estado) !== 'error') continue;
			await aviso(store, text(row.cuenta_id), `publicacion-error:${text(row._id)}`, ahora);
			profundas += 1;
		}
	}
	return { corregidas: resultado.corregidas, alertas: resultado.alertas, profundas };
}

export async function correr_fba(
	store: ImperiumStore,
	conectores: RegistroConectores,
): Promise<{ cuentas: number; ajustados: number }> {
	let cuentas_n = 0;
	let ajustados = 0;
	for (const cuenta of await filas(store, CUENTA)) {
		const conector = conectores.para(text(cuenta.canal));
		if (!conector?.inventario_fba) continue;
		const resumenes = await conector.inventario_fba(text(cuenta._id));
		const sync = await sincronizar_existencia_fba(store, resumenes, {
			cuenta_id: text(cuenta._id),
			alias: text(cuenta.alias),
		});
		cuentas_n += 1;
		ajustados += sync.ajustados;
	}
	return { cuentas: cuentas_n, ajustados };
}

export async function correr_finanzas(
	store: ImperiumStore,
	conectores: RegistroConectores,
	ahora: Date = new Date(),
): Promise<{ cuentas: number }> {
	let cuentas_n = 0;
	for (const cuenta of await filas(store, CUENTA)) {
		const id = text(cuenta._id);
		const conector = conectores.para(text(cuenta.canal));
		if (!id || !conector?.liquidaciones) continue;
		const desde = text(cuenta.finanzas_desde) || new Date(ahora.getTime() - JOBS_AMAZON[1].every_ms).toISOString();
		await conector.liquidaciones(id, desde);
		await store.update(CUENTA, id, { finanzas_desde: ahora.toISOString() });
		cuentas_n += 1;
	}
	return { cuentas: cuentas_n };
}

export async function correr_limpieza(
	store: ImperiumStore,
	ahora: Date = new Date(),
	conectores: RegistroConectores = conectores_registrados(),
): Promise<{ personales: number; bitacora: number }> {
	const personales_ids = await purgar_datos_comprador(store, ahora, async (cuenta_id) => {
		const cuenta = (await filas(store, CUENTA)).find((row) => text(row._id) === cuenta_id);
		const conector = cuenta ? conectores.para(text(cuenta.canal)) : null;
		if (!conector?.retencion_direccion_dias) return null;
		return conector.retencion_direccion_dias(cuenta_id);
	});
	const rows = await filas(store, BITACORA);
	const viejas = new Set(purgar_bitacora(rows, ahora));
	let bitacora = 0;
	for (const row of rows) {
		const id = text(row._id);
		if (!viejas.has(id) || row.is_active === false) continue;
		await store.update(BITACORA, id, { is_active: false });
		bitacora += 1;
	}
	return { personales: personales_ids.length, bitacora };
}

export async function correr_job_canales(
	store: ImperiumStore,
	id: string,
	opts: { conectores?: RegistroConectores; now?: Date } = {},
): Promise<void> {
	const ahora = opts.now ?? new Date();
	const conectores = opts.conectores ?? conectores_registrados();
	const canal = id === 'fba' || id === 'finanzas' ? 'amazon' : undefined;
	if (!(await hay_cuenta_activa(store, canal))) return;
	if (id === 'inbox') await correr_inbox(store, conectores, ahora);
	else if (id === 'outbox') await correr_outbox(store, conectores, ahora);
	else if (id === 'stock-delta') await pasar_stock_delta(store, ahora);
	else if (id === 'tokens') await correr_tokens(store, conectores, ahora);
	else if (id === 'conciliacion') await correr_conciliacion(store, ahora);
	else if (id === 'limpieza') await correr_limpieza(store, ahora, conectores);
	else if (id === 'importacion') {
		const shopify = conectores.para('shopify');
		if (shopify && es_consultor_importacion(shopify) && (await hay_cuenta_activa(store, 'shopify'))) {
			await correr_importacion_shopify(store, shopify);
		}
	}
	else if (id === 'fba') await correr_fba(store, conectores);
	else if (id === 'finanzas') await correr_finanzas(store, conectores, ahora);
	else if (id === 'full-barrido' || id === 'full-snapshot') {
		if (!(await hay_cuenta_activa(store, 'mercadolibre'))) return;
		const puente = puente_full(conectores.para('mercadolibre'));
		if (id === 'full-barrido') await correr_barrido_full(store, puente, ahora);
		else await correr_snapshot_full(store, puente, ahora);
	}
}

function jobs_desde_archivo(): Array<{ id: string; every_ms: number }> {
	try {
		const raw = readFileSync(new URL('../../catalog.json', import.meta.url), 'utf8');
		const catalog = JSON.parse(raw) as { subjects?: Array<{ slug?: string }> };
		const jobs = [...jobs_del_catalogo(catalog), ...jobs_amazon_del_catalogo(catalog)];
		if (jobs.length) return jobs;
	} catch {
		// Sin catálogo al lado del núcleo, valen las constantes de §3.6.
	}
	return [...JOBS_CANALES, ...JOBS_AMAZON].map((job) => ({ id: job.id, every_ms: job.every_ms }));
}

export function start_canales_jobs(
	store: ImperiumStore,
	opts: { jobs?: ReadonlyArray<{ id: string; every_ms: number }>; conectores?: RegistroConectores } = {},
): void {
	if (started) return;
	started = true;
	const jobs = opts.jobs ?? jobs_desde_archivo();
	for (const job of jobs) {
		const timer = setInterval(() => {
			if (ocupado.has(job.id)) return;
			ocupado.add(job.id);
			void correr_job_canales(store, job.id, { conectores: opts.conectores })
				.catch((err: unknown) => {
					if (!is_missing_relation(err)) {
						print_console_log(
							'error',
							`canales ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
				})
				.finally(() => {
					ocupado.delete(job.id);
				});
		}, job.every_ms);
		timer.unref?.();
		timers.push(timer);
	}
}

export function detener_canales_jobs(): void {
	for (const timer of timers) clearInterval(timer);
	timers.length = 0;
	ocupado.clear();
	started = false;
}
