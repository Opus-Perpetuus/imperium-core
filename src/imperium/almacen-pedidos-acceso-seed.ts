import type { ImperiumDoc } from './envelope.ts';
import { GROUP_REF_ALMACEN, id_list } from './group-access.ts';
import { parse_domain } from './record-rules.ts';
import type { ImperiumStore } from './store.ts';

export const PEDIDOS_RECORD_RULE_ALMACEN_REF = 'pedidos-record-rule-almacen-tablero';

export const DOMAIN_ALMACEN_POR_SURTIR = JSON.stringify({
	estado: { $in: ['por_surtir', 'surtiendo'] },
});

export const DOMAIN_ALMACEN_HASTA_SURTIDO = JSON.stringify({
	estado: { $in: ['por_surtir', 'surtiendo', 'surtido'] },
});

/**
 * Almacén lee lo que le toca enviar y lo que ya envió (#384): sin «enviado» el
 * pedido que acababa de mandar le daba 403. Es el domain que se siembra ahora.
 */
export const DOMAIN_ALMACEN_HASTA_ENVIADO = JSON.stringify({
	estado: { $in: ['por_surtir', 'surtiendo', 'surtido', 'enviado'] },
});

/** Domains de fábrica que la siembra puede ampliar; uno personalizado se respeta. */
const DOMAINS_DE_FABRICA = [DOMAIN_ALMACEN_POR_SURTIR, DOMAIN_ALMACEN_HASTA_SURTIDO];

export const PEDIDOS_SURTIR_ACCESS_RIGHT_ALMACEN = {
	_ref: 'pedidos-surtir-access-rights-almacen',
	name: 'PedidosSurtir | Almacén (leer)',
	description: 'Almacén: leer la lista Por surtir.',
	model_id: 'PedidosSurtir',
	group_id: GROUP_REF_ALMACEN,
	allow_read: true,
	allow_create: false,
	allow_update: false,
	allow_delete: false,
	is_active: true,
};

export const PEDIDOS_SURTIR_RECORD_RULE_ALMACEN = {
	_ref: 'pedidos-surtir-record-rule-almacen-tablero',
	name: 'PedidosSurtir | Almacén: sólo por surtir / surtiendo',
	description: "Almacén sólo lee en Por surtir los pedidos en 'por surtir' o 'surtiendo'.",
	is_active: true,
	model_id: 'PedidosSurtir',
	group_id: GROUP_REF_ALMACEN,
	domain: DOMAIN_ALMACEN_POR_SURTIR,
	allow_read: true,
	allow_create: false,
	allow_update: false,
	allow_delete: false,
};

/** Menú «Por surtir» (catálogo de Ventas y carpeta de Almacén). */
export const POR_SURTIR_MENU_REFS = ['almacen-pedidos-surtir', 'surtir-pedidos-menu-0'];
const POR_SURTIR_PATHS = ['/pedidos/surtir', '/pedidos-surtir'];

const RUTAS_ENTREGA_MENU_REF = 'delivery-route-menu-management-0';
const ALMACEN_MENU_REFS = [...POR_SURTIR_MENU_REFS, RUTAS_ENTREGA_MENU_REF];
const ALMACEN_MENU_PATHS = [...POR_SURTIR_PATHS, '/delivery-route'];

type FilaMenu = {
	_id?: unknown;
	id?: unknown;
	_ref?: unknown;
	path?: unknown;
	is_active?: unknown;
	menus_ids?: unknown;
};

/**
 * Las pantallas «Por surtir» (#387) y «Rutas de entrega» también son del grupo
 * Almacén: con grupos el launcher solo pinta `menus_ids`, así que sin el menú el
 * permiso de lectura no bastaba para entrar. Agrega los menús al grupo si faltan;
 * no toca otros grupos.
 * Si la API no expone `_ref`, el menú se reconoce por su ruta.
 */
