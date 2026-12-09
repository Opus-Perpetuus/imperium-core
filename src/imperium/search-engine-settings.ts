/**
 * Meilisearch desde Parámetros (#445). URL y llave viven en dos filas de `configuration`
 * (se ven y se editan en Parámetros del sistema, solo el superadministrador). La llave se guarda
 * cifrada (AES-256-GCM) y nunca vuelve en claro: las respuestas de `configuration` la traen
 * enmascarada y un valor enmascarado al guardar significa «no cambiar».
 * Prioridad: parámetro > MEILI_URL/MEILI_MASTER_KEY del entorno > sin motor (ILIKE de Postgres).
 */
import { read_imperium_body } from './body.ts';
import { deployment_meili_url, is_switch_on, meili_env_key, running_in_docker } from './engine-env.ts';
import { engine_phase } from './engine-phase.ts';
import { fail } from './envelope.ts';
import type { ImperiumDoc } from './envelope.ts';
import { is_seed_admin } from './group-access.ts';
import { SearchEngine } from './search-engine.ts';
import { decrypt_secret, encrypt_secret, generate_engine_secret, SECRET_PREFIX } from './secret-box.ts';
import { is_master_request } from './subject-secret.ts';
import type { ImperiumStore } from './store.ts';

export const SEARCH_URL_REF = 'configuration-search-engine-url';
export const SEARCH_KEY_REF = 'configuration-search-engine-key';
export const SEARCH_ENABLED_REF = 'configuration-search-engine-enabled';
export const SEARCH_SECRET_MASK = '********';

const SEARCH_REFS: ReadonlySet<string> = new Set([SEARCH_URL_REF, SEARCH_KEY_REF, SEARCH_ENABLED_REF]);
const KEY_LABEL = 'imperium-search-engine-key:v1';
const TOKEN_PREFIX = SECRET_PREFIX;

export const SEARCH_ADMIN_ONLY_MESSAGE =
	'Solo el superadministrador puede cambiar el motor de búsqueda (Meilisearch).';

export function can_encrypt_search_key(): boolean {
	return Boolean(String(process.env.SEARCH_ENGINE_SECRET ?? '').trim() || process.env.CORE_SUBJECT_GATEWAY_SECRET);
}

export function encrypt_search_key(plain: string): string {
	return encrypt_secret(plain, KEY_LABEL);
}

/** Vacío si el valor no es un token válido o el secreto cambió: nunca lanza ni devuelve el token. */
export function decrypt_search_key(token: unknown): string {
	return decrypt_secret(token, KEY_LABEL);
}

/** `''` si no hay URL; lanza si no es http(s). Quita las diagonales finales. */
export function normalize_search_url(value: unknown): string {
	const text = String(value ?? '').trim().replace(/^"+|"+$/g, '').trim();
	if (!text) return '';
	let parsed: URL;
	try {
		parsed = new URL(text);
	} catch {
		throw new Error('La URL de Meilisearch no es válida (ejemplo: http://meilisearch:7700).');
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error('La URL de Meilisearch debe empezar con http:// o https://.');
	}
	if (parsed.username || parsed.password) {
		throw new Error('La URL de Meilisearch no debe llevar usuario ni contraseña: la llave va en su propio parámetro.');
	}
	return text.replace(/\/+$/, '');
}

async function search_row(store: ImperiumStore, ref: string): Promise<ImperiumDoc | null> {
	if (!store.has('configuration')) return null;
	return store.find_where('configuration', { _ref: ref }).catch(() => null);
}

/** Lee los parámetros y los aplica al servicio en caliente. Sin URL de parámetro vale el entorno. */
export async function load_search_params(store: ImperiumStore): Promise<void> {
	const enabled_row = await search_row(store, SEARCH_ENABLED_REF);
	const url_row = await search_row(store, SEARCH_URL_REF);
	const key_row = await search_row(store, SEARCH_KEY_REF);
	const enabled =
		enabled_row && enabled_row.is_active !== false ? is_switch_on(enabled_row.value) : null;
	let url = '';
	if (url_row && url_row.is_active !== false) {
		try {
			url = normalize_search_url(url_row.value);
		} catch {
			url = '';
		}
	}
	const key = key_row && key_row.is_active !== false ? decrypt_search_key(key_row.value) : '';
	SearchEngine.apply_params({ url, key, enabled });
}

/** Llave vigente para hablar con el motor. Quien la llame no debe loguearla ni devolverla. */
export async function current_search_secret(store: ImperiumStore): Promise<string> {
	if (!SearchEngine.is_enabled()) return '';
	if (SearchEngine.source() === 'parametro') {
		return decrypt_search_key((await search_row(store, SEARCH_KEY_REF))?.value);
	}
	return meili_env_key();
}

/** `true` si hay llave guardada (para decirlo sin mostrarla). */
export async function search_key_is_set(store: ImperiumStore): Promise<boolean> {
	const row = await search_row(store, SEARCH_KEY_REF);
	return Boolean(row && row.is_active !== false && String(row.value ?? '').trim());
}

function search_seed(ref: string, name: string, description: string, type: string, value: unknown): ImperiumDoc {
	return { _ref: ref, name, description, is_system: true, module_id: 'NA', type, value } as ImperiumDoc;
}

/**
 * Instalación nueva o ya existente: el interruptor queda activo y, si la URL o la
 * llave siguen vacías, apuntan al Meilisearch de este despliegue. No pisa un valor
 * que el superadministrador ya guardó. Si el interruptor está en NO, no rellena.
 * La llave se guarda cifrada; aquí no se escribe en el log.
 */
export async function ensure_search_engine_defaults(store: ImperiumStore): Promise<string[]> {
	if (!store.has('configuration')) return [];
	const filled: string[] = [];
	let enabled = await search_row(store, SEARCH_ENABLED_REF);
	if (!enabled) {
		await store.insert(
			'configuration',
			search_seed(
				SEARCH_ENABLED_REF,
				'Búsqueda · Meilisearch activo',
				'SI: la búsqueda usa Meilisearch. NO: sigue en Postgres. En una instalación nueva queda en SI y, si no hay motor, el núcleo intenta levantarlo.',
				'switch',
				true,
			),
		);
		filled.push(SEARCH_ENABLED_REF);
		enabled = { value: true, is_active: true } as ImperiumDoc;
	}
	if (enabled.is_active !== false && !is_switch_on(enabled.value)) return filled;
	const url = await search_row(store, SEARCH_URL_REF);
	if (!String(url?.value ?? '').trim()) {
		let next = '';
		try {
			next = normalize_search_url(deployment_meili_url());
		} catch {
			next = '';
		}
		if (!next) next = running_in_docker() ? 'http://meilisearch:7700' : 'http://127.0.0.1:7700';
		if (url?._id) await store.update('configuration', String(url._id), { value: next });
		else {
			await store.insert(
				'configuration',
				search_seed(
					SEARCH_URL_REF,
					'Búsqueda · URL de Meilisearch',
					'Dirección del Meilisearch de este despliegue.',
					'text',
					next,
				),
			);
		}
		filled.push(SEARCH_URL_REF);
	}
	const key = await search_row(store, SEARCH_KEY_REF);
	if (!String(key?.value ?? '').trim()) {
		const plain = meili_env_key() || (running_in_docker() ? '' : generate_engine_secret());
		if (plain && can_encrypt_search_key()) {
			try {
				const token = encrypt_search_key(plain);
				if (key?._id) await store.update('configuration', String(key._id), { value: token });
				else {
					await store.insert(
						'configuration',
						search_seed(
							SEARCH_KEY_REF,
							'Búsqueda · Llave de Meilisearch',
							'Llave cifrada del motor. No se vuelve a mostrar.',
							'password',
							token,
						),
					);
				}
				filled.push(SEARCH_KEY_REF);
			} catch (err) {
				console.warn(
					`[search] No se guardó la llave de Meilisearch: ${err instanceof Error ? err.message : 'sin secreto del núcleo'}`,
				);
			}
		}
	}
	return filled;
}

