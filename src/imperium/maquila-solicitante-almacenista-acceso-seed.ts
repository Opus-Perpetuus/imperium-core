/**
 * Grupos Solicitante y Almacenista de maquila (permisos del plan §11).
 * Idempotente por `_ref`. Sin usuarios precargados.
 */
import { id_list } from './group-access.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { MAQUILA_MENU_REF } from './maquila-maquilador-acceso-seed.ts';

export const GROUP_REF_SOLICITANTE = 'user-group-maquila-solicitante';
export const GROUP_REF_ALMACENISTA = 'user-group-maquila-almacenista';

type Derecho = {
	_ref: string;
	name: string;
	description: string;
	model_id: string;
	group_id: string;
	allow_read: boolean;
	allow_create: boolean;
	allow_update: boolean;
	allow_delete: boolean;
	is_active: true;
};

function derecho(
	slug: string,
	model_id: string,
	name: string,
	group_id: string,
	flags: { read?: boolean; create?: boolean; update?: boolean; delete?: boolean },
): Derecho {
	const prefix = group_id === GROUP_REF_SOLICITANTE ? 'solicitante' : 'almacenista';
	return {
		_ref: `maquila-${prefix}-access-rights-${slug}`,
		name,
		description: `${name} (${group_id}).`,
		model_id,
		group_id,
		allow_read: flags.read !== false,
		allow_create: flags.create === true,
		allow_update: flags.update === true,
		allow_delete: flags.delete === true,
		is_active: true,
	};
}

export const SOLICITANTE_ACCESS_RIGHTS: Derecho[] = [
	derecho('maquila-solicitud', 'MaquilaSolicitud', 'Solicitudes de maquila', GROUP_REF_SOLICITANTE, {
		create: true,
		update: true,
	}),
	derecho('maquila-abono', 'MaquilaAbono', 'Abonos (leer)', GROUP_REF_SOLICITANTE, {}),
	derecho('maquila-costal', 'MaquilaCostal', 'Costales (leer)', GROUP_REF_SOLICITANTE, {}),
	derecho('maquila-variacion', 'MaquilaVariacion', 'Variaciones (leer)', GROUP_REF_SOLICITANTE, {}),
	derecho('products', 'Products', 'Productos (leer)', GROUP_REF_SOLICITANTE, {}),
	derecho('inventory-stock-quant', 'InventoryStockQuant', 'Existencias (leer)', GROUP_REF_SOLICITANTE, {}),
	derecho('inventory-internal-location', 'InventoryInternalLocation', 'Ubicaciones (leer)', GROUP_REF_SOLICITANTE, {}),
	derecho('purchase-order', 'PurchaseOrder', 'Órdenes de compra (leer)', GROUP_REF_SOLICITANTE, {}),
	derecho('contacto', 'Contacto', 'Contactos (leer)', GROUP_REF_SOLICITANTE, {}),
];

export const ALMACENISTA_ACCESS_RIGHTS: Derecho[] = [
	derecho('maquila-solicitud', 'MaquilaSolicitud', 'Solicitudes (leer)', GROUP_REF_ALMACENISTA, {}),
	derecho('maquila-abono', 'MaquilaAbono', 'Abonos (leer)', GROUP_REF_ALMACENISTA, {}),
	derecho('maquila-costal', 'MaquilaCostal', 'Costales', GROUP_REF_ALMACENISTA, { update: true }),
	derecho('maquila-variacion', 'MaquilaVariacion', 'Variaciones', GROUP_REF_ALMACENISTA, {
		create: true,
		update: true,
	}),
	derecho('products', 'Products', 'Productos (leer)', GROUP_REF_ALMACENISTA, {}),
	derecho('inventory-stock-quant', 'InventoryStockQuant', 'Existencias (leer)', GROUP_REF_ALMACENISTA, {}),
	derecho('inventory-internal-location', 'InventoryInternalLocation', 'Ubicaciones (leer)', GROUP_REF_ALMACENISTA, {}),
	derecho('inventory-movement', 'InventoryMovement', 'Movimientos de inventario', GROUP_REF_ALMACENISTA, {
		create: true,
		update: true,
	}),
	derecho('purchase-order', 'PurchaseOrder', 'Órdenes de compra (leer)', GROUP_REF_ALMACENISTA, {}),
	derecho('inventory-reception', 'InventoryReception', 'Recepciones', GROUP_REF_ALMACENISTA, {
		create: true,
		update: true,
	}),
];

