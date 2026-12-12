/**
 * Quién puede buscar un adeudo: el módulo de origen está activo y el actor
 * puede leer ese modelo. El POS no decide el permiso; lo decide el proveedor.
 */
import { build_access } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import { access_flag } from './record-rules.ts';
import type { ImperiumStore } from './store.ts';

/**
 * Sin fila en module-management el servicio cuenta como habilitado (la app
 * está instalada); solo una fila explícita con is_enable=false lo apaga (#485).
 */
async function module_enabled(store: ImperiumStore, module_name: string): Promise<boolean> {
	if (!store.has('module-management')) return true;
	const exact = await store.find_where('module-management', { module_name });
	if (exact) {
		return Boolean(access_flag(exact.is_enable) && exact.is_active !== false);
	}
	const { rows } = await store.find_many('module-management', {
		mongo_match: {
			$or: [{ module_name }, { name: module_name }, { model_id: module_name }],
		},
		take: 8,
		include_inactive: true,
		populate: false,
	});
	const wanted = module_name.replace(/[^a-z0-9]/gi, '').toLowerCase();
	const hit = rows.find((row) => {
		const tokens = [row.module_name, row.name, row.model_id, row.module_model_id].map((value) =>
			String(value ?? '')
				.replace(/[^a-z0-9]/gi, '')
				.toLowerCase(),
		);
		return tokens.includes(wanted);
	});
	if (!hit) return true;
	return Boolean(access_flag(hit.is_enable) && hit.is_active !== false);
}

async function can_read_model(store: ImperiumStore, actor: ImperiumDoc | null, model_id: string) {
	const access = await build_access(store, actor);
	if (access.has_full_access) return true;
	const wanted = model_id.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
	for (const [model, perms] of Object.entries(access.permissions_by_model ?? {})) {
		if (model.replace(/[^A-Za-z0-9]/g, '').toLowerCase() === wanted && perms.allow_read) {
			return true;
		}
	}
	return access.models.some(
		(model) => String(model).replace(/[^A-Za-z0-9]/g, '').toLowerCase() === wanted,
	);
}

export async function can_lookup_source(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	module_name: string,
	model_name: string,
): Promise<boolean> {
	if (!(await module_enabled(store, module_name))) return false;
	return can_read_model(store, actor, model_name);
}
