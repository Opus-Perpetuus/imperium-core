/**
 * Pasadas de la tienda propia. Los intervalos salen de `jobs` en el catálogo.
 * El inbox aplica el apartado fuera del request del webhook.
 */
import { readFileSync } from 'node:fs';
import type { ImperiumDoc } from './envelope.ts';
import { print_console_log } from './debug-request-log.ts';
import { is_missing_relation, type ImperiumStore } from './store.ts';
import type { LineaExterna, PedidoExternoEntrada } from './canales-pedidos.ts';
import { apartar_checkout, confirmar_checkout, liberar_checkout, purgar_direcciones, vencer_reservas } from './tienda-propia.ts';

export const JOBS_TIENDA_PROPIA = [
	{ id: 'inbox', every_ms: 5_000 },
	{ id: 'vencer-reservas', every_ms: 60_000 },
	{ id: 'purgar-direcciones', every_ms: 24 * 60 * 60_000 },
] as const;

export const CONECTOR_TIENDA = 'tienda-propia';

const EVENTO = 'evento-entrante';
const CUENTA = 'cuenta-canal';
const PRODUCTO = 'products';
const APARTAR = new Set(['checkout.reservar', 'checkout.apartar']);
const CONFIRMAR = new Set(['checkout.confirmar', 'orders', 'orders_v2']);
const LIBERAR = new Set(['checkout.cancelar', 'checkout.liberar']);

const timers: ReturnType<typeof setInterval>[] = [];
const ocupado = new Set<string>();
let started = false;

