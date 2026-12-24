/**
 * Inserta parámetros de sistema cuyo `_ref` aún no existe.
 * No reescribe `value` de filas ya persistidas.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ImperiumDoc } from './envelope.ts';
import {
	load_configuration_parameter_seeds,
	make_module_id_resolver,
	reconcile_configuration_seeds,
	type ConfigurationSeedDoc,
} from './reconcile-configuration-seeds.ts';
import type { RegistrySql } from './app-registry.ts';
import type { ImperiumStore, SubjectInfo } from './store.ts';
import { plan_escritorio_menu } from './escritorio-menu-seed.ts';
import { plan_portal_menus } from './portal-menu-seed.ts';
import { plan_reuniones_menu } from './reuniones-menu-seed.ts';
import { plan_server_admin_group_menu, plan_server_admin_menu } from './server-admin-menu-seed.ts';
import { ensure_almacen_pedidos_access } from './almacen-pedidos-acceso-seed.ts';
import { ensure_vendedores_pedidos_propios } from './vendedores-pedidos-propios-seed.ts';
import { ensure_vendedores_piso } from './vendedores-piso-seed.ts';
import { ensure_vista_pedidos_vendedores } from './vendedores-vista-pedidos-seed.ts';
import { ensure_devoluciones_access } from './devoluciones-acceso-seed.ts';
import { ensure_extras_venta_access } from './extras-venta.ts';
import { ensure_system_locations } from './system-locations.ts';
import { ensure_almacen_traslado_access } from './inventario-traslado-acceso-seed.ts';
import { ensure_maquila_maquilador_access } from './maquila-maquilador-acceso-seed.ts';
import {
	ensure_maquila_almacenista_access,
	ensure_maquila_solicitante_access,
} from './maquila-solicitante-almacenista-acceso-seed.ts';
import { ensure_installed_subject_menus } from './subject-menu-seed.ts';
import { ensure_turnos_lectura_access } from './turnos-lectura-acceso-seed.ts';
import { catalog_modules } from './catalog-modules.ts';

function backend_src_root(): string {
	const from_env = process.env.IMPERIUM_BACKEND_SRC;
	if (from_env && existsSync(from_env)) return from_env;
	const catalog = process.env.CATALOG_PATH;
	if (catalog) {
		const candidate = join(dirname(catalog), 'seed-src');
		if (existsSync(candidate)) return candidate;
	}
	return join(import.meta.dir, '../../../seed-src');
}

function configuration_snapshot(): ConfigurationSeedDoc[] {
	const snapshot = join(import.meta.dir, 'configuration-parameter-seeds.json');
	if (!existsSync(snapshot)) return [];
	return JSON.parse(readFileSync(snapshot, 'utf8')) as ConfigurationSeedDoc[];
}

export function configuration_parameter_seeds(): ConfigurationSeedDoc[] {
	const walked = load_configuration_parameter_seeds(backend_src_root());
	const snapshot = configuration_snapshot();
	if (!walked.length) return snapshot;
	const seen = new Set(walked.map((row) => row._ref));
	return walked.concat(snapshot.filter((row) => row._ref && !seen.has(row._ref)));
}

async function collect_scan(
	store: ImperiumStore,
	resource: string,
	opts: { include_inactive?: boolean; fields?: string[] } = {},
): Promise<ImperiumDoc[]> {
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan(resource, opts)) out.push(...page);
	return out;
}

/**
 * Las pantallas del portal necesitan fila de menú para ser alcanzables; se
 * siembran en la misma pasada que los parámetros, y por las mismas razones.
 */
async function ensure_portal_landing_menu(store: ImperiumStore): Promise<void> {
	if (!store.has('menu-management')) return;
	const menus = await collect_scan(store, 'menu-management', {
		include_inactive: true,
		fields: ['_id', '_ref', 'parent_id'],
	});
	for (const row of plan_portal_menus(menus)) {
		await store.insert('menu-management', row);
	}
}

function is_disabled_flag(value: unknown) {
	return value === false || value === 'false';
}

function installed_subjects_from_markers(
	store: ImperiumStore,
	modules: ImperiumDoc[],
): SubjectInfo[] {
	return store.subjects.filter((sub) => {
		const rows = modules.filter((row) => {
			const ref = String(row._ref ?? row.ref ?? '');
			const module_name = String(row.module_name ?? '');
			const name = String(row.name ?? '');
			return (
				ref === sub.technical_id ||
				module_name === sub.slug ||
				name === sub.name
			);
		});
		if (!rows.length) return false;
		return rows.some((row) => !is_disabled_flag(row.is_enable));
	});
}

