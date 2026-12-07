/**
 * Texto de búsqueda completo de un registro (#396): sus campos y los de lo que
 * referencia, con recursión limitada. Genérico: las referencias salen del libro
 * de referencias del núcleo (campo → modelo), no de código por modelo.
 *
 * Vive en la columna `search_all` (TEXT + GIN de trigramas) que crea el botón
 * «Reindexar todo»: una BD de versiones anteriores no necesita migración, y
 * mientras una tabla no tenga la columna todo sigue igual. El `search_field`
 * que escribe cada dominio no se toca.
 */
import { is_chat_private_resource } from './chat-access.ts';
import type { ImperiumDoc } from './envelope.ts';
import { fold_search_text } from './list-search.ts';

export const SEARCH_ALL_COLUMN = 'search_all';

/** Profundidad de referencias por defecto (pedido → cliente → su lista de precios). */
export const SEARCH_ALL_DEFAULT_DEPTH = 2;
export const SEARCH_ALL_MAX_DEPTH = 3;
/** Tope por registro referenciado y por registro completo: el texto no crece sin control. */
export const SEARCH_ALL_MAX_REF_CHARS = 400;
export const SEARCH_ALL_MAX_CHARS = 4000;
/** Un texto más largo (notas, HTML, plantillas) no es dato de búsqueda. */
const MAX_VALUE_CHARS = 500;
/** Anidado de objetos/arreglos que se recorre dentro de un mismo registro. */
const MAX_NESTING = 2;
/** Textos de referencias en caché por corrida; al pasarlo se vacía (memoria estable). */
export const SEARCH_ALL_CACHE_LIMIT = 20_000;
const LOAD_CHUNK = 500;

/** Recursos técnicos que nunca entran: bitácoras e historial crecen sin fin y no se abren como registro. */
const SEARCH_ALL_SKIP = new Set([
	'document-change-history',
	'debug-log',
	'debug-request-log',
	'postgres-table-tracker',
	'user-session',
	'mcp-user-token',
	'cli-user-token',
	'font-awesome-icon-catalog',
]);

const TECHNICAL_KEYS = new Set([
	'search_field',
	/* `ref` es interno («user-menu-management-0»): hacía que «ana» trajera a admin (#179). */
	'ref',
	SEARCH_ALL_COLUMN,
	'id',
	'_id',
	'__v',
	'created_at',
	'updated_at',
	'createdAt',
	'updatedAt',
	'deleted_at',
	'deletedAt',
	'created_by',
	'updated_by',
	'createdBy',
	'updatedBy',
	'is_active',
	'feature_map_test',
	'custom_data',
]);

/** Partes de un nombre de campo que delatan un secreto (password, api_key, pin_hash, accessToken…). */
const SENSITIVE_PARTS = new Set([
	'password',
	'passwd',
	'contrasena',
	'hash',
	'token',
	'secret',
	'secreto',
	'pin',
	'nip',
	'otp',
	'totp',
	'salt',
	'apikey',
	'credential',
	'credentials',
	'credencial',
	'private',
	'cvv',
	'signature',
	'firma',
	'cer',
	'certificado',
	'llave',
]);

export function is_sensitive_key(key: string): boolean {
	const parts = key
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
	if (parts.some((part) => SENSITIVE_PARTS.has(part))) return true;
	const joined = parts.join('');
	return joined.includes('password') || joined.includes('apikey') || joined.includes('secret');
}

const HEX_ID = /^[a-f0-9]{24}$/i;
const UUID = /^[a-f0-9]{8}-?[a-f0-9]{4}-?[a-f0-9]{4}-?[a-f0-9]{4}-?[a-f0-9]{12}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const BLOB_LIKE = /^[A-Za-z0-9+/=_-]{64,}$/;

/** Ids, marcas de tiempo, enlaces, archivos y textos largos no ayudan a encontrar un registro. */
export function is_noise_value(text: string): boolean {
	if (!text) return true;
	if (text.length > MAX_VALUE_CHARS) return true;
	if (HEX_ID.test(text) || UUID.test(text) || ISO_DATE.test(text)) return true;
	if (/^(https?:|data:|blob:|file:)/i.test(text)) return true;
	if (/<\/?[a-z][^>]*>/i.test(text)) return true;
	return BLOB_LIKE.test(text);
}

class WordSet {
	private seen = new Set<string>();
	private parts: string[] = [];
	private length = 0;
	constructor(private readonly max_chars: number) {}
	get full() {
		return this.length >= this.max_chars;
	}
	add(text: string) {
		for (const word of text.split(/\s+/)) {
			if (!word || this.full) continue;
			const key = fold_search_text(word);
			if (this.seen.has(key)) continue;
			this.seen.add(key);
			this.parts.push(word);
			this.length += word.length + 1;
		}
	}
	text() {
		return this.parts.join(' ').slice(0, this.max_chars).trim();
	}
}

function add_value(out: WordSet, value: unknown, nesting: number) {
	if (value == null || out.full) return;
	if (typeof value === 'string') {
		const text = value.trim();
		if (!is_noise_value(text)) out.add(text.replace(/\s+/g, ' '));
		return;
	}
	if (typeof value === 'number') {
		if (Number.isFinite(value)) out.add(String(value));
		return;
	}
	if (typeof value !== 'object' || nesting >= MAX_NESTING) return;
	if (Array.isArray(value)) {
		for (const entry of value.slice(0, 50)) add_value(out, entry, nesting + 1);
		return;
	}
	add_object(out, value as Record<string, unknown>, nesting + 1);
}

function add_object(out: WordSet, obj: Record<string, unknown>, nesting: number) {
	for (const [key, value] of Object.entries(obj)) {
		if (out.full) return;
		if (key.startsWith('_') || TECHNICAL_KEYS.has(key) || is_sensitive_key(key)) continue;
		if (key === 'payload') {
			if (value && typeof value === 'object' && !Array.isArray(value)) {
				add_object(out, value as Record<string, unknown>, nesting);
			}
			continue;
		}
		add_value(out, value, nesting);
	}
}

/** Los campos propios del registro como texto: nombre primero, sin secretos ni ruido. */
export function own_search_text(doc: ImperiumDoc, max_chars = SEARCH_ALL_MAX_CHARS): string {
	const out = new WordSet(max_chars);
	for (const key of ['name', 'folio', 'codigo', 'code', 'description']) {
		add_value(out, doc[key], MAX_NESTING);
	}
	add_object(out, doc as Record<string, unknown>, 0);
	return out.text();
}

/** `SEARCH_REF_DEPTH` o `?profundidad=`: entero de 0 a 3, por defecto 2. */
export function search_all_depth(raw?: unknown): number {
	const text = String(raw ?? '').trim();
	const fallback = String(process.env.SEARCH_REF_DEPTH ?? '').trim();
	const value = Number.parseInt(text || fallback, 10);
	if (!Number.isFinite(value)) return SEARCH_ALL_DEFAULT_DEPTH;
	return Math.min(Math.max(value, 0), SEARCH_ALL_MAX_DEPTH);
}

export function search_all_applies(resource: string): boolean {
	return !SEARCH_ALL_SKIP.has(resource) && !is_chat_private_resource(resource);
}

function ref_id(value: unknown): string {
	if (value == null) return '';
	if (typeof value === 'string') return value.trim();
	if (typeof value === 'number') return String(value);
	if (typeof value === 'object' && !Array.isArray(value)) {
		const obj = value as Record<string, unknown>;
		return ref_id(obj._id ?? obj.id ?? '');
	}
	return '';
}

/** Ids en `path` (`contacto`, `articulos.product`), en columna, payload, arreglo o JSON en texto. */
export function ref_ids_at(value: unknown, path: string[]): string[] {
	if (typeof value === 'string') {
		const text = value.trim();
		if (text.startsWith('[') || text.startsWith('{')) {
			try {
				return ref_ids_at(JSON.parse(text), path);
			} catch {
				/* id suelto */
			}
		}
	}
	if (Array.isArray(value)) return value.slice(0, 200).flatMap((entry) => ref_ids_at(entry, path));
	if (!path.length) {
		const id = ref_id(value);
		return id ? [id] : [];
	}
	if (value == null || typeof value !== 'object') return [];
	return ref_ids_at((value as Record<string, unknown>)[path[0]!], path.slice(1));
}

function doc_ref_ids(doc: ImperiumDoc, field: string): string[] {
	const path = field.split('.');
	const direct = ref_ids_at(doc, path);
	if (direct.length) return direct;
	const payload = doc.payload;
	return payload && typeof payload === 'object' ? ref_ids_at(payload, path) : [];
}

/** Lo que el armado necesita del almacén: refs por recurso y carga de documentos por id. */
export type SearchAllSource = {
	/** Campo (con ruta anidada) → recurso destino. Solo destinos con tabla. */
	refs_of: (resource: string) => Array<{ field: string; target: string }>;
	load: (resource: string, ids: string[]) => Promise<ImperiumDoc[]>;
};

export type SearchAllBuilder = {
	/** `search_all` de cada documento (por id), en lote. */
	build: (resource: string, docs: ImperiumDoc[]) => Promise<Map<string, string>>;
	cache_size: () => number;
};

/**
 * Arma `search_all` por lotes: por cada nivel junta los ids de todos los
 * documentos y carga cada recurso destino en una consulta (en tramos de 500).
 * Los ciclos (contacto ↔ usuario) se cortan por la profundidad, el tope de
 * caracteres y porque nunca se incluye el propio registro raíz.
 */
export function search_all_builder(
	source: SearchAllSource,
	opts: { depth?: number; max_chars?: number; max_ref_chars?: number; cache_limit?: number } = {},
): SearchAllBuilder {
	const depth = Math.min(Math.max(opts.depth ?? SEARCH_ALL_DEFAULT_DEPTH, 0), SEARCH_ALL_MAX_DEPTH);
	const max_chars = opts.max_chars ?? SEARCH_ALL_MAX_CHARS;
	const max_ref_chars = opts.max_ref_chars ?? SEARCH_ALL_MAX_REF_CHARS;
	const cache_limit = opts.cache_limit ?? SEARCH_ALL_CACHE_LIMIT;
	/** `nivel|recurso|id` → texto del referenciado con `nivel` niveles más de referencias. */
	const cache = new Map<string, string>();

	const remember = (key: string, text: string) => {
		if (cache.size >= cache_limit) cache.clear();
		cache.set(key, text);
	};

	async function texts_for(
		resource: string,
		docs: ImperiumDoc[],
		levels: number,
		cap: number,
		exclude: Set<string>,
	): Promise<Map<string, string>> {
		const refs = levels > 0 ? source.refs_of(resource) : [];
		const wanted = new Map<string, Set<string>>();
		for (const doc of docs) {
			for (const { field, target } of refs) {
				for (const id of doc_ref_ids(doc, field)) {
					if (exclude.has(`${target}|${id}`)) continue;
					if (!wanted.has(target)) wanted.set(target, new Set());
					wanted.get(target)!.add(id);
				}
			}
		}
		const ref_text = new Map<string, string>();
		for (const [target, ids] of wanted) {
			const missing: string[] = [];
			for (const id of ids) {
				const hit = cache.get(`${levels - 1}|${target}|${id}`);
				if (hit !== undefined) ref_text.set(`${target}|${id}`, hit);
				else missing.push(id);
			}
			for (let i = 0; i < missing.length; i += LOAD_CHUNK) {
				const chunk = missing.slice(i, i + LOAD_CHUNK);
				let loaded: ImperiumDoc[] = [];
				try {
					loaded = await source.load(target, chunk);
				} catch {
					loaded = [];
				}
				const texts = await texts_for(target, loaded, levels - 1, max_ref_chars, exclude);
				for (const id of chunk) {
					const text = texts.get(id) ?? '';
					remember(`${levels - 1}|${target}|${id}`, text);
					ref_text.set(`${target}|${id}`, text);
				}
			}
		}
		const out = new Map<string, string>();
		for (const doc of docs) {
			const id = String(doc._id ?? doc.id ?? '');
			if (!id) continue;
			const words = new WordSet(cap);
			words.add(own_search_text(doc, cap));
			for (const { field, target } of refs) {
				for (const ref of doc_ref_ids(doc, field)) {
					const text = ref_text.get(`${target}|${ref}`);
					if (text) words.add(text);
				}
			}
			out.set(id, words.text());
		}
		return out;
	}

	return {
		async build(resource, docs) {
			if (!docs.length || !search_all_applies(resource)) return new Map();
			const roots = new Set(docs.map((doc) => `${resource}|${String(doc._id ?? doc.id ?? '')}`));
			return texts_for(resource, docs, depth, max_chars, roots);
		},
		cache_size: () => cache.size,
	};
}
