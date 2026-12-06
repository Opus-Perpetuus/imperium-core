/**
 * Vendedores sin Tablero de pedidos (#412): el vendedor solo ve y edita sus
 * propios pedidos desde Ventas › Pedidos.
 *
 * Bases migradas de v12 traen en el grupo Vendedores menús del tablero
 * («Tablero de pedidos», «Pedidos (almacén)», «Por surtir»). Con grupos el
 * launcher pinta exactamente `menus_ids`, así que el vendedor veía el tablero.
 * Esta siembra (idempotente, solo grupo Vendedores):
 * - quita esos menús del grupo y, si quitó alguno, le deja «Pedidos» de Ventas;
 * - crea la regla «sólo los míos» si falta, o la reactiva si está apagada
 *   (solo si su dominio es el de fábrica; uno personalizado se respeta).
 */
import type { ImperiumDoc } from './envelope.ts';
import { GROUP_REF_VENDEDORES, id_list } from './group-access.ts';
import { parse_domain } from './record-rules.ts';
import type { ImperiumStore } from './store.ts';

/** Menús del tablero de surtido (por `_ref`). «Pedidos» de Ventas no está aquí. */
export const TABLERO_MENU_REFS = [
	'tablero-de-pedidos-menu-0',
	'Pedido-menu-management-0',
	'surtir-pedidos-menu-0',
	'almacen-pedidos-surtir',
];
/** Rutas que solo son del tablero (sin `_ref` en la API). `/pedidos` no: también es la de Ventas. */
const TABLERO_PATHS = ['/pedidos/tablero-de-pedidos', '/pedidos/surtir', '/pedidos-surtir'];
export const VENTAS_PEDIDOS_MENU_REF = 'pedidos-ventas-menu-0';

export const PEDIDOS_RECORD_RULE_VENDEDORES_REF = 'pedidos-record-rule-vendedores-propios';
export const DOMAIN_VENDEDOR_PROPIOS = JSON.stringify({ usuario: '$current_user_oid' });

export const PEDIDOS_RECORD_RULE_VENDEDORES = {
	_ref: PEDIDOS_RECORD_RULE_VENDEDORES_REF,
	name: 'Pedidos | Vendedores: sólo los míos',
	description:
		"Un vendedor sólo puede leer y actualizar los pedidos cuyo campo 'usuario' es él mismo.",
	is_active: true,
	model_id: 'Pedidos',
	group_id: GROUP_REF_VENDEDORES,
	domain: DOMAIN_VENDEDOR_PROPIOS,
	allow_read: true,
	allow_create: false,
	allow_update: true,
	allow_delete: false,
};

type Fila = {
	_id?: unknown;
	id?: unknown;
	_ref?: unknown;
	path?: unknown;
	is_active?: unknown;
	menus_ids?: unknown;
	domain?: unknown;
	model_id?: unknown;
	group_id?: unknown;
	allow_read?: unknown;
	allow_update?: unknown;
};

function row_id(row: Fila): string {
	return String(row._id ?? row.id ?? '').trim();
}

function es_tablero(row: Fila): boolean {
	return (
		TABLERO_MENU_REFS.includes(String(row._ref ?? '')) ||
		TABLERO_PATHS.includes(String(row.path ?? '').trim())
	);
}

export function plan_vendedores_menus(
	menus: Fila[],
	groups: Fila[],
): { id: string; menus_ids: string[] } | null {
	const group = groups.find((row) => String(row._ref ?? '') === GROUP_REF_VENDEDORES);
	const group_id = group ? row_id(group) : '';
	if (!group_id) return null;
	const tablero = new Set(menus.filter(es_tablero).map(row_id).filter(Boolean));
	const current = id_list(group!.menus_ids);
	const next = current.filter((id) => !tablero.has(id));
	if (next.length === current.length) return null;
	const ventas = menus.find(
		(row) => String(row._ref ?? '') === VENTAS_PEDIDOS_MENU_REF && row.is_active !== false,
	);
	const ventas_id = ventas ? row_id(ventas) : '';
	if (ventas_id && !next.includes(ventas_id)) next.push(ventas_id);
	return { id: group_id, menus_ids: next };
}

function same_domain(value: unknown, expected: string): boolean {
	try {
		return JSON.stringify(parse_domain(value)) === expected;
	} catch {
		return false;
	}
}

export function plan_vendedores_regla(rules: Fila[]): {
	insert: typeof PEDIDOS_RECORD_RULE_VENDEDORES | null;
	reactivate_id: string | null;
} {
	const regla =
		rules.find((row) => String(row._ref ?? '') === PEDIDOS_RECORD_RULE_VENDEDORES_REF) ??
		rules.find(
			(row) =>
				row.model_id === 'Pedidos' &&
				row.group_id === GROUP_REF_VENDEDORES &&
				same_domain(row.domain, DOMAIN_VENDEDOR_PROPIOS),
		);
	if (!regla) return { insert: { ...PEDIDOS_RECORD_RULE_VENDEDORES }, reactivate_id: null };
	const apagada =
		regla.is_active === false || regla.allow_read === false || regla.allow_update === false;
	const de_fabrica = same_domain(regla.domain, DOMAIN_VENDEDOR_PROPIOS);
	return { insert: null, reactivate_id: apagada && de_fabrica ? row_id(regla) || null : null };
}

async function collect_scan(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan(resource, { include_inactive: true })) out.push(...page);
	return out;
}

export async function ensure_vendedores_pedidos_propios(
	store: ImperiumStore,
): Promise<{ rules: string[]; reactivated: string[]; groups: string[] }> {
	const rules: string[] = [];
	const reactivated: string[] = [];
	const groups: string[] = [];
	if (store.has('record-rules')) {
		const plan = plan_vendedores_regla(await collect_scan(store, 'record-rules'));
		if (plan.insert) {
			await store.insert('record-rules', plan.insert);
			rules.push(plan.insert._ref);
		}
		if (plan.reactivate_id) {
			await store.update('record-rules', plan.reactivate_id, {
				is_active: true,
				allow_read: true,
				allow_update: true,
			});
			reactivated.push(plan.reactivate_id);
		}
	}
	if (store.has('menu-management') && store.has('user-group')) {
		const patch = plan_vendedores_menus(
			await collect_scan(store, 'menu-management'),
			await collect_scan(store, 'user-group'),
		);
		if (patch) {
			await store.update('user-group', patch.id, { menus_ids: patch.menus_ids });
			groups.push(patch.id);
		}
	}
	return { rules, reactivated, groups };
}
