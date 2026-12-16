import {
	coronium_fa_names,
	CORONIUM_ICON_INFO,
	CORONIUM_ICON_NAMES,
	resolve_coronium_icon,
} from '@opus-perpetuus/imperium-core-kit';
import { icon_search_terms_es } from './font-awesome-icon-search-es.ts';

/**
 * #501 fase 2b: el núcleo habla Coronium. Los datos guardados como `fas fa-x`
 * (menús, estatus, listas de opciones) no se migran a mano: se resuelven aquí
 * con la tabla de equivalencias del kit.
 */

/** Cualquier referencia (Coronium, NOX o clase Font Awesome vieja) → nombre Coronium; si no se conoce, igual. */
export function to_coronium_icon(ref: unknown): string {
	const raw = typeof ref === 'string' ? ref.trim() : '';
	if (!raw) return '';
	return resolve_coronium_icon(raw) ?? raw;
}

export type CoroniumCatalogEntry = {
	slug: string;
	name: string;
	/** Nombre Coronium (lo que se guarda y se pinta con `<coronium-icon>`). */
	icon: string;
	search_terms: string[];
	search_field: string;
};

const plain = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

let cache: CoroniumCatalogEntry[] | null = null;

/** Catálogo Coronium con términos en español (con y sin acento) y en inglés. */
export function coronium_icon_catalog(): readonly CoroniumCatalogEntry[] {
	if (cache) return cache;
	const fa = coronium_fa_names();
	cache = CORONIUM_ICON_NAMES.map((name) => {
		const info = CORONIUM_ICON_INFO[name];
		const fa_names = fa[name] ?? [];
		const terms = new Set<string>([...(info?.en ?? []), ...(info?.es ?? [])]);
		for (const token of [name, ...fa_names]) {
			for (const es of icon_search_terms_es(token)) terms.add(es);
		}
		for (const f of fa_names) terms.add(f.replace(/-/g, ' '));
		const search_terms = [...terms];
		return {
			slug: name,
			name: name.replace(/-/g, ' '),
			icon: name,
			search_terms,
			search_field: plain([name, name.replace(/-/g, ' '), ...search_terms].join(' ')),
		};
	});
	return cache;
}

/** Búsqueda por palabras (todas deben aparecer), sin acentos; el nombre exacto y el que empieza igual van primero. */
export function search_coronium_icons(q: string, take = 60): CoroniumCatalogEntry[] {
	const words = plain(q).split(/\s+/).filter(Boolean);
	const all = coronium_icon_catalog();
	if (!words.length) return all.slice(0, take);
	const joined = words.join('-');
	const scored: Array<[number, CoroniumCatalogEntry]> = [];
	for (const e of all) {
		if (!words.every((w) => e.search_field.includes(w))) continue;
		const rank = e.slug === joined ? 0 : e.slug.startsWith(words[0]!) ? 1 : e.slug.includes(words[0]!) ? 2 : 3;
		scored.push([rank, e]);
	}
	return scored
		.sort((a, b) => a[0] - b[0] || a[1].slug.length - b[1].slug.length || a[1].slug.localeCompare(b[1].slug))
		.slice(0, take)
		.map(([, e]) => e);
}