export type SearchStatusInfo = {
	fuente: 'parametro' | 'env' | 'ninguno';
	url: string;
	llave_configurada: boolean;
	fase: 'inactivo' | 'instalando' | 'listo' | 'error';
	motivo: string;
};

export async function search_status_info(store: ImperiumStore): Promise<SearchStatusInfo> {
	const phase = engine_phase('meili');
	const enabled = SearchEngine.is_enabled();
	return {
		fuente: SearchEngine.source(),
		url: SearchEngine.url(),
		llave_configurada: (await search_key_is_set(store)) || Boolean(meili_env_key()),
		fase: enabled ? phase.fase : 'inactivo',
		motivo: enabled ? phase.motivo : '',
	};
}

/** «Probar conexión»: con lo que mande el formulario y, para lo que falte, lo guardado. */
export async function test_search_connection(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	body: { url?: unknown; key?: unknown },
) {
	if (!is_seed_admin(actor)) {
		return { status: 403, ok: false, message: SEARCH_ADMIN_ONLY_MESSAGE };
	}
	let url = '';
	try {
		const sent = String(body.url ?? '').trim();
		url = sent
			? normalize_search_url(sent)
			: normalize_search_url((await search_row(store, SEARCH_URL_REF))?.value) || SearchEngine.url();
	} catch (error) {
		return { status: 400, ok: false, message: error instanceof Error ? error.message : String(error) };
	}
	const sent_key = String(body.key ?? '').trim();
	let key = sent_key && sent_key !== SEARCH_SECRET_MASK ? sent_key : '';
	if (!key) {
		const stored = decrypt_search_key((await search_row(store, SEARCH_KEY_REF))?.value);
		key = stored || (SearchEngine.source() === 'env' ? meili_env_key() : '');
	}
	return { status: 200, ...(await SearchEngine.test_connection(url, key)) };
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

class SearchSettingsError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/** Valida y deja listo para guardar un cambio a una de las dos filas. Muta `item`. */
async function protect_item(store: ImperiumStore, item: Item, id_hint: string): Promise<boolean> {
	const id = String(id_hint || item._id || item.id || '').trim();
	const previous = id ? ((await store.find_id('configuration', id)) as ImperiumDoc | null) : null;
	const was = String(previous?._ref ?? '');
	const next = item._ref === undefined ? was : String(item._ref ?? '');
	if (!SEARCH_REFS.has(was) && !SEARCH_REFS.has(next)) return false;
	if (previous && was !== next) {
		throw new SearchSettingsError('Este parámetro del motor de búsqueda no se puede renombrar ni reemplazar.', 400);
	}
	if (next === SEARCH_ENABLED_REF && 'value' in item) {
		item.value = is_switch_on(item.value);
	}
	if (next === SEARCH_URL_REF && 'value' in item) {
		try {
			item.value = normalize_search_url(item.value);
		} catch (error) {
			throw new SearchSettingsError(error instanceof Error ? error.message : String(error), 400);
		}
	}
	if (next === SEARCH_KEY_REF && 'value' in item) {
		const sent = String(item.value ?? '');
		if (sent === SEARCH_SECRET_MASK) {
			item.value = String(previous?.value ?? '');
		} else if (sent.trim()) {
			if (!can_encrypt_search_key()) {
				throw new SearchSettingsError(
					'Falta CORE_SUBJECT_GATEWAY_SECRET (o SEARCH_ENGINE_SECRET) en el núcleo para guardar la llave cifrada.',
					409,
				);
			}
			item.value = encrypt_search_key(sent.trim());
		} else {
			item.value = '';
		}
	}
	return true;
}

export type PreparedConfigWrite = { req: Request; touched: boolean; denied: Response | null };

/**
 * Antes de que `configuration` guarde: solo el superadministrador toca las dos filas, la URL se
 * valida y la llave se cifra. Cualquier otro cuerpo pasa intacto. Con un cuerpo que no es JSON y
 * toca estas filas, se rechaza (no se puede cifrar lo que no se puede leer).
 */
export async function prepare_search_settings_write(
	store: ImperiumStore,
	req: Request,
	actor: ImperiumDoc | null,
	segs: readonly string[],
	json_response: (body: unknown, status: number) => Response,
): Promise<PreparedConfigWrite> {
	const method = req.method.toUpperCase();
	const untouched: PreparedConfigWrite = { req, touched: false, denied: null };
	if (method === 'GET' || method === 'HEAD') return untouched;
	const refuse = (message: string, status: number): PreparedConfigWrite => ({
		req,
		touched: false,
		denied: json_response(fail(message, status, { code: status === 403 ? 'access_denied' : 'validation_error' }).body, status),
	});
	const admin = is_seed_admin(actor) || is_master_request(req);
	if (method === 'DELETE') {
		if (segs[0] !== 'id' || !segs[1]) return untouched;
		const previous = await store.find_id('configuration', segs[1]);
		if (!previous || !SEARCH_REFS.has(String(previous._ref ?? ''))) return untouched;
		return admin ? { req, touched: true, denied: null } : refuse(SEARCH_ADMIN_ONLY_MESSAGE, 403);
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
	const ids = items.map((item, index) => (method === 'PATCH' && index === 0 ? String(segs[0]) : ''));
	let touched = false;
	let involves = false;
	try {
		for (const [index, item] of items.entries()) {
			const id = ids[index] ?? '';
			const previous_id = String(id || item._id || item.id || '').trim();
			const previous = previous_id ? await store.find_id('configuration', previous_id) : null;
			const mentions =
				SEARCH_REFS.has(String(item._ref ?? '')) || SEARCH_REFS.has(String(previous?._ref ?? ''));
			if (!mentions) continue;
			involves = true;
			if (!admin) return refuse(SEARCH_ADMIN_ONLY_MESSAGE, 403);
			if (!is_json) return refuse('El motor de búsqueda solo se guarda con un cuerpo JSON.', 415);
			if (await protect_item(store, item, id)) touched = true;
		}
	} catch (error) {
		if (error instanceof SearchSettingsError) return refuse(error.message, error.status);
		throw error;
	}
	if (!involves) return untouched;
	const headers = new Headers(req.headers);
	headers.delete('content-length');
	return {
		req: new Request(req.url, { method, headers, body: JSON.stringify(raw) }),
		touched,
		denied: null,
	};
}

function mask_deep(node: unknown): boolean {
	let changed = false;
	if (Array.isArray(node)) {
		for (const child of node) changed = mask_deep(child) || changed;
		return changed;
	}
	if (!node || typeof node !== 'object') return false;
	const row = node as Record<string, unknown>;
	// Las listas proyectadas no traen `_ref`: también se reconoce por el token cifrado.
	const is_key_row =
		row._ref === SEARCH_KEY_REF ||
		row.ref === SEARCH_KEY_REF ||
		(typeof row.value === 'string' && row.value.startsWith(TOKEN_PREFIX));
	if (is_key_row && 'value' in row) {
		const next = String(row.value ?? '').trim() ? SEARCH_SECRET_MASK : '';
		if (row.value !== next) {
			row.value = next;
			changed = true;
		}
	}
	for (const child of Object.values(row)) {
		if (child && typeof child === 'object') changed = mask_deep(child) || changed;
	}
	return changed;
}

/** La llave guardada nunca sale de `configuration` (ni cifrada): se devuelve enmascarada. */
export async function mask_search_key_response(res: Response): Promise<Response> {
	const ctype = res.headers.get('content-type') ?? '';
	if (!ctype.includes('json')) return res;
	const text = await res.text();
	const rebuild = (body: string) => {
		const headers = new Headers(res.headers);
		headers.delete('content-length');
		return new Response(body, { status: res.status, statusText: res.statusText, headers });
	};
	if (!text.includes(SEARCH_KEY_REF) && !text.includes(TOKEN_PREFIX)) return rebuild(text);
	try {
		const parsed = JSON.parse(text);
		return rebuild(mask_deep(parsed) ? JSON.stringify(parsed) : text);
	} catch {
		return rebuild(text);
	}
}
