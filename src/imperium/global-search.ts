/**
 * Buscador global del menú (#395): busca un texto en todos los modelos que el
 * usuario puede abrir y agrupa por modelo. Genérico: no hay código por modelo.
 *
 * Por cada modelo pedido usa la misma búsqueda de su lista (Meilisearch si está
 * activo; si no, ILIKE con trigramas sobre name/search_field/search_all…), el
 * mismo permiso de lectura y las mismas reglas de registro (incluido «el
 * vendedor solo ve sus clientes»). Concurrencia limitada y plazo total: si se
 * vence, regresa lo que alcanzó con `parcial: true`.
 */
import { assert_http_access, build_access } from './auth.ts';
import { is_chat_private_resource } from './chat-access.ts';
import { record_rule_scope } from './crud.ts';
import { ok, type ImperiumDoc } from './envelope.ts';
import { fold_search_text } from './list-search.ts';
import { search_all_applies } from './search-all.ts';
import type { ImperiumStore } from './store.ts';

export const GLOBAL_SEARCH_PATH = '/global-search';
export const GLOBAL_SEARCH_MIN_CHARS = 2;
export const GLOBAL_SEARCH_DEFAULT_LIMIT = 5;
export const GLOBAL_SEARCH_MAX_LIMIT = 20;
export const GLOBAL_SEARCH_MAX_MODELS = 120;
export const GLOBAL_SEARCH_CONCURRENCY = 4;
export const GLOBAL_SEARCH_DEADLINE_MS = 2500;

export type GlobalSearchItem = { id: string; name: string; snippet: string };
export type GlobalSearchGroup = { model: string; resource: string; items: GlobalSearchItem[] };
export type GlobalSearchResult = {
	termino: string;
	grupos: GlobalSearchGroup[];
	/** Modelos que no se alcanzaron a consultar dentro del plazo. */
	parcial: boolean;
	consultados: number;
	omitidos_sin_permiso: number;
	ms: number;
};

type Store = Pick<
	ImperiumStore,
	'has' | 'resource_for_model' | 'is_resource_installed' | 'find_many' | 'available_mongoose_models'
>;

export type GlobalSearchDeps = {
	can_read: (resource: string) => Promise<boolean>;
	scope: (resource: string) => Promise<Record<string, unknown> | null>;
	now?: () => number;
};

const LABEL_KEYS = ['name', 'folio', 'nombre', 'title', 'titulo', 'codigo', 'code', 'email', 'description'];

function text_of(value: unknown): string {
	if (typeof value === 'string') return value.trim();
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	return '';
}

export function record_label(doc: ImperiumDoc): string {
	const payload = (doc.payload && typeof doc.payload === 'object' ? doc.payload : {}) as ImperiumDoc;
	for (const key of LABEL_KEYS) {
		const text = text_of(doc[key]) || text_of(payload[key]);
		if (text) return text.slice(0, 120);
	}
	return String(doc._id ?? '');
}

/** Un trozo (≤90 caracteres) del texto indexado alrededor del término, para saber por qué salió. */
export function record_snippet(doc: ImperiumDoc, term: string): string {
	const sources = [text_of(doc.search_field), text_of(doc.description)].filter(Boolean);
	const needle = fold_search_text(term);
	for (const source of sources) {
		const at = fold_search_text(source).indexOf(needle);
		if (at < 0) continue;
		const start = Math.max(0, at - 30);
		const piece = source.slice(start, start + 90).trim();
		return `${start > 0 ? '…' : ''}${piece}${start + 90 < source.length ? '…' : ''}`;
	}
	return '';
}

function wanted_models(store: Store, raw: string | null): string[] {
	const list = String(raw ?? '')
		.split(',')
		.map((model) => model.trim())
		.filter(Boolean);
	const models = list.length ? list : store.available_mongoose_models().map((m) => m.model_name);
	return [...new Set(models)].slice(0, GLOBAL_SEARCH_MAX_MODELS);
}

/** Recurso buscable de un modelo (o recurso), o null si no aplica. */
export function global_search_resource(store: Store, model: string): string | null {
	const resource = store.resource_for_model(model) ?? (store.has(model) ? model : null);
	if (!resource || !store.has(resource)) return null;
	if (is_chat_private_resource(resource) || !search_all_applies(resource)) return null;
	if (!store.is_resource_installed(resource)) return null;
	return resource;
}

