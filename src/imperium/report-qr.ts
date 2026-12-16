/**
 * QR de plantillas: mismo payload que `backend/.../report-qr.utils.ts`.
 */
import { toDataURL } from 'qrcode';

export const REPORT_QR_MODELS = {
	sale_order: 1,
	delivery_package: 3,
	contacto: 4,
	inventory_location: 5,
	product: 6,
} as const;

export const REPORT_QR_ACTIONS = {
	none: 0,
	navigate: 1,
} as const;

export function encode_qr_payload(data: unknown): string {
	return encodeURIComponent(JSON.stringify(data));
}

function resolve_simple_path(record: unknown, field: string): unknown {
	if (!record || typeof record !== 'object' || !field) return undefined;
	const source = record as Record<string, unknown>;
	if (Object.prototype.hasOwnProperty.call(source, field)) return source[field];
	const segments = field.split('.').filter((segment) => segment.length > 0);
	let current: unknown = record;
	for (const segment of segments) {
		if (current == null || typeof current !== 'object') return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

function stringify_qr_field_value(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (typeof value === 'object') {
		const object_value = value as { toHexString?: () => string; _id?: unknown; id?: unknown };
		if (typeof object_value.toHexString === 'function') return String(value);
		if (object_value._id != null) return String(object_value._id);
		if (object_value.id != null) return String(object_value.id);
		try {
			return JSON.stringify(value);
		} catch {
			return '';
		}
	}
	return String(value);
}

function record_identifier(record: unknown): string {
	if (!record || typeof record !== 'object') return '';
	const rec = record as { _id?: unknown; id?: unknown };
	return String(rec._id ?? rec.id ?? '').trim();
}

function normalize_model_name(model_name?: string): string {
	return String(model_name ?? '')
		.trim()
		.toLowerCase();
}

function model_matches(model_name: string | undefined, ...aliases: string[]): boolean {
	const normalized = normalize_model_name(model_name);
	if (!normalized) return false;
	return aliases.some((alias) => alias.toLowerCase() === normalized);
}

export function build_report_qr_payload(
	record: unknown,
	model_name?: string,
	field?: string,
): string {
	if (field) {
		return stringify_qr_field_value(resolve_simple_path(record, field));
	}
	const id = record_identifier(record);
	const rec = (record || {}) as Record<string, unknown>;
	const codigo = String(rec.codigo ?? '').trim();
	if (model_matches(model_name, 'InventoryInternalLocation', 'inventory-internal-location')) {
		return encode_qr_payload({
			id,
			m: REPORT_QR_MODELS.inventory_location,
			ac: REPORT_QR_ACTIONS.none,
			c: codigo,
		});
	}
	if (model_matches(model_name, 'Contacto', 'contacto')) {
		return encode_qr_payload({
			id,
			m: REPORT_QR_MODELS.contacto,
			ac: REPORT_QR_ACTIONS.none,
			c: codigo,
		});
	}
	if (model_matches(model_name, 'Products', 'products')) {
		return encode_qr_payload({
			ac: REPORT_QR_ACTIONS.navigate,
			id,
			p: 'products',
			m: REPORT_QR_MODELS.product,
			c: codigo,
		});
	}
	if (model_matches(model_name, 'DeliveryPackage', 'delivery-package')) {
		return encode_qr_payload({
			ac: REPORT_QR_ACTIONS.navigate,
			id,
			p: 'delivery-package',
			m: REPORT_QR_MODELS.delivery_package,
			c: String(rec.codigo_bulto ?? '').trim(),
		});
	}
	if (model_matches(model_name, 'Pedidos', 'pedidos')) {
		return encode_qr_payload({
			id,
			m: REPORT_QR_MODELS.sale_order,
			ac: REPORT_QR_ACTIONS.none,
		});
	}
	return id || codigo;
}

/**
 * Zona blanca (quiet zone) alrededor del QR, en módulos. La norma ISO/IEC 18004
 * pide 4: sin ella un lector (sobre todo en etiqueta térmica, con borde o texto
 * pegado) no encuentra los patrones de posición y el QR sale «ilegible».
 */
export const REPORT_QR_QUIET_ZONE_MODULES = 4;

/** Opciones del PNG del QR de plantillas (servidor e hilos usan las mismas). */
export const REPORT_QR_IMAGE_OPTIONS = {
	margin: REPORT_QR_QUIET_ZONE_MODULES,
	errorCorrectionLevel: 'M',
	width: 300,
} as const;

export async function qr_payload_to_data_url(payload: string): Promise<string> {
	return toDataURL(payload, { ...REPORT_QR_IMAGE_OPTIONS });
}

/*
 * #510: el PNG del QR (300 px) es ~7 ms de CPU por registro, ~97 % de la
 * plantilla de un pedido. El QR depende solo del payload: se guarda (LRU) y la
 * Hoja de surtido, el Formato y las reimpresiones del mismo pedido no lo
 * repiten. En lotes grandes se genera en paralelo en hilos (mismos bytes).
 */
const QR_CACHE_MAX = 4000;
const qr_cache = new Map<string, Promise<string>>();

/** Mismo resultado que `qr_payload_to_data_url`, sin rehacerlo para un payload ya visto. */
export function qr_data_url_cached(payload: string): Promise<string> {
	const hit = qr_cache.get(payload);
	if (hit) {
		qr_cache.delete(payload);
		qr_cache.set(payload, hit);
		return hit;
	}
	const job = (qr_pool_wanted() ? qr_pool_run(payload) : qr_payload_to_data_url(payload)).catch((err) => {
		qr_cache.delete(payload);
		throw err;
	});
	qr_cache.set(payload, job);
	if (qr_cache.size > QR_CACHE_MAX) qr_cache.delete(qr_cache.keys().next().value!);
	return job;
}

/**
 * Lote: lanza todos los QR que faltan a la vez (en hilos si son muchos) para que
 * el render los encuentre listos. No lanza nunca; un QR que falla se resuelve
 * en el render como siempre.
 */
export function prefetch_qr_data_urls(payloads: string[]): void {
	const missing = [...new Set(payloads)].filter((payload) => payload && !qr_cache.has(payload));
	if (!missing.length) return;
	/* Pocos QR: arrancar los hilos cuesta más que hacerlos aquí. */
	const threads = missing.length >= QR_POOL_MIN_BATCH;
	if (threads) qr_batch_depth++;
	try {
		for (const payload of missing) void qr_data_url_cached(payload).catch(() => undefined);
	} finally {
		if (threads) qr_batch_depth--;
	}
}

/** Solo pruebas: vacía la caché de QR. */
export function clear_qr_cache(): void {
	qr_cache.clear();
}

/** Hilos: hasta 4, dejando un núcleo libre; `IMPERIUM_QR_WORKERS=0` los apaga. */
const QR_POOL_SIZE = (() => {
	const env = process.env.IMPERIUM_QR_WORKERS;
	if (env !== undefined && env !== '') return Math.max(0, Math.min(8, Number(env) || 0));
	const cores = Number(globalThis.navigator?.hardwareConcurrency ?? 1) || 1;
	return Math.max(0, Math.min(4, cores - 1));
})();
const QR_POOL_IDLE_MS = 60_000;
const QR_POOL_MIN_BATCH = 8;
const QR_TASK_TIMEOUT_MS = 10_000;
let qr_batch_depth = 0;
let qr_pool: Worker[] | null = null;
let qr_pool_broken = false;
let qr_pool_next = 0;
let qr_pool_seq = 0;
let qr_pool_idle: ReturnType<typeof setTimeout> | null = null;
const qr_pending = new Map<number, { resolve: (url: string) => void; reject: (err: Error) => void }>();

function qr_pool_wanted(): boolean {
	return qr_batch_depth > 0 && QR_POOL_SIZE > 0 && !qr_pool_broken;
}

function qr_pool_fail_all(reason: string) {
	qr_pool_broken = true;
	shutdown_qr_pool();
	for (const [id, task] of qr_pending) {
		qr_pending.delete(id);
		task.reject(new Error(reason));
	}
}

function ensure_qr_pool(): Worker[] | null {
	if (qr_pool) return qr_pool;
	try {
		qr_pool = Array.from({ length: QR_POOL_SIZE }, () => {
			const worker = new Worker(new URL('./report-qr-worker.ts', import.meta.url).href);
			worker.unref?.();
			worker.onmessage = (event: MessageEvent<{ id: number; url?: string; error?: string }>) => {
				const task = qr_pending.get(event.data.id);
				if (!task) return;
				qr_pending.delete(event.data.id);
				if (typeof event.data.url === 'string') task.resolve(event.data.url);
				else task.reject(new Error(event.data.error ?? 'QR worker'));
			};
			worker.onerror = () => qr_pool_fail_all('QR worker error');
			return worker;
		});
	} catch {
		qr_pool_broken = true;
		qr_pool = null;
	}
	return qr_pool;
}

/** Cierra los hilos de QR (inactividad, fin de pruebas). */
export function shutdown_qr_pool(): void {
	if (qr_pool_idle) clearTimeout(qr_pool_idle);
	qr_pool_idle = null;
	const pool = qr_pool;
	qr_pool = null;
	for (const worker of pool ?? []) worker.terminate();
}

/** En un hilo si se puede; si el hilo falla o tarda, en el principal (mismo PNG). */
function qr_pool_run(payload: string): Promise<string> {
	const pool = ensure_qr_pool();
	if (!pool?.length) return qr_payload_to_data_url(payload);
	if (qr_pool_idle) clearTimeout(qr_pool_idle);
	qr_pool_idle = setTimeout(shutdown_qr_pool, QR_POOL_IDLE_MS);
	(qr_pool_idle as { unref?: () => void }).unref?.();
	const id = ++qr_pool_seq;
	const worker = pool[qr_pool_next++ % pool.length]!;
	const from_worker = new Promise<string>((resolve, reject) => {
		const timer = setTimeout(() => {
			if (qr_pending.delete(id)) reject(new Error('QR worker timeout'));
		}, QR_TASK_TIMEOUT_MS);
		(timer as { unref?: () => void }).unref?.();
		qr_pending.set(id, {
			resolve: (url) => {
				clearTimeout(timer);
				resolve(url);
			},
			reject: (err) => {
				clearTimeout(timer);
				reject(err);
			},
		});
		try {
			worker.postMessage({ id, payload });
		} catch (err) {
			qr_pending.delete(id);
			clearTimeout(timer);
			reject(err instanceof Error ? err : new Error(String(err)));
		}
	});
	return from_worker.catch(() => qr_payload_to_data_url(payload));
}

/** Lado del QR de `{{qr}}` cuando cabe (hoja carta / A4). */
export const REPORT_QR_SIDE_MM = 32;

/**
 * `{{qr}}` cuadrado de hasta 32 mm que se encoge al contenedor y al área útil
 * de la hoja (`--report-qr-max`, la pone wrap_html_for_pdf): en una etiqueta
 * 50.8×25.4 mm el img fijo de 32×32 mm se estiraba y partía en 3 hojas (#519).
 */
export function render_qr_img_tag(data_url: string): string {
	const side = `var(--report-qr-max,${REPORT_QR_SIDE_MM}mm)`;
	return `<img src="${data_url}" alt="QR" class="report-qr" style="width:${side};max-width:100%;height:auto;max-height:${side};aspect-ratio:1/1;object-fit:contain;display:block;margin:0 auto;" />`;
}