export function plan_almacen_surtir_menu(
	menus: FilaMenu[],
	groups: FilaMenu[],
): { id: string; menus_ids: string[] } | null {
	const menu_ids = menus
		.filter((row) => row.is_active !== false)
		.filter(
			(row) =>
				ALMACEN_MENU_REFS.includes(String(row._ref ?? '')) ||
				ALMACEN_MENU_PATHS.includes(String(row.path ?? '').trim()),
		)
		.map((row) => row_id(row))
		.filter(Boolean);
	if (!menu_ids.length) return null;
	const group = groups.find((row) => String(row._ref ?? '') === GROUP_REF_ALMACEN);
	const group_id = group ? row_id(group) : '';
	if (!group_id) return null;
	const current = id_list(group!.menus_ids);
	const missing = menu_ids.filter((id) => !current.includes(id));
	if (!missing.length) return null;
	return { id: group_id, menus_ids: [...current, ...missing] };
}

type FilaRef = {
	_id?: unknown;
	id?: unknown;
	_ref?: unknown;
	domain?: unknown;
	model_id?: unknown;
	group_id?: unknown;
};

function same_domain(value: unknown, expected: string): boolean {
	try {
		return JSON.stringify(parse_domain(value)) === expected;
	} catch {
		return false;
	}
}

function row_id(row: FilaRef): string {
	return String(row._id ?? row.id ?? '').trim();
}

function has_ref(rows: FilaRef[], ref: string): boolean {
	return rows.some((row) => String(row._ref ?? '') === ref);
}

export function plan_almacen_pedidos_access(
	rights: FilaRef[],
	rules: FilaRef[],
): {
	right_inserts: (typeof PEDIDOS_SURTIR_ACCESS_RIGHT_ALMACEN)[];
	rule_inserts: (typeof PEDIDOS_SURTIR_RECORD_RULE_ALMACEN)[];
	domain_patch_id: string | null;
} {
	const right_inserts = has_ref(rights, PEDIDOS_SURTIR_ACCESS_RIGHT_ALMACEN._ref)
		? []
		: [{ ...PEDIDOS_SURTIR_ACCESS_RIGHT_ALMACEN }];
	const rule_inserts = has_ref(rules, PEDIDOS_SURTIR_RECORD_RULE_ALMACEN._ref)
		? []
		: [{ ...PEDIDOS_SURTIR_RECORD_RULE_ALMACEN }];
	const de_fabrica = (value: unknown) =>
		DOMAINS_DE_FABRICA.some((domain) => same_domain(value, domain));
	const pedidos_rule =
		rules.find((row) => String(row._ref ?? '') === PEDIDOS_RECORD_RULE_ALMACEN_REF) ??
		rules.find(
			(row) =>
				row.model_id === 'Pedidos' &&
				row.group_id === GROUP_REF_ALMACEN &&
				de_fabrica(row.domain),
		);
	const domain_patch_id =
		pedidos_rule && de_fabrica(pedidos_rule.domain) ? row_id(pedidos_rule) || null : null;
	return { right_inserts, rule_inserts, domain_patch_id };
}

async function collect_scan(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan(resource, { include_inactive: true })) out.push(...page);
	return out;
}

export async function ensure_almacen_pedidos_access(
	store: ImperiumStore,
): Promise<{ rights: string[]; rules: string[]; patched: string[]; groups: string[] }> {
	const rights: string[] = [];
	const rules: string[] = [];
	const patched: string[] = [];
	const groups: string[] = [];
	const has_rights = store.has('access-rights');
	const has_rules = store.has('record-rules');
	const plan = plan_almacen_pedidos_access(
		has_rights ? await collect_scan(store, 'access-rights') : [],
		has_rules ? await collect_scan(store, 'record-rules') : [],
	);
	if (has_rights) {
		for (const row of plan.right_inserts) {
			await store.insert('access-rights', row);
			rights.push(row._ref);
		}
	}
	if (has_rules) {
		for (const row of plan.rule_inserts) {
			await store.insert('record-rules', row);
			rules.push(row._ref);
		}
		if (plan.domain_patch_id) {
			await store.update('record-rules', plan.domain_patch_id, {
				domain: DOMAIN_ALMACEN_HASTA_ENVIADO,
			});
			patched.push(PEDIDOS_RECORD_RULE_ALMACEN_REF);
		}
	}
	if (store.has('menu-management') && store.has('user-group')) {
		const patch = plan_almacen_surtir_menu(
			await collect_scan(store, 'menu-management'),
			await collect_scan(store, 'user-group'),
		);
		if (patch) {
			await store.update('user-group', patch.id, { menus_ids: patch.menus_ids });
			groups.push(patch.id);
		}
	}
	return { rights, rules, patched, groups };
}
