/**
 * Módulos del catálogo. Reemplazan a la tabla `module_management`, que se
 * retiró (PR #838): un módulo es un recurso del catálogo de una app
 * instalada. Su `_id` es el `model_id` (p. ej. «Contacto»), que es lo que
 * guardan configuración, campos personalizados, opciones y reportes.
 * `GET /catalog-modules` alimenta los selectores de módulo del frontend.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ok } from './envelope.ts';
import { model_id_for_resource } from './state-fields.ts';
import type { ImperiumStore } from './store.ts';

export type CatalogModule = {
	_id: string;
	model_id: string;
	module_name: string;
	name: string;
	description: string;
	subject: string;
	is_enable: true;
	is_active: true;
};

type CatalogStore = Pick<ImperiumStore, 'has'> &
	Partial<Pick<ImperiumStore, 'all_locs' | 'is_resource_installed'>>;

let model_by_resource: Map<string, string> | null = null;

/** Nombre de modelo (PascalCase) de un recurso, según `refs.json`. */
export function model_for_resource(resource: string): string {
	if (!model_by_resource) {
		model_by_resource = new Map();
		try {
			const refs = JSON.parse(readFileSync(join(import.meta.dir, 'refs.json'), 'utf8')) as {
				models?: Record<string, string>;
			};
			for (const [model, target] of Object.entries(refs.models ?? {})) {
				if (!/^[A-Z]/.test(model) || model_by_resource.has(target)) continue;
				model_by_resource.set(target, model);
			}
		} catch {
			/* sin refs.json queda la regla de `model_id_for_resource` */
		}
	}
	return model_by_resource.get(resource) ?? model_id_for_resource(resource);
}

/** Módulos de las apps instaladas, ordenados por nombre. */
export function catalog_modules(store: CatalogStore): CatalogModule[] {
	const seen = new Set<string>();
	const out: CatalogModule[] = [];
	for (const loc of store.all_locs ?? []) {
		if (seen.has(loc.resource)) continue;
		seen.add(loc.resource);
		if (!store.has(loc.resource)) continue;
		if (store.is_resource_installed && !store.is_resource_installed(loc.resource)) continue;
		const model_id = model_for_resource(loc.resource);
		out.push({
			_id: model_id,
			model_id,
			module_name: loc.resource,
			name: loc.name || model_id,
			description: '',
			subject: loc.slug,
			is_enable: true,
			is_active: true,
		});
	}
	out.sort((a, b) => a.name.localeCompare(b.name, 'es'));
	// Dos recursos pueden dar el mismo modelo: el `_id` (model_id) no se repite.
	const ids = new Set<string>();
	return out.filter((mod) => !ids.has(mod.model_id) && Boolean(ids.add(mod.model_id)));
}

const norm = (value: unknown) => String(value ?? '').trim().toLowerCase();

/** Busca por `_id`/`model_id`, `module_name` o nombre (sin mayúsculas). */
export function find_catalog_module(store: CatalogStore, ident: unknown): CatalogModule | null {
	const wanted = norm(ident);
	if (!wanted) return null;
	const modules = catalog_modules(store);
	return (
		modules.find((mod) => norm(mod.model_id) === wanted) ??
		modules.find((mod) => norm(mod.module_name) === wanted) ??
		modules.find((mod) => norm(mod.name) === wanted) ??
		null
	);
}

function non_negative(raw: string | null, fallback: number): number {
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** `GET /catalog-modules[?termino=&desde=&limite=]` y `GET /catalog-modules/:id`. */
export function catalog_modules_response(store: CatalogStore, url: URL, id: string) {
	if (id) {
		const hit = find_catalog_module(store, decodeURIComponent(id));
		return hit
			? { status: 200, body: ok([hit], 'Módulo encontrado.') }
			: { status: 404, body: { ...ok([], 'No se encontró el módulo.'), error: 'not_found' } };
	}
	const term = norm(url.searchParams.get('termino'));
	const rows = catalog_modules(store).filter(
		(mod) =>
			!term ||
			[mod.name, mod.model_id, mod.module_name].some((value) => norm(value).includes(term)),
	);
	const desde = non_negative(url.searchParams.get('desde'), 0);
	const limite = non_negative(url.searchParams.get('limite'), rows.length);
	const page = limite > 0 ? rows.slice(desde, desde + limite) : rows.slice(desde);
	return { status: 200, body: ok(page, 'Módulos del catálogo.', rows.length) };
}
