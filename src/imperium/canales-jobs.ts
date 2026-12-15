/**
 * Pasadas del hub (§3.6). Los intervalos salen de `jobs` en el catálogo.
 * La de las 3 h es la conciliación horaria cuando el reloj marca las 3.
 * El token no se guarda: solo cuándo expira.
 */
import { readFileSync } from 'node:fs';
import type { ImperiumDoc } from './envelope.ts';
import { print_console_log } from './debug-request-log.ts';
import { is_missing_relation, type ImperiumStore } from './store.ts';
import { claim_trabajos, reportar_trabajo } from './canales-outbox.ts';
import { correr_stock_delta } from './canales-stock.ts';
import { cursor_de_movimiento } from './inventory-touched.ts';
import { ingerir_pedido_externo, type LineaExterna } from './canales-pedidos.ts';
import { conciliar_publicaciones, purgar_bitacora } from './canales-conciliacion.ts';

export const JOBS_CANALES = [
	{ id: 'inbox', every_ms: 5_000 },
	{ id: 'outbox', every_ms: 5_000 },
	{ id: 'stock-delta', every_ms: 15_000 },
	{ id: 'tokens', every_ms: 10 * 60_000 },
	{ id: 'conciliacion', every_ms: 60 * 60_000 },
	{ id: 'limpieza', every_ms: 24 * 60 * 60_000 },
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
const PRESUPUESTO_SI_NO_DECLARA = 20;
const CANDADO_MS = 60_000;
const CIERRES = new Set(['cancelado', 'entregado', 'cerrado']);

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
	lineas: LineaConector[];
};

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
};

export type RegistroConectores = {
	para(canal: string): ConectorJob | null;
};

const registro = new Map<string, ConectorJob>();

export function registrar_conector_canal(canal: string, conector: ConectorJob): void {
	registro.set(canal, conector);
}

export function conectores_registrados(): RegistroConectores {
	return { para: (canal) => registro.get(canal) ?? null };
}

export function jobs_del_catalogo(catalog: {
	subjects?: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
}): Array<{ id: string; every_ms: number }> {
	const sujeto = catalog.subjects?.find((item) => item.slug === 'canales');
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

async function hay_cuenta_activa(store: ImperiumStore): Promise<boolean> {
	if (!store.has(CUENTA)) return false;
	const { rows } = await store.find_many(CUENTA, { take: 1, skip_total: true });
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

export async function correr_inbox(
	store: ImperiumStore,
	conectores: RegistroConectores,
	ahora: Date = new Date(),
): Promise<{ aplicados: number }> {
	if (!store.has(EVENTO)) return { aplicados: 0 };
	const { rows: nuevos } = await store.find_many(EVENTO, {
		where: { estado: 'nuevo' },
		take: 5000,
		include_inactive: true,
		skip_total: true,
	});
	if (!nuevos.length) return { aplicados: 0 };
	const cuentas = await filas(store, CUENTA);
	let aplicados = 0;
	for (const row of nuevos) {
		const id = text(row._id);
		if (!id) continue;
		if (text(row.conector) === 'tienda-propia') continue;
		const topic = text(row.topic);
		if (topic !== 'orders' && topic !== 'orders_v2') {
			await store.update(EVENTO, id, { estado: 'aplicado' });
			aplicados += 1;
			continue;
		}
		const cuenta = cuentas.find((item) => text(item.external_account_id) === text(row.cuenta_ext));
		const conector = cuenta ? conectores.para(text(cuenta.canal)) : null;
		if (!cuenta || !conector) continue;
		await store.update(EVENTO, id, { estado: 'procesando', intentos: numero(row.intentos) + 1 });
		try {
			const pedido = await conector.fetch_order({
				cuenta: text(cuenta._id),
				external_order_id: text(row.resource).split('/').filter(Boolean).at(-1) ?? '',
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
				});
			}
			await ingerir_pedido_externo(store, {
				cuenta_id: text(cuenta._id),
				external_order_id: text(pedido.external_order_id),
				estado: pedido.estado,
				estado_canal: pedido.estado_canal,
				comprador_min: pedido.comprador_min,
				moneda: pedido.moneda,
				total: pedido.total,
				logistica: pedido.logistica,
				lineas,
			});
			await store.update(EVENTO, id, { estado: 'aplicado' });
			aplicados += 1;
		} catch (err) {
			await store.update(EVENTO, id, { estado: 'error' });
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

export async function correr_limpieza(
	store: ImperiumStore,
	ahora: Date = new Date(),
): Promise<{ personales: number; bitacora: number }> {
	const corte = ahora.getTime() - RETENCION_PERSONAL_DIAS * 86_400_000;
	let personales = 0;
	for (const pedido of await filas(store, PEDIDO)) {
		if (!CIERRES.has(text(pedido.estado))) continue;
		const ts = Date.parse(text(pedido.cerrado_en || pedido.updated_at || pedido.created_at));
		if (!Number.isFinite(ts) || ts >= corte) continue;
		if (pedido.direccion_enc == null && pedido.raw_enc == null) continue;
		await store.update(PEDIDO, text(pedido._id), { direccion_enc: null, raw_enc: null });
		personales += 1;
	}
	const rows = await filas(store, BITACORA);
	const viejas = new Set(purgar_bitacora(rows, ahora));
	let bitacora = 0;
	for (const row of rows) {
		const id = text(row._id);
		if (!viejas.has(id) || row.is_active === false) continue;
		await store.update(BITACORA, id, { is_active: false });
		bitacora += 1;
	}
	return { personales, bitacora };
}

export async function correr_job_canales(
	store: ImperiumStore,
	id: string,
	opts: { conectores?: RegistroConectores; now?: Date } = {},
): Promise<void> {
	const ahora = opts.now ?? new Date();
	const conectores = opts.conectores ?? conectores_registrados();
	if (!(await hay_cuenta_activa(store))) return;
	if (id === 'inbox') await correr_inbox(store, conectores, ahora);
	else if (id === 'outbox') await correr_outbox(store, conectores, ahora);
	else if (id === 'stock-delta') await pasar_stock_delta(store, ahora);
	else if (id === 'tokens') await correr_tokens(store, conectores, ahora);
	else if (id === 'conciliacion') await correr_conciliacion(store, ahora);
	else if (id === 'limpieza') await correr_limpieza(store, ahora);
}

function jobs_desde_archivo(): Array<{ id: string; every_ms: number }> {
	try {
		const raw = readFileSync(new URL('../../catalog.json', import.meta.url), 'utf8');
		const jobs = jobs_del_catalogo(JSON.parse(raw) as { subjects?: Array<{ slug?: string }> });
		if (jobs.length) return jobs;
	} catch {
		// Sin catálogo al lado del núcleo, valen las constantes de §3.6.
	}
	return JOBS_CANALES.map((job) => ({ id: job.id, every_ms: job.every_ms }));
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