type Fila = { _id?: unknown; id?: unknown; _ref?: unknown; menus_ids?: unknown; name?: unknown; description?: unknown; is_active?: unknown; user_ids?: unknown };

function row_id(row: Fila | null | undefined): string {
	return String(row?._id ?? row?.id ?? '').trim();
}

function plan_menu(menus: Fila[], groups: Fila[], group_ref: string): { id: string; menus_ids: string[] } | null {
	const menu = menus.find((row) => String(row._ref ?? '') === MAQUILA_MENU_REF);
	const menu_id = row_id(menu);
	const group = groups.find((row) => String(row._ref ?? '') === group_ref);
	const group_id = row_id(group);
	if (!menu_id || !group_id) return null;
	const current = id_list(group?.menus_ids);
	if (current.includes(menu_id)) return null;
	return { id: group_id, menus_ids: [...current, menu_id] };
}

async function collect_scan(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan(resource, { include_inactive: true })) out.push(...page);
	return out;
}

async function ensure_group(
	store: ImperiumStore,
	group_ref: string,
	meta: { name: string; description: string },
): Promise<string[]> {
	if (!store.has('user-group')) return [];
	const existing = await collect_scan(store, 'user-group');
	if (existing.some((row) => String(row._ref ?? '') === group_ref)) return [];
	await store.insert('user-group', {
		_ref: group_ref,
		name: meta.name,
		description: meta.description,
		is_active: true,
		user_ids: [],
	});
	return [group_ref];
}

async function ensure_rights(store: ImperiumStore, rights: Derecho[]): Promise<string[]> {
	if (!store.has('access-rights')) return [];
	const existing = await collect_scan(store, 'access-rights');
	const present = new Set(existing.map((row) => String(row._ref ?? '')).filter(Boolean));
	const inserted: string[] = [];
	for (const row of rights) {
		if (present.has(row._ref)) continue;
		await store.insert('access-rights', row);
		inserted.push(row._ref);
	}
	return inserted;
}

async function ensure_menu(
	store: ImperiumStore,
	group_ref: string,
): Promise<string[]> {
	if (!store.has('menu-management') || !store.has('user-group')) return [];
	const patch = plan_menu(
		await collect_scan(store, 'menu-management'),
		await collect_scan(store, 'user-group'),
		group_ref,
	);
	if (!patch) return [];
	await store.update('user-group', patch.id, { menus_ids: patch.menus_ids });
	return [patch.id];
}

export async function ensure_maquila_solicitante_access(
	store: ImperiumStore,
): Promise<{ group: string[]; rights: string[]; menus: string[] }> {
	const group = await ensure_group(store, GROUP_REF_SOLICITANTE, {
		name: 'Maquila · Solicitante',
		description: 'Pide producción de maquila y consulta el avance. No mueve inventario.',
	});
	const rights = await ensure_rights(store, SOLICITANTE_ACCESS_RIGHTS);
	const menus = await ensure_menu(store, GROUP_REF_SOLICITANTE);
	return { group, rights, menus };
}

export async function ensure_maquila_almacenista_access(
	store: ImperiumStore,
): Promise<{ group: string[]; rights: string[]; menus: string[] }> {
	const group = await ensure_group(store, GROUP_REF_ALMACENISTA, {
		name: 'Maquila · Almacenista',
		description: 'Recibe costales por peso y resuelve variaciones de maquila.',
	});
	const rights = await ensure_rights(store, ALMACENISTA_ACCESS_RIGHTS);
	const menus = await ensure_menu(store, GROUP_REF_ALMACENISTA);
	return { group, rights, menus };
}