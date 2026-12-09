/**
 * Redis desde Parámetros (#445). Prioridad: parámetro > REDIS_URL /
 * REDIS_KEY_PREFIX del entorno > memoria. La contraseña se guarda cifrada y
 * no vuelve en claro.
 */
import { read_imperium_body } from './body.ts';
import { ImperiumCache, probe_redis, type CacheRuntimeConfig } from './cache-service.ts';
import {
	deployment_redis_url,
	is_switch_on,
	redis_env_password,
	redis_env_prefix,
	redis_env_url,
	running_in_docker,
} from './engine-env.ts';
import { engine_phase, set_engine_phase } from './engine-phase.ts';
import { fail } from './envelope.ts';
import type { ImperiumDoc } from './envelope.ts';
import { is_seed_admin } from './group-access.ts';
import { decrypt_secret, encrypt_secret, generate_engine_secret, public_endpoint, SECRET_PREFIX } from './secret-box.ts';
import { is_master_request } from './subject-secret.ts';
import type { ImperiumStore } from './store.ts';

export const REDIS_ENABLED_REF = 'configuration-redis-enabled';
export const REDIS_URL_REF = 'configuration-redis-url';
export const REDIS_PREFIX_REF = 'configuration-redis-prefix';
export const REDIS_TTL_REF = 'configuration-redis-ttl';
export const REDIS_MAX_REF = 'configuration-redis-max-entries';
export const REDIS_PASSWORD_REF = 'configuration-redis-password';
export const REDIS_SECRET_MASK = '********';

const REDIS_REFS: ReadonlySet<string> = new Set([
	REDIS_ENABLED_REF,
	REDIS_URL_REF,
	REDIS_PREFIX_REF,
	REDIS_TTL_REF,
	REDIS_MAX_REF,
	REDIS_PASSWORD_REF,
]);
const KEY_LABEL = 'imperium-redis-password:v1';
const DEFAULT_TTL = 5 * 60 * 1000;
const DEFAULT_MAX = 5000;
const DEFAULT_PREFIX = 'imperium:';

export function encrypt_redis_password(plain: string): string {
	return encrypt_secret(plain, KEY_LABEL);
}

export function decrypt_redis_password(token: unknown): string {
	return decrypt_secret(token, KEY_LABEL);
}

export function normalize_redis_url(value: unknown): string {
	const text = String(value ?? '')
		.trim()
		.replace(/^"+|"+$/g, '')
		.trim();
	if (!text) return '';
	let parsed: URL;
	try {
		parsed = new URL(text);
	} catch {
		throw new Error('La URL de Redis no es válida (ejemplo: redis://redis:6379).');
	}
	if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
		throw new Error('La URL de Redis debe empezar con redis:// o rediss://.');
	}
	return text.replace(/\/+$/, '');
}

async function redis_row(store: ImperiumStore, ref: string): Promise<ImperiumDoc | null> {
	if (!store.has('configuration')) return null;
	return store.find_where('configuration', { _ref: ref }).catch(() => null);
}

