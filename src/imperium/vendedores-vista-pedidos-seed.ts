/**
 * Vista por defecto de Pedidos para los vendedores (#409): columnas pensadas
 * para quien captura y consulta sus pedidos, con el folio interno primero
 * (después el folio del vendedor, #362), sin las de almacén ni facturación.
 *
 * Usa las configuraciones de vista compartidas (`view-config-preset`): una
 * configuración asignada al grupo Vendedores. La lista la toma como base solo
 * si la persona no guardó su propia configuración de columnas (la personal
 * siempre gana) y se puede cambiar o apagar desde Configuraciones de vista.
 * No se crea en la versión sin conexión (esa pantalla no lee presets).
 *
 * Idempotente y sin pisar al cliente:
 * - si ya existe el preset (aunque esté apagado o editado) no se toca;
 * - si el grupo ya tiene otra configuración asignada, se respeta y no se crea;
 * - el derecho de lectura de ViewConfigPreset se agrega solo si falta: sin él
 *   el front no consulta la configuración base (is_model_available).
 */
import type { ImperiumDoc } from './envelope.ts';
import { as_array } from './envelope.ts';
import { GROUP_REF_VENDEDORES } from './group-access.ts';
import type { ImperiumStore } from './store.ts';

export const VISTA_PEDIDOS_VENDEDORES_REF = 'view-config-preset-vendedores-pedidos';
export const DERECHO_VISTA_VENDEDORES_REF = 'vendedores-access-rights-view-config-preset';

/** Clave de la tabla: la ruta de la lista de Pedidos (la que guarda el view-list). */
export const PEDIDOS_TABLE_KEY = '/internal/pedidos';

/** Columnas visibles, en orden. El estado se antepone solo (campo de estado). */
export const PEDIDOS_VENDEDORES_COLUMNAS = [
	'folio_interno',
	'folio',
	'fecha',
	'contacto',
	'ruta',
	'estado',
	'total',
] as const;

type Fila = {
	_id?: unknown;
	id?: unknown;
	_ref?: unknown;
	model_id?: unknown;
	group_id?: unknown;
	assigned_user_group_ids?: unknown;
};

function row_id(row: Fila | null | undefined): string {
	return String(row?._id ?? row?.id ?? '').trim();
}

function ref_of(value: unknown): string {
	if (value && typeof value === 'object') {
		const rec = value as { _id?: unknown; $oid?: unknown };
		return String(rec._id ?? rec.$oid ?? '').trim();
	}
	return String(value ?? '').trim();
}

export const DERECHO_VISTA_VENDEDORES = {
	_ref: DERECHO_VISTA_VENDEDORES_REF,
	name: 'ViewConfigPreset | Vendedores (leer)',
	description:
		'Vendedores: leer las configuraciones de vista asignadas (la vista por defecto de Pedidos, #409).',
	model_id: 'ViewConfigPreset',
	group_id: GROUP_REF_VENDEDORES,
	allow_read: true,
	allow_create: false,
	allow_update: false,
	allow_delete: false,
	is_active: true,
};

export function vista_pedidos_vendedores(group_id: string) {
	return {
		_ref: VISTA_PEDIDOS_VENDEDORES_REF,
		name: 'Pedidos | Vendedores: vista por defecto',
		description:
			'Vista por defecto de Pedidos para vendedores: folio interno, folio del vendedor, fecha, cliente, ruta, estado y total.',
		scope: 'shared',
		is_template: false,
		force_locked: false,
		assigned_user_ids: [] as string[],
		assigned_user_group_ids: [group_id],
		appearance: {},
		table_configs: {
			[PEDIDOS_TABLE_KEY]: {
				visible: [...PEDIDOS_VENDEDORES_COLUMNAS],
				use_default_visibility: false,
			},
		},
		is_active: true,
	};
}

export function plan_vista_pedidos_vendedores(input: {
	groups: Fila[];
	presets: Fila[];
	rights: Fila[];
}): {
	preset: ReturnType<typeof vista_pedidos_vendedores> | null;
	right: typeof DERECHO_VISTA_VENDEDORES | null;
} {
	const group = input.groups.find((row) => String(row._ref ?? '') === GROUP_REF_VENDEDORES);
	const group_id = row_id(group);
	if (!group_id) return { preset: null, right: null };
	const propio = input.presets.some((row) => String(row._ref ?? '') === VISTA_PEDIDOS_VENDEDORES_REF);
	const ajeno = input.presets.some(
		(row) =>
			String(row._ref ?? '') !== VISTA_PEDIDOS_VENDEDORES_REF &&
			as_array(row.assigned_user_group_ids).map(ref_of).includes(group_id),
	);
	const tiene_derecho = input.rights.some(
		(row) =>
			String(row._ref ?? '') === DERECHO_VISTA_VENDEDORES_REF ||
			(String(row.model_id ?? '') === 'ViewConfigPreset' &&
				[GROUP_REF_VENDEDORES, group_id].includes(String(row.group_id ?? ''))),
	);
	return {
		preset: propio || ajeno ? null : vista_pedidos_vendedores(group_id),
		right: tiene_derecho ? null : { ...DERECHO_VISTA_VENDEDORES },
	};
}

async function collect_scan(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan(resource, { include_inactive: true })) out.push(...page);
	return out;
}

export async function ensure_vista_pedidos_vendedores(
	store: ImperiumStore,
): Promise<{ presets: string[]; rights: string[] }> {
	const presets: string[] = [];
	const rights: string[] = [];
	if (
		!store.has('view-config-preset') ||
		!store.is_resource_installed('view-config-preset') ||
		!store.has('user-group')
	) {
		return { presets, rights };
	}
	const plan = plan_vista_pedidos_vendedores({
		groups: await collect_scan(store, 'user-group'),
		presets: await collect_scan(store, 'view-config-preset'),
		rights: store.has('access-rights') ? await collect_scan(store, 'access-rights') : [],
	});
	if (plan.preset) {
		await store.insert('view-config-preset', plan.preset);
		presets.push(plan.preset._ref);
	}
	if (plan.right && store.has('access-rights')) {
		await store.insert('access-rights', plan.right);
		rights.push(plan.right._ref);
	}
	return { presets, rights };
}
