/**
 * Estado de Meilisearch y Redis para Parámetros y para Administración de
 * servidor. Solo el superadministrador. Nunca incluye llaves ni contraseñas.
 */
import type { ImperiumDoc } from './envelope.ts';
import { is_seed_admin } from './group-access.ts';
import { sync_search_phase } from './search-engine-bootstrap.ts';
import { sync_redis_phase } from './redis-bootstrap.ts';
import { redis_status_info } from './cache-settings.ts';
import { SEARCH_ADMIN_ONLY_MESSAGE, search_status_info } from './search-engine-settings.ts';
import type { ImperiumStore } from './store.ts';

export type EnginePublicStatus = {
	fase: 'inactivo' | 'instalando' | 'listo' | 'error';
	motivo: string;
	fuente: string;
	url: string;
	llave_configurada: boolean;
};

export async function engines_admin_status(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
): Promise<{ status: number; ok: boolean; message: string; data?: { meilisearch: EnginePublicStatus; redis: EnginePublicStatus } }> {
	if (!is_seed_admin(actor)) {
		return { status: 403, ok: false, message: SEARCH_ADMIN_ONLY_MESSAGE };
	}
	await sync_search_phase(store);
	await sync_redis_phase(store);
	const meili = await search_status_info(store);
	const redis = await redis_status_info(store);
	const data = {
		meilisearch: {
			fase: meili.fase,
			motivo: meili.motivo,
			fuente: meili.fuente,
			url: meili.url,
			llave_configurada: meili.llave_configurada,
		},
		redis: {
			fase: redis.fase,
			motivo: redis.motivo,
			fuente: redis.fuente,
			url: redis.url,
			llave_configurada: redis.llave_configurada,
		},
	};
	return { status: 200, ok: true, message: 'Estado de Meilisearch y Redis.', data };
}