function number_value(value: unknown, fallback: number): number {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

export type CacheSource = 'parametro' | 'env' | 'memoria';

export async function load_cache_params(store: ImperiumStore): Promise<CacheSource> {
	const enabled_row = await redis_row(store, REDIS_ENABLED_REF);
	const url_row = await redis_row(store, REDIS_URL_REF);
	const prefix_row = await redis_row(store, REDIS_PREFIX_REF);
	const ttl_row = await redis_row(store, REDIS_TTL_REF);
	const max_row = await redis_row(store, REDIS_MAX_REF);
	const password_row = await redis_row(store, REDIS_PASSWORD_REF);
	const enabled = enabled_row && enabled_row.is_active !== false ? is_switch_on(enabled_row.value) : null;
	if (enabled === false) {
		await ImperiumCache.apply({
			enabled: false,
			url: '',
			password: '',
			prefix: DEFAULT_PREFIX,
			ttl_ms: DEFAULT_TTL,
			max_entries: DEFAULT_MAX,
		});
		set_engine_phase('redis', 'inactivo', '');
		return 'memoria';
	}
	let url = '';
	if (url_row && url_row.is_active !== false) {
		try {
			url = normalize_redis_url(url_row.value);
		} catch {
			url = '';
		}
	}
	const from_param = Boolean(url);
	if (!url) url = redis_env_url();
	const prefix =
		(prefix_row && prefix_row.is_active !== false ? String(prefix_row.value ?? '').trim() : '') ||
		redis_env_prefix() ||
		DEFAULT_PREFIX;
	const ttl = number_value(ttl_row?.value, Number(process.env.REDIS_TTL_MS) || DEFAULT_TTL);
	const max = number_value(max_row?.value, Number(process.env.REDIS_MAX_ENTRIES) || DEFAULT_MAX);
	const stored = password_row && password_row.is_active !== false ? decrypt_redis_password(password_row.value) : '';
	const password = stored || redis_env_password();
	const config: CacheRuntimeConfig = {
		enabled: Boolean(url),
		url,
		password,
		prefix,
		ttl_ms: ttl,
		max_entries: max,
	};
	await ImperiumCache.apply(config);
	if (!url) {
		set_engine_phase('redis', 'inactivo', '');
		return 'memoria';
	}
	const fuente: CacheSource = from_param ? 'parametro' : 'env';
	if (ImperiumCache.using() === 'redis') set_engine_phase('redis', 'listo', '');
	else set_engine_phase('redis', 'error', 'Redis no responde. La caché sigue en memoria.');
	return fuente;
}

let cache_source: CacheSource = 'memoria';

export function cache_source_now(): CacheSource {
	return cache_source;
}

export async function reload_cache(store: ImperiumStore): Promise<void> {
	cache_source = await load_cache_params(store);
}

function seed(ref: string, name: string, description: string, type: string, value: unknown): ImperiumDoc {
	return { _ref: ref, name, description, is_system: true, module_id: 'NA', type, value } as ImperiumDoc;
}

/**
 * Activa Redis en instalaciones nuevas y existentes si el interruptor no existe
 * o sigue vacío. No pisa una URL o contraseña que ya se guardó. Con el
 * interruptor en NO no rellena. La contraseña queda cifrada.
 */
export async function ensure_redis_defaults(store: ImperiumStore): Promise<string[]> {
	if (!store.has('configuration')) return [];
	const filled: string[] = [];
	let enabled = await redis_row(store, REDIS_ENABLED_REF);
	if (!enabled) {
		await store.insert(
			'configuration',
			seed(
				REDIS_ENABLED_REF,
				'Redis · Activo',
				'SI: la caché usa el Redis de este despliegue. NO: se queda en la memoria de este proceso. En una instalación nueva queda en SI.',
				'switch',
				true,
			),
		);
		filled.push(REDIS_ENABLED_REF);
		enabled = { value: true, is_active: true } as ImperiumDoc;
	}
	if (enabled.is_active !== false && !is_switch_on(enabled.value)) return filled;
	const url = await redis_row(store, REDIS_URL_REF);
	if (!String(url?.value ?? '').trim()) {
		let next = '';
		try {
			next = normalize_redis_url(deployment_redis_url());
		} catch {
			next = running_in_docker() ? 'redis://redis:6379' : 'redis://127.0.0.1:6379';
		}
		if (url?._id) await store.update('configuration', String(url._id), { value: next });
		else {
			await store.insert(
				'configuration',
				seed(REDIS_URL_REF, 'Redis · URL', 'Dirección del Redis de este despliegue.', 'text', next),
			);
		}
		filled.push(REDIS_URL_REF);
	}
	const prefix = await redis_row(store, REDIS_PREFIX_REF);
	if (!String(prefix?.value ?? '').trim()) {
		const next = redis_env_prefix() || DEFAULT_PREFIX;
		if (prefix?._id) await store.update('configuration', String(prefix._id), { value: next });
		else {
			await store.insert(
				'configuration',
				seed(
					REDIS_PREFIX_REF,
					'Redis · Prefijo de claves',
					'Prefijo de las claves de esta instalación (REDIS_KEY_PREFIX).',
					'text',
					next,
				),
			);
		}
		filled.push(REDIS_PREFIX_REF);
	}
	const password = await redis_row(store, REDIS_PASSWORD_REF);
	if (!String(password?.value ?? '').trim()) {
		const plain = redis_env_password() || (running_in_docker() ? '' : generate_engine_secret());
		if (plain) {
			try {
				const token = encrypt_redis_password(plain);
				if (password?._id) await store.update('configuration', String(password._id), { value: token });
				else {
					await store.insert(
						'configuration',
						seed(
							REDIS_PASSWORD_REF,
							'Redis · Contraseña',
							'Contraseña cifrada. No se vuelve a mostrar.',
							'password',
							token,
						),
					);
				}
				filled.push(REDIS_PASSWORD_REF);
			} catch (err) {
				console.warn(
					`[cache] No se guardó la contraseña de Redis: ${err instanceof Error ? err.message : 'sin secreto del núcleo'}`,
				);
			}
		}
	}
	return filled;
}

export async function redis_password_is_set(store: ImperiumStore): Promise<boolean> {
	const row = await redis_row(store, REDIS_PASSWORD_REF);
	return Boolean(row && row.is_active !== false && String(row.value ?? '').trim());
}

export async function redis_status_info(store: ImperiumStore) {
	const phase = engine_phase('redis');
	return {
		fase: phase.fase,
		motivo: phase.motivo,
		fuente: cache_source,
		url: ImperiumCache.endpoint(),
		prefijo: '',
		llave_configurada: (await redis_password_is_set(store)) || Boolean(redis_env_password()),
		modo: ImperiumCache.using(),
	};
}

export async function current_redis_secret(store: ImperiumStore): Promise<string> {
	const stored = decrypt_redis_password((await redis_row(store, REDIS_PASSWORD_REF))?.value);
	return stored || redis_env_password();
}

async function current_password(store: ImperiumStore, sent: string): Promise<string> {
	if (sent && sent !== REDIS_SECRET_MASK) return sent;
	const stored = decrypt_redis_password((await redis_row(store, REDIS_PASSWORD_REF))?.value);
	return stored || redis_env_password();
}

/** «Probar conexión» de Redis. No devuelve la contraseña. */
export async function test_redis_connection(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	body: { url?: unknown; password?: unknown },
) {
	if (!is_seed_admin(actor)) {
		return { status: 403, ok: false, message: 'Solo el superadministrador puede probar Redis.' };
	}
	let url = '';
	try {
		const sent = String(body.url ?? '').trim();
		url = sent
			? normalize_redis_url(sent)
			: normalize_redis_url((await redis_row(store, REDIS_URL_REF))?.value) || redis_env_url();
	} catch (error) {
		return { status: 400, ok: false, message: error instanceof Error ? error.message : String(error) };
	}
	if (!url) return { status: 200, ok: false, message: 'No hay URL de Redis para probar.' };
	const password = await current_password(store, String(body.password ?? '').trim());
	const result = await probe_redis(url, password);
	if (password && result.message.includes(password)) {
		return { status: 200, ok: false, message: 'No se pudo conectar con Redis.', url: public_endpoint(url) };
	}
	return { status: 200, ok: result.ok, message: result.message, url: public_endpoint(url) };
}

type Item = Record<string, unknown>;

function items_of(raw: unknown): Item[] {
	const obj = raw && typeof raw === 'object' ? (raw as { data?: unknown; rows?: unknown }) : null;
	const list: unknown[] = Array.isArray(raw)
		? raw
		: Array.isArray(obj?.rows)
			? obj.rows
			: Array.isArray(obj?.data)
				? obj.data
				: [raw];
	return list.filter((item): item is Item => Boolean(item) && typeof item === 'object');
}

class CacheSettingsError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

async function protect_item(store: ImperiumStore, item: Item, id_hint: string): Promise<boolean> {
	const id = String(id_hint || item._id || item.id || '').trim();
	const previous = id ? ((await store.find_id('configuration', id)) as ImperiumDoc | null) : null;
	const was = String(previous?._ref ?? '');
	const next = item._ref === undefined ? was : String(item._ref ?? '');
	if (!REDIS_REFS.has(was) && !REDIS_REFS.has(next)) return false;
	if (previous && was !== next) {
		throw new CacheSettingsError('Este parámetro de Redis no se puede renombrar ni reemplazar.', 400);
	}
	if (next === REDIS_ENABLED_REF && 'value' in item) item.value = is_switch_on(item.value);
	if (next === REDIS_URL_REF && 'value' in item) {
		try {
			item.value = normalize_redis_url(item.value);
		} catch (error) {
			throw new CacheSettingsError(error instanceof Error ? error.message : String(error), 400);
		}
	}
	if ((next === REDIS_TTL_REF || next === REDIS_MAX_REF) && 'value' in item) {
		const n = Number(item.value);
		if (!Number.isFinite(n) || n <= 0) {
			throw new CacheSettingsError('El valor tiene que ser un número mayor que cero.', 400);
		}
		item.value = n;
	}
	if (next === REDIS_PASSWORD_REF && 'value' in item) {
		const sent = String(item.value ?? '');
		if (sent === REDIS_SECRET_MASK) item.value = String(previous?.value ?? '');
		else if (sent.trim()) item.value = encrypt_redis_password(sent.trim());
		else item.value = '';
	}
	return true;
}

export async function prepare_cache_settings_write(
	store: ImperiumStore,
	req: Request,
	actor: ImperiumDoc | null,
	segs: readonly string[],
	json_response: (body: unknown, status: number) => Response,
): Promise<{ req: Request; touched: boolean; denied: Response | null }> {
	const method = req.method.toUpperCase();
	const untouched = { req, touched: false, denied: null };
	if (method === 'GET' || method === 'HEAD') return untouched;
	const refuse = (message: string, status: number) => ({
		req,
		touched: false,
		denied: json_response(fail(message, status, { code: status === 403 ? 'access_denied' : 'validation_error' }).body, status),
	});
	const admin = is_seed_admin(actor) || is_master_request(req);
	if (method === 'DELETE') {
		if (segs[0] !== 'id' || !segs[1]) return untouched;
		const previous = await store.find_id('configuration', segs[1]);
		if (!previous || !REDIS_REFS.has(String(previous._ref ?? ''))) return untouched;
		return admin ? { req, touched: true, denied: null } : refuse('Solo el superadministrador puede cambiar Redis.', 403);
	}
	const writes =
		(method === 'POST' && segs.length === 0) ||
		(method === 'PUT' && (segs.length === 0 || (segs[0] === 'batch' && segs.length === 1))) ||
		(method === 'PATCH' && segs.length === 1);
	if (!writes) return untouched;
	const ctype = req.headers.get('content-type') ?? '';
	const is_json = ctype.includes('json') || !ctype;
	let raw: unknown;
	try {
		raw = is_json ? await req.clone().json() : await read_imperium_body(req.clone());
	} catch {
		return untouched;
	}
	const items = items_of(raw);
	let touched = false;
	let involves = false;
	try {
		for (const [index, item] of items.entries()) {
			const id = method === 'PATCH' && index === 0 ? String(segs[0]) : '';
			const previous_id = String(id || item._id || item.id || '').trim();
			const previous = previous_id ? await store.find_id('configuration', previous_id) : null;
			const mentions = REDIS_REFS.has(String(item._ref ?? '')) || REDIS_REFS.has(String(previous?._ref ?? ''));
			if (!mentions) continue;
			involves = true;
			if (!admin) return refuse('Solo el superadministrador puede cambiar Redis.', 403);
			if (!is_json) return refuse('Redis solo se guarda con un cuerpo JSON.', 415);
			if (await protect_item(store, item, id)) touched = true;
		}
	} catch (error) {
		if (error instanceof CacheSettingsError) return refuse(error.message, error.status);
		throw error;
	}
	if (!involves) return untouched;
	const headers = new Headers(req.headers);
	headers.delete('content-length');
	return { req: new Request(req.url, { method, headers, body: JSON.stringify(raw) }), touched, denied: null };
}

export function mask_redis_password_value(value: unknown, ref: unknown): unknown {
	const is_password = ref === REDIS_PASSWORD_REF || (typeof value === 'string' && value.startsWith(SECRET_PREFIX));
	if (!is_password) return value;
	return String(value ?? '').trim() ? REDIS_SECRET_MASK : '';
}
