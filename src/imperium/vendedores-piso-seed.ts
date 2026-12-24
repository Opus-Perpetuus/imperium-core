/**
 * Grupo de piso del POS. Copia los permisos y el menú que la base de
 * demostración ya tenía en «Vendedora de piso», más crear pedidos.
 * Sin usuarios. Idempotente: no pisa miembros ni menús que ya tenga.
 */
import { id_list } from './group-access.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export const GROUP_REF_VENDEDORES_PISO = 'user-group-vendedores-piso';
export const POS_MENU_REF = 'Pos-menu-management-0';

export const VENDEDORES_PISO_GROUP = {
	_ref: GROUP_REF_VENDEDORES_PISO,
	name: 'Vendedores de piso',
	description:
		'Vende en la estación POS del piso. No administra catálogos ni el resto del sistema.',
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
	flags: { read?: boolean; create?: boolean; update?: boolean },
): Derecho {
	return {
		_ref: `vendedores-piso-access-rights-${slug}`,
		name,
		description: `Vendedores de piso: ${name}.`,
		model_id,
		group_id: GROUP_REF_VENDEDORES_PISO,
		allow_read: flags.read !== false,
		allow_create: flags.create === true,
		allow_update: flags.update === true,
		allow_delete: false,
		is_active: true,
	};
}

/** Los mismos modelos que «Vendedora de piso», y crear pedidos. */
export const VENDEDORES_PISO_ACCESS_RIGHTS: Derecho[] = [
	derecho('attachment-management', 'AttachmentManagement', 'Adjuntos (leer)', {}),
	derecho('branchoffice', 'Branchoffice', 'Sucursales (leer)', {}),
	derecho('contacto', 'Contacto', 'Contactos (leer)', {}),
	derecho('employee', 'Employee', 'Empleados (leer)', {}),
	derecho('inventory-internal-location', 'InventoryInternalLocation', 'Ubicaciones (leer)', {}),
	derecho('inventory-stock-quant', 'InventoryStockQuant', 'Existencias (leer)', {}),
	derecho('pos', 'Pos', 'Estación POS (leer)', {}),
	derecho('pos-order', 'PosOrder', 'Órdenes POS', { create: true, update: true }),
	derecho('pos-session', 'PosSession', 'Sesiones POS', { create: true, update: true }),
	derecho('pos-tickets', 'PosTickets', 'Tickets POS', { create: true, update: true }),
	derecho('product-category', 'ProductCategory', 'Categorías (leer)', {}),
	derecho('products', 'Products', 'Productos (leer)', {}),
	derecho('unit-of-measure', 'UnitOfMeasure', 'Unidades (leer)', {}),
	derecho('configuration', 'Configuration', 'Parámetros del POS (leer)', {}),
	derecho('pedidos', 'Pedidos', 'Pedidos (leer/crear)', { create: true }),
];

export const VENDEDORES_PISO_RECORD_RULES = [
	{
		_ref: 'vendedores-piso-record-rule-mandar-a-surtir',
		name: 'Parámetros | Piso: solo mandar a surtir',
		description: 'Vendedores de piso solo leen el interruptor de mandar a surtir.',
		is_active: true,
		model_id: 'Configuration',
		group_id: GROUP_REF_VENDEDORES_PISO,
		domain: JSON.stringify({ ref: 'configuration-pos-mandar-a-surtir' }),
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
	},
	{
		_ref: 'vendedores-piso-record-rule-cobrar-servicio',
		name: 'Parámetros | Piso: cobrar servicio',
		description: 'Vendedores de piso solo leen el interruptor de cobrar servicio.',
		is_active: true,
		model_id: 'Configuration',
		group_id: GROUP_REF_VENDEDORES_PISO,
		domain: JSON.stringify({ ref: 'configuration-pos-cobrar-servicio' }),
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
	},
];

type Fila = { _id?: unknown; id?: unknown; _ref?: unknown; menus_ids?: unknown };

function row_id(row: Fila | null | undefined): string {
	return String(row?._id ?? row?.id ?? '').trim();
}

export function plan_vendedores_piso_menu(
	menus: Fila[],
	groups: Fila[],
): { id: string; menus_ids: string[] } | null {
	const menu = menus.find((row) => String(row._ref ?? '') === POS_MENU_REF);
	const menu_id = row_id(menu);
	const group = groups.find((row) => String(row._ref ?? '') === GROUP_REF_VENDEDORES_PISO);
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

export async function ensure_vendedores_piso(
	store: ImperiumStore,
): Promise<{ group: string[]; rights: string[]; rules: string[]; menus: string[] }> {
	const group: string[] = [];
	const rights: string[] = [];
	const rules: string[] = [];
	const menus: string[] = [];
	if (store.has('user-group')) {
		const existing = await collect_scan(store, 'user-group');
		const present = existing.some((row) => String(row._ref ?? '') === GROUP_REF_VENDEDORES_PISO);
		if (!present) {
			await store.insert('user-group', { ...VENDEDORES_PISO_GROUP });
			group.push(GROUP_REF_VENDEDORES_PISO);
		}
	}
	if (store.has('access-rights')) {
		const existing = await collect_scan(store, 'access-rights');
		const present = new Set(existing.map((row) => String(row._ref ?? '')).filter(Boolean));
		for (const row of VENDEDORES_PISO_ACCESS_RIGHTS) {
			if (present.has(row._ref)) continue;
			await store.insert('access-rights', row);
			rights.push(row._ref);
		}
	}
	if (store.has('record-rules')) {
		const existing = await collect_scan(store, 'record-rules');
		const present = new Set(existing.map((row) => String(row._ref ?? '')).filter(Boolean));
		for (const row of VENDEDORES_PISO_RECORD_RULES) {
			if (present.has(row._ref)) continue;
			await store.insert('record-rules', row);
			rules.push(row._ref);
		}
	}
	if (store.has('menu-management') && store.has('user-group')) {
		const patch = plan_vendedores_piso_menu(
			await collect_scan(store, 'menu-management'),
			await collect_scan(store, 'user-group'),
		);
		if (patch) {
			await store.update('user-group', patch.id, { menus_ids: patch.menus_ids });
			menus.push(patch.id);
		}
	}
	return { group, rights, rules, menus };
}