export async function run_global_search(
	store: Store,
	params: { q: string; models?: string | null; limite?: string | null },
	deps: GlobalSearchDeps,
): Promise<GlobalSearchResult> {
	const now = deps.now ?? (() => Date.now());
	const started = now();
	const term = params.q.trim().replace(/\s+/g, ' ').slice(0, 80);
	const limit = Math.min(
		Math.max(Number.parseInt(String(params.limite ?? ''), 10) || GLOBAL_SEARCH_DEFAULT_LIMIT, 1),
		GLOBAL_SEARCH_MAX_LIMIT,
	);
	const result: GlobalSearchResult = {
		termino: term,
		grupos: [],
		parcial: false,
		consultados: 0,
		omitidos_sin_permiso: 0,
		ms: 0,
	};
	if (term.length < GLOBAL_SEARCH_MIN_CHARS) return result;
	const targets: Array<{ model: string; resource: string }> = [];
	const seen = new Set<string>();
	for (const model of wanted_models(store, params.models ?? null)) {
		const resource = global_search_resource(store, model);
		if (!resource || seen.has(resource)) continue;
		seen.add(resource);
		targets.push({ model, resource });
	}
	const groups = new Map<string, GlobalSearchGroup>();
	let next = 0;
	const deadline = started + GLOBAL_SEARCH_DEADLINE_MS;
	const worker = async () => {
		while (next < targets.length) {
			if (now() >= deadline) {
				result.parcial = true;
				return;
			}
			const target = targets[next++]!;
			try {
				if (!(await deps.can_read(target.resource))) {
					result.omitidos_sin_permiso += 1;
					continue;
				}
				const mongo_match = await deps.scope(target.resource);
				const { rows } = await store.find_many(target.resource, {
					q: term,
					take: limit,
					skip_total: true,
					populate: false,
					mongo_match,
				});
				result.consultados += 1;
				if (!rows.length) continue;
				groups.set(target.resource, {
					model: target.model,
					resource: target.resource,
					items: rows.slice(0, limit).map((doc) => ({
						id: String(doc._id ?? ''),
						name: record_label(doc),
						snippet: record_snippet(doc, term),
					})),
				});
			} catch {
				/* tabla ausente o modelo roto: no tumba la búsqueda de los demás */
			}
		}
	};
	const pool = Array.from({ length: Math.min(GLOBAL_SEARCH_CONCURRENCY, targets.length) }, worker);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			result.parcial = result.parcial || next < targets.length || result.consultados < next;
			resolve();
		}, Math.max(0, deadline - now()) + 50);
	});
	await Promise.race([Promise.all(pool).then(() => undefined), timeout]);
	clearTimeout(timer);
	// Orden estable: el del menú (como llegaron los modelos).
	result.grupos = targets.map((t) => groups.get(t.resource)).filter((g): g is GlobalSearchGroup => Boolean(g));
	result.ms = now() - started;
	return result;
}

/** `GET /global-search?q=&models=A,B&limite=5`: solo con sesión; cada modelo revisa su permiso. */
export async function global_search_http(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	url: URL,
): Promise<Response> {
	if (!actor) {
		return Response.json({ message: 'No estás autenticado', error: 'No estás autenticado' }, { status: 401 });
	}
	const access = await build_access(store, actor);
	const found = await run_global_search(
		store,
		{
			q: url.searchParams.get('q') ?? url.searchParams.get('termino') ?? '',
			models: url.searchParams.get('models'),
			limite: url.searchParams.get('limite'),
		},
		{
			can_read: async (resource) => {
				try {
					await assert_http_access(store, actor, resource, 'GET', { access });
					return true;
				} catch {
					return false;
				}
			},
			scope: async (resource) => (await record_rule_scope(store, actor, resource, 'GET')).match,
		},
	);
	const total = found.grupos.reduce((sum, group) => sum + group.items.length, 0);
	return Response.json(
		ok([found], found.parcial ? `${total} resultado(s) (parcial: se acabó el tiempo)` : `${total} resultado(s)`, total),
	);
}