async function ensure_escritorio_menu(store: ImperiumStore): Promise<void> {
	if (!store.has('menu-management')) return;
	const menus = await collect_scan(store, 'menu-management', {
		include_inactive: true,
		fields: ['_id', '_ref', 'parent_id'],
	});
	const plan = plan_escritorio_menu(menus);
	if (plan.insert) await store.insert('menu-management', plan.row);
}

async function ensure_reuniones_menu(store: ImperiumStore): Promise<void> {
	if (!store.has('menu-management')) return;
	const menus = await collect_scan(store, 'menu-management', {
		include_inactive: true,
		fields: ['_id', '_ref'],
	});
	const plan = plan_reuniones_menu(menus);
	if (plan.insert) await store.insert('menu-management', plan.row);
}

async function ensure_server_admin_menu(store: ImperiumStore): Promise<void> {
	if (!store.has('menu-management')) return;
	const menus = await collect_scan(store, 'menu-management', {
		include_inactive: true,
		fields: ['_id', '_ref', 'parent_id'],
	});
	const plan = plan_server_admin_menu(menus);
	if (!plan.insert) return;
	const created = await store.insert('menu-management', plan.row);
	if (!store.has('user-group')) return;
	const patch = plan_server_admin_group_menu(
		String(created?._id ?? ''),
		await collect_scan(store, 'user-group', { fields: ['_id', '_ref', 'menus_ids'] }),
	);
	if (patch) await store.update('user-group', patch.id, { menus_ids: patch.menus_ids });
}

export async function apply_missing_configuration_seeds(
	store: ImperiumStore,
	sql?: RegistrySql | null,
): Promise<{ created: string[]; patched: string[]; message: string }> {
	const seeds = configuration_parameter_seeds();
	const modules = catalog_modules(store);
	const existing = store.has('configuration')
		? await collect_scan(store, 'configuration', {
				include_inactive: true,
				fields: ['_id', '_ref', 'value', 'module_id'],
			})
		: [];
	const plan = reconcile_configuration_seeds(
		seeds,
		existing,
		make_module_id_resolver(modules),
	);
	for (const doc of plan.inserts) {
		await store.insert('configuration', doc);
	}
	const by_ref = new Map(
		existing.map((row) => [String(row._ref ?? ''), row] as const),
	);
	for (const patch of plan.module_id_patches) {
		const row = by_ref.get(patch._ref);
		const id = String(row?._id ?? row?.id ?? '');
		if (!id) continue;
		await store.update('configuration', id, {
			module_id: patch.module_id,
		});
	}
	await ensure_portal_landing_menu(store);
	await ensure_escritorio_menu(store);
	await ensure_reuniones_menu(store);
	await ensure_server_admin_menu(store);
	try {
		await ensure_system_locations(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar las ubicaciones del sistema: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_devoluciones_access(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar los permisos de Devoluciones: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_almacen_traslado_access(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar los permisos de traslados de Almacén: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_maquila_maquilador_access(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar los permisos del grupo Maquilador: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_maquila_solicitante_access(store);
		await ensure_maquila_almacenista_access(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar los permisos de Solicitante/Almacenista de maquila: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_almacen_pedidos_access(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar los permisos de pedidos de Almacén: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_extras_venta_access(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar los permisos de Extras en venta: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_vendedores_pedidos_propios(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar los permisos de pedidos de Vendedores: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_vendedores_piso(store);
	} catch (err) {
		console.warn(
			`No se pudo sembrar el grupo Vendedores de piso: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		await ensure_vista_pedidos_vendedores(store);
	} catch (err) {
		console.warn(
			`No se pudo sembrar la vista por defecto de Pedidos de Vendedores: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	await ensure_installed_subject_menus(
		store,
		installed_subjects_from_markers(store, modules),
		sql,
	);
	try {
		await ensure_turnos_lectura_access(store);
	} catch (err) {
		console.warn(
			`No se pudieron sembrar las lecturas de Turnos: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const created = plan.inserts.map((row) => row._ref);
	const patched = plan.module_id_patches.map((row) => row._ref);
	const message =
		created.length || patched.length
			? `Se crearon ${created.length} parámetro(s) y se asignó módulo a ${patched.length}.`
			: 'No faltaba ningún parámetro.';
	return { created, patched, message };
}
