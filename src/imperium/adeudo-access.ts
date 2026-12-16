/**
 * Quién puede buscar un adeudo: el actor puede leer el modelo de origen. El
 * POS no decide el permiso; lo decide el proveedor. (Sin interruptor por
 * módulo: la tabla module_management se retiró en el PR #838.)
 */
import { build_access } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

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
	_module_name: string,
	model_name: string,
): Promise<boolean> {
	return can_read_model(store, actor, model_name);
}
