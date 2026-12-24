/**
 * Grupo del maquilador: menú de maquila y permisos para abonar, etiquetar
 * costales y mover inventario en sus ubicaciones. Sin usuarios precargados.
 */
import { id_list } from './group-access.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export const GROUP_REF_MAQUILADOR = 'user-group-maquila-maquilador';
export const MAQUILA_MENU_REF = 'maquila-root';

export const MAQUILADOR_GROUP = {
	_ref: GROUP_REF_MAQUILADOR,
	name: 'Maquilador',
	description:
		'Abona piezas, registra costales y consulta existencia en las ubicaciones que le asignen.',
	is_active: true,
	user_ids: [] as string[],
};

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
	flags: { read?: boolean; create?: boolean; update?: boolean; delete?: boolean },
): Derecho {
	return {
		_ref: `maquilador-access-rights-${slug}`,
		name,
		description: `Maquilador: ${name}.`,
		model_id,
		group_id: GROUP_REF_MAQUILADOR,
		allow_read: flags.read !== false,
		allow_create: flags.create === true,
		allow_update: flags.update === true,
		allow_delete: flags.delete === true,
		is_active: true,
	};
}

export const MAQUILADOR_ACCESS_RIGHTS: Derecho[] = [
	derecho('maquila-solicitud', 'MaquilaSolicitud', 'Solicitudes de maquila (leer)', {}),
	derecho('maquila-abono', 'MaquilaAbono', 'Abonos de maquila', { create: true, update: true }),
	derecho('maquila-costal', 'MaquilaCostal', 'Costales', { create: true, update: true }),
	derecho('maquila-variacion', 'MaquilaVariacion', 'Variaciones', { create: true }),
	derecho('inventory-movement', 'InventoryMovement', 'Movimientos de inventario', { create: true }),
	derecho('inventory-stock-quant', 'InventoryStockQuant', 'Existencias (leer)', {}),
	derecho('inventory-internal-location', 'InventoryInternalLocation', 'Ubicaciones (leer)', {}),
	derecho('products', 'Products', 'Productos (leer)', {}),
];

type Fila = { _id?: unknown; id?: unknown; _ref?: unknown; menus_ids?: unknown };

function row_id(row: Fila | null | undefined): string {
	return String(row?._id ?? row?.id ?? '').trim();
}

export function plan_maquilador_menu(
	menus: Fila[],
	groups: Fila[],
): { id: string; menus_ids: string[] } | null {
	const menu = menus.find((row) => String(row._ref ?? '') === MAQUILA_MENU_REF);
	const menu_id = row_id(menu);
	const group = groups.find((row) => String(row._ref ?? '') === GROUP_REF_MAQUILADOR);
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

export async function ensure_maquila_maquilador_access(
	store: ImperiumStore,
): Promise<{ group: string[]; rights: string[]; menus: string[] }> {
	const group: string[] = [];
	const rights: string[] = [];
	const menus: string[] = [];
	if (store.has('user-group')) {
		const existing = await collect_scan(store, 'user-group');
		const present = existing.some((row) => String(row._ref ?? '') === GROUP_REF_MAQUILADOR);
		if (!present) {
			await store.insert('user-group', { ...MAQUILADOR_GROUP });
			group.push(GROUP_REF_MAQUILADOR);
		}
	}
	if (store.has('access-rights')) {
		const existing = await collect_scan(store, 'access-rights');
		const present = new Set(existing.map((row) => String(row._ref ?? '')).filter(Boolean));
		for (const row of MAQUILADOR_ACCESS_RIGHTS) {
			if (present.has(row._ref)) continue;
			await store.insert('access-rights', row);
			rights.push(row._ref);
		}
	}
	if (store.has('menu-management') && store.has('user-group')) {
		const patch = plan_maquilador_menu(
			await collect_scan(store, 'menu-management'),
			await collect_scan(store, 'user-group'),
		);
		if (patch) {
			await store.update('user-group', patch.id, { menus_ids: patch.menus_ids });
			menus.push(patch.id);
		}
	}
	return { group, rights, menus };
}