/**
 * Entrada «Administración de servidor» dentro de Configuración.
 *
 * La ven el superadministrador y el grupo Administrador (`user-group-0`): al
 * crear la fila se agrega a ese grupo y a ningún otro, y el lanzador solo pinta
 * a cada quien los menús de sus grupos. Si después alguien la quita del grupo,
 * no se vuelve a agregar. La pantalla y sus rutas además piden admin.
 * Idempotente por `_ref`. `model` vacío: no es CRUD.
 */
import type { MenuRow } from './escritorio-menu-seed.ts';
import { as_array } from './envelope.ts';

/** Grupo «Administrador» sembrado. */
export const ADMIN_GROUP_REF = 'user-group-0';

export const SERVER_ADMIN_MENU_REF = 'server-admin-menu-management-0';
/** El lanzador antepone `/internal`. */
export const SERVER_ADMIN_MENU_PATH = '/configuration/server-admin';
/** Carpeta «Configuración» del lanzador. */
export const SETTINGS_ROOT_MENU_REF = 'module-management-menu-root-settings';

export type ServerAdminMenuPlan = { insert: false } | { insert: true; row: Record<string, unknown> };

export function plan_server_admin_menu(existing: MenuRow[]): ServerAdminMenuPlan {
	if (existing.some((row) => String(row._ref ?? '') === SERVER_ADMIN_MENU_REF)) return { insert: false };
	const parent = existing.find((row) => String(row._ref ?? '') === SETTINGS_ROOT_MENU_REF);
	return {
		insert: true,
		row: {
			_ref: SERVER_ADMIN_MENU_REF,
			name: 'Administración de servidor',
			description: 'Estado del servidor, motores de búsqueda y caché, apps, logs y archivos. Solo administradores.',
			path: SERVER_ADMIN_MENU_PATH,
			icon: 'fa-server',
			order: 5,
			is_active: true,
			model: '',
			...(parent?._id ? { parent_id: String(parent._id) } : {}),
		},
	};
}

/** Agrega el menú recién creado al grupo Administrador (solo a ese). */
export function plan_server_admin_group_menu(
	menu_id: string,
	groups: Array<{ _id?: unknown; _ref?: unknown; menus_ids?: unknown }>,
): { id: string; menus_ids: string[] } | null {
	const group = groups.find((row) => String(row._ref ?? '') === ADMIN_GROUP_REF);
	const id = String(group?._id ?? '');
	if (!group || !id || !menu_id) return null;
	const current = as_array(group.menus_ids).map((v) => String((v as { _id?: unknown })?._id ?? v));
	if (current.includes(menu_id)) return null;
	return { id, menus_ids: [...current, menu_id] };
}