export function jobs_tienda_del_catalogo(catalog: {
	subjects?: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
}): Array<{ id: string; every_ms: number }> {
	const sujeto = catalog.subjects?.find((item) => item.slug === 'canal-tienda-propia');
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

async function hay_cuenta_activa(store: ImperiumStore): Promise<boolean> {
	if (!store.has(CUENTA)) return false;
	const { rows } = await store.find_many(CUENTA, { where: { canal: CONECTOR_TIENDA }, take: 1, skip_total: true });
	return rows.some((row) => row.is_active !== false);
}

async function por_clave(
	store: ImperiumStore,
	resource: string,
	campo: string,
	claves: string[],
	where: Record<string, unknown> = {},
): Promise<ImperiumDoc[]> {
	if (!claves.length || !store.has(resource)) return [];
	const opts = { take: 5000, include_inactive: true, skip_total: true };
	const [por_campo, por_id] = await Promise.all([
		store.find_many(resource, { ...opts, where: { ...where, [campo]: { in: claves } } }),
		store.find_many(resource, { ...opts, where, ids: claves }),
	]);
	return [...por_campo.rows, ...por_id.rows];
}

function registro(value: unknown): Record<string, unknown> {
	if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
	if (typeof value === 'string' && value.trim()) {
		try {
			const parsed = JSON.parse(value) as unknown;
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		} catch {
			return {};
		}
	}
	return {};
}

function producto_de(productos: ImperiumDoc[], linea: Record<string, unknown>): string {
	const directo = text(linea.producto_id);
	if (directo) return directo;
	const sku = text(linea.sku);
	const hallado = productos.find((row) => text(row.codigo) === sku || text(row._id) === sku);
	return text(hallado?._id);
}

function cuenta_de(cuentas: ImperiumDoc[], cuenta_ext: string, cuerpo: Record<string, unknown>): string {
	const directa = text(cuerpo.cuenta_id);
	if (directa) return directa;
	const hallada = cuentas.find((row) => {
		if (text(row.canal) !== CONECTOR_TIENDA) return false;
		return text(row.external_account_id) === cuenta_ext || text(row._id) === cuenta_ext;
	});
	return text(hallada?._id);
}

function lineas_de(productos: ImperiumDoc[], cuerpo: Record<string, unknown>): LineaExterna[] {
	const raw = Array.isArray(cuerpo.lineas) ? cuerpo.lineas : [];
	const lineas: LineaExterna[] = [];
	for (const item of raw) {
		const linea = registro(item);
		const producto_id = producto_de(productos, linea);
		if (!producto_id) throw new Error('La línea no tiene producto en el catálogo.');
		lineas.push({
			external_line_id: text(linea.external_line_id) || text(linea.linea_id),
			producto_id,
			cantidad: numero(linea.cantidad),
			precio: numero(linea.precio),
			publicacion_id: text(linea.publicacion_id),
		});
	}
	return lineas;
}

export async function correr_inbox_tienda(
	store: ImperiumStore,
	ahora: Date = new Date(),
): Promise<{ aplicados: number }> {
	if (!store.has(EVENTO)) return { aplicados: 0 };
	const { rows: eventos } = await store.find_many(EVENTO, {
		where: { estado: 'nuevo', conector: CONECTOR_TIENDA },
		take: 5000,
		include_inactive: true,
		skip_total: true,
	});
	if (!eventos.length) return { aplicados: 0 };
	const cuerpos = eventos.map((row) => registro(row.payload));
	const skus = new Set<string>();
	const cuentas_ext = new Set<string>();
	cuerpos.forEach((cuerpo, i) => {
		if (!text(cuerpo.cuenta_id) && text(eventos[i]?.cuenta_ext)) cuentas_ext.add(text(eventos[i]?.cuenta_ext));
		for (const item of Array.isArray(cuerpo.lineas) ? cuerpo.lineas : []) {
			const linea = registro(item);
			if (!text(linea.producto_id) && text(linea.sku)) skus.add(text(linea.sku));
		}
	});
	const productos = await por_clave(store, PRODUCTO, 'codigo', [...skus]);
	const cuentas = await por_clave(store, CUENTA, 'external_account_id', [...cuentas_ext], { canal: CONECTOR_TIENDA });
	let aplicados = 0;
	for (const [i, row] of eventos.entries()) {
		const id = text(row._id);
		if (!id) continue;
		const topic = text(row.topic);
		const cuerpo = cuerpos[i] ?? {};
		const cuenta_id = cuenta_de(cuentas, text(row.cuenta_ext), cuerpo);
		const carrito_id = text(cuerpo.carrito_id) || text(row.resource);
		await store.update(EVENTO, id, { estado: 'procesando', intentos: numero(row.intentos) + 1 });
		try {
			if (!cuenta_id) throw new Error('El evento no trae cuenta de la tienda.');
			if (APARTAR.has(topic)) {
				const lineas = lineas_de(productos, cuerpo);
				await apartar_checkout(
					store,
					{
						cuenta_id,
						carrito_id,
						lineas: lineas.map((linea) => ({
							linea_id: linea.external_line_id,
							producto_id: linea.producto_id,
							cantidad: linea.cantidad,
							precio: linea.precio,
						})),
					},
					ahora,
				);
			} else if (CONFIRMAR.has(topic)) {
				const lineas = lineas_de(productos, cuerpo);
				const entrada: PedidoExternoEntrada & { carrito_id?: string; pide_factura?: boolean; rfc?: string } = {
					cuenta_id,
					carrito_id,
					external_order_id: text(cuerpo.external_order_id) || text(row.resource),
					estado: text(cuerpo.estado) || 'pagado',
					estado_canal: text(cuerpo.estado_canal),
					comprador_min: registro(cuerpo.comprador_min) as PedidoExternoEntrada['comprador_min'],
					moneda: text(cuerpo.moneda) || 'MXN',
					total: numero(cuerpo.total),
					lineas,
					pide_factura: cuerpo.pide_factura === true,
					rfc: text(cuerpo.rfc),
				};
				await confirmar_checkout(store, entrada, ahora);
			} else if (LIBERAR.has(topic)) {
				await liberar_checkout(store, cuenta_id, carrito_id);
			}
			await store.update(EVENTO, id, { estado: 'aplicado' });
			aplicados += 1;
		} catch (err) {
			await store.update(EVENTO, id, { estado: 'error' });
			print_console_log('error', `tienda propia inbox: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return { aplicados };
}

export async function correr_job_tienda(
	store: ImperiumStore,
	id: string,
	opts: { now?: Date } = {},
): Promise<void> {
	const ahora = opts.now ?? new Date();
	if (!(await hay_cuenta_activa(store))) return;
	if (id === 'inbox') await correr_inbox_tienda(store, ahora);
	else if (id === 'vencer-reservas') await vencer_reservas(store, ahora);
	else if (id === 'purgar-direcciones') await purgar_direcciones(store, ahora);
}

function jobs_desde_archivo(): Array<{ id: string; every_ms: number }> {
	try {
		const raw = readFileSync(new URL('../../catalog.json', import.meta.url), 'utf8');
		const jobs = jobs_tienda_del_catalogo(JSON.parse(raw) as { subjects?: Array<{ slug?: string }> });
		if (jobs.length) return jobs;
	} catch {
		// Sin catálogo al lado del núcleo, valen las constantes de la tienda.
	}
	return JOBS_TIENDA_PROPIA.map((job) => ({ id: job.id, every_ms: job.every_ms }));
}

export function start_tienda_propia_jobs(
	store: ImperiumStore,
	opts: { jobs?: ReadonlyArray<{ id: string; every_ms: number }> } = {},
): void {
	if (started) return;
	started = true;
	const jobs = opts.jobs ?? jobs_desde_archivo();
	for (const job of jobs) {
		const timer = setInterval(() => {
			if (ocupado.has(job.id)) return;
			ocupado.add(job.id);
			void correr_job_tienda(store, job.id)
				.catch((err: unknown) => {
					if (!is_missing_relation(err)) {
						print_console_log(
							'error',
							`tienda propia ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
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

export function detener_tienda_propia_jobs(): void {
	for (const timer of timers) clearInterval(timer);
	timers.length = 0;
	ocupado.clear();
	started = false;
}
