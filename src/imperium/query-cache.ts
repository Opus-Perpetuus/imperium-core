/**
 * Caché de consultas que sí cuestan (permisos, listas grandes, reportes,
 * catálogos). Una escritura sube la generación de esa colección: la siguiente
 * lectura no ve el dato viejo. No se usa para un registro por id.
 */
import { ImperiumCache } from './cache-service.ts';

const PERMISOS = new Set(['user', 'access-rights', 'menu-management', 'user-group']);
const REPORTE = new Set(['pos-tickets', 'products']);
const CATALOGO = new Set(['configuration', 'general-option-list-control']);
const TABLERO = new Set(['pedidos', 'pedido']);

const generation = new Map<string, number>();

export function namespaces_for(resource: string): string[] {
	const names = [`fv:${resource}`];
	if (PERMISOS.has(resource)) names.push('permisos');
	if (REPORTE.has(resource)) names.push('reporte-ventas');
	if (CATALOGO.has(resource)) names.push('catalogo-opciones');
	if (TABLERO.has(resource)) names.push('tablero-pedidos');
	return names;
}

export function invalidate_namespace(ns: string): void {
	generation.set(ns, (generation.get(ns) ?? 0) + 1);
}

export function invalidate_resource(resource: string): void {
	for (const ns of namespaces_for(resource)) invalidate_namespace(ns);
}

export async function cached_query<T>(
	ns: string,
	key: string,
	fn: () => Promise<T> | T,
	ttl?: number,
): Promise<T> {
	const gen = generation.get(ns) ?? 0;
	const full = `${ns}:${gen}:${key}`;
	const hit = await ImperiumCache.get<{ v: T }>(full);
	if (hit && typeof hit === 'object' && 'v' in hit) return hit.v;
	const value = await fn();
	await ImperiumCache.set(full, { v: value }, ttl ?? ImperiumCache.ttl());
	return value;
}
