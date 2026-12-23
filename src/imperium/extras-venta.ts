/**
 * Extras en venta (garantía extendida, mantenimiento…): catálogo que el POS y
 * el pedido ofrecen al elegir un producto. Son opcionales: un ticket o pedido
 * sin `extras` en sus líneas se guarda igual que siempre.
 */
import { as_object, type ImperiumDoc } from './envelope.ts';
import { GROUP_REF_VENDEDORES, GROUP_REF_VENTAS } from './group-access.ts';
import {
	type ExtraVenta,
	extra_activo,
	extras_aplicables_a,
	ids_de,
	precio_unitario_extra,
	recalcular_extras,
} from './offline/extras-venta-linea.ts';
import type { ImperiumStore } from './store.ts';

export const EXTRAS_VENTA_RESOURCE = 'extras-venta';
const TIPOS = new Set(['garantia_extendida', 'mantenimiento', 'otro']);
const MODOS = new Set(['fijo', 'porcentaje']);
const ALCANCES = new Set(['todos', 'seleccion']);

function text(v: unknown): string {
	return v == null ? '' : String(v).trim();
}

export function normalize_extra_venta(doc: ImperiumDoc): ImperiumDoc {
	if (!text(doc.name)) throw new Error('El extra necesita un nombre');
	const tipo = text(doc.tipo);
	if (!TIPOS.has(tipo)) throw new Error('Tipo de extra inválido (garantia_extendida, mantenimiento u otro)');
	const modo = text(doc.precio_modo) || 'fijo';
	if (!MODOS.has(modo)) throw new Error('Modo de precio inválido (fijo o porcentaje)');
	const valor = Number(doc.precio_valor ?? 0);
	if (!Number.isFinite(valor) || valor < 0) throw new Error('El precio del extra debe ser mayor o igual a 0');
	if (modo === 'porcentaje' && valor > 100) throw new Error('El porcentaje del extra debe estar entre 0 y 100');
	const raw_meses = doc.duracion_meses;
	const meses = raw_meses == null || raw_meses === '' ? null : Number(raw_meses);
	if (meses != null && (!Number.isInteger(meses) || meses < 0)) {
		throw new Error('La duración del extra debe ser un número entero de meses mayor o igual a 0');
	}
	const alcance = text(doc.alcance) || 'todos';
	if (!ALCANCES.has(alcance)) throw new Error('Alcance inválido (todos o seleccion)');
	const productos = ids_de(doc.productos);
	const categorias = ids_de(doc.categorias);
	if (alcance === 'seleccion' && !productos.length && !categorias.length) {
		throw new Error('Elige al menos un producto o una categoría para el extra');
	}
	return {
		...doc,
		name: text(doc.name),
		tipo,
		precio_modo: modo,
		precio_valor: Math.round(valor * 100) / 100,
		duracion_meses: meses,
		alcance,
		productos,
		categorias,
	};
}

export function prepare_extra_venta_write(doc: ImperiumDoc, previous?: ImperiumDoc | null): ImperiumDoc {
	const merged = normalize_extra_venta({ ...(previous ?? {}), ...doc });
	const out: ImperiumDoc = { ...doc };
	for (const key of ['name', 'tipo', 'precio_modo', 'precio_valor', 'duracion_meses', 'alcance', 'productos', 'categorias']) {
		out[key] = merged[key];
	}
	return out;
}

/** Las líneas con `extras` los recalculan con su precio y cantidad; las demás pasan tal cual. */
export function normalize_lineas_con_extras(lineas: unknown, precio_key: string, cantidad_key: string): unknown {
	if (!Array.isArray(lineas)) return lineas;
	return lineas.map((raw) => {
		const linea = as_object(raw);
		if (!('extras' in linea)) return raw;
		return {
			...linea,
			extras: recalcular_extras(linea.extras, Number(linea[precio_key]) || 0, Number(linea[cantidad_key]) || 0),
		};
	});
}

/** Sin catálogo legible devuelve `undefined`: los extras se quedan como llegaron y no se bloquea el guardado. */
export async function catalogo_extras_venta(store: ImperiumStore): Promise<Map<string, ExtraVenta> | undefined> {
	if (!store.has(EXTRAS_VENTA_RESOURCE)) return undefined;
	try {
		const out = new Map<string, ExtraVenta>();
		for await (const page of store.scan(EXTRAS_VENTA_RESOURCE, { include_inactive: true })) {
			for (const extra of page) out.set(text(extra._id), extra as ExtraVenta);
		}
		return out;
	} catch {
		return undefined;
	}
}

async function extras_activos(store: ImperiumStore): Promise<ImperiumDoc[]> {
	if (!store.has(EXTRAS_VENTA_RESOURCE)) return [];
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan(EXTRAS_VENTA_RESOURCE, {})) out.push(...page.filter(extra_activo));
	return out;
}

export async function extras_aplicables(
	store: ImperiumStore,
	producto_id: string,
	precio_producto?: number | null,
): Promise<ImperiumDoc[]> {
	const id = text(producto_id);
	if (!id) return [];
	const product = (store.has('products') ? await store.find_id('products', id) : null) ?? { _id: id };
	const precio = precio_producto != null && Number.isFinite(precio_producto) ? precio_producto : Number(product.costoVenta) || 0;
	return extras_aplicables_a(await extras_activos(store), product).map((extra) => ({
		...extra,
		precio_unitario: precio_unitario_extra(extra, precio),
	}));
}

export async function extras_venta_offline(store: ImperiumStore): Promise<ImperiumDoc[]> {
	return (await extras_activos(store)).map((extra) => ({
		_id: extra._id,
		name: extra.name,
		tipo: extra.tipo,
		precio_modo: extra.precio_modo,
		precio_valor: Number(extra.precio_valor) || 0,
		duracion_meses: extra.duracion_meses ?? null,
		alcance: extra.alcance,
		productos: ids_de(extra.productos),
		categorias: ids_de(extra.categorias),
		is_active: true,
	}));
}

export const EXTRAS_VENTA_ACCESS_RIGHTS = [
	{ group_id: GROUP_REF_VENTAS, nombre: 'Ventas', slug: 'ventas' },
	{ group_id: GROUP_REF_VENDEDORES, nombre: 'Vendedores', slug: 'vendedores' },
].map((g) => ({
	_ref: `${g.slug}-access-rights-extras-venta`,
	name: `ExtrasVenta | ${g.nombre} (leer)`,
	description: `${g.nombre}: leer los extras que se ofrecen al vender un producto.`,
	model_id: 'ExtrasVenta',
	group_id: g.group_id,
	allow_read: true,
	allow_create: false,
	allow_update: false,
	allow_delete: false,
	is_active: true,
}));

export async function ensure_extras_venta_access(store: ImperiumStore): Promise<string[]> {
	if (!store.has('access-rights')) return [];
	const present = new Set<string>();
	for await (const page of store.scan('access-rights', { include_inactive: true })) {
		for (const row of page) present.add(text(row._ref));
	}
	const inserted: string[] = [];
	for (const row of EXTRAS_VENTA_ACCESS_RIGHTS) {
		if (present.has(row._ref)) continue;
		await store.insert('access-rights', { ...row });
		inserted.push(row._ref);
	}
	return inserted;
}
