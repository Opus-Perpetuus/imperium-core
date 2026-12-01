import type { ImperiumDoc } from './envelope.ts';
import { GROUP_REF_ALMACEN } from './group-access.ts';
import { parse_domain } from './record-rules.ts';
import type { ImperiumStore } from './store.ts';

export const PEDIDOS_RECORD_RULE_ALMACEN_REF = 'pedidos-record-rule-almacen-tablero';

export const DOMAIN_ALMACEN_POR_SURTIR = JSON.stringify({
	estado: { $in: ['por_surtir', 'surtiendo'] },
});

export const DOMAIN_ALMACEN_HASTA_SURTIDO = JSON.stringify({
	estado: { $in: ['por_surtir', 'surtiendo', 'surtido'] },
});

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
	const pedidos_rule =
		rules.find((row) => String(row._ref ?? '') === PEDIDOS_RECORD_RULE_ALMACEN_REF) ??
		rules.find(
			(row) =>
				row.model_id === 'Pedidos' &&
				row.group_id === GROUP_REF_ALMACEN &&
				same_domain(row.domain, DOMAIN_ALMACEN_POR_SURTIR),
		);
	const domain_patch_id =
		pedidos_rule && same_domain(pedidos_rule.domain, DOMAIN_ALMACEN_POR_SURTIR)
			? row_id(pedidos_rule) || null
			: null;
	return { right_inserts, rule_inserts, domain_patch_id };
}

async function collect_scan(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan(resource, { include_inactive: true })) out.push(...page);
	return out;
}

export async function ensure_almacen_pedidos_access(
	store: ImperiumStore,
): Promise<{ rights: string[]; rules: string[]; patched: string[] }> {
	const rights: string[] = [];
	const rules: string[] = [];
	const patched: string[] = [];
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
				domain: DOMAIN_ALMACEN_HASTA_SURTIDO,
			});
			patched.push(PEDIDOS_RECORD_RULE_ALMACEN_REF);
		}
	}
	return { rights, rules, patched };
}
