import { afterEach, describe, expect, it } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import { engines_admin_status } from './engines-status.ts';
import { set_engine_phase } from './engine-phase.ts';
import { SearchEngine } from './search-engine.ts';
import type { ImperiumStore } from './store.ts';

const SEED_ADMIN = { _id: 'u0', _ref: 'user-menu-management-0' } as ImperiumDoc;
const OTHER = { _id: 'u1', _ref: 'user-x' } as ImperiumDoc;
const original_fetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = original_fetch;
	delete process.env.SUBJECT_RUNTIME;
	SearchEngine.apply_params({});
	set_engine_phase('meili', 'inactivo', '');
});

describe('estado de motores para administración (#445)', () => {
	it('solo el superadministrador, y la respuesta no lleva la llave', async () => {
		const store = {
			has: () => true,
			find_where: async () => null,
		} as unknown as ImperiumStore;
		const denied = await engines_admin_status(store, OTHER);
		expect(denied.status).toBe(403);
		expect(denied.data).toBeUndefined();

		process.env.SUBJECT_RUNTIME = 'docker';
		SearchEngine.apply_params({ url: 'http://meilisearch:7700', key: 'llave-secreta', enabled: true });
		globalThis.fetch = (async () => {
			throw new Error('ECONNREFUSED');
		}) as typeof fetch;
		const out = await engines_admin_status(store, SEED_ADMIN);
		const text = JSON.stringify(out);
		expect(out.status).toBe(200);
		expect(text).not.toContain('llave-secreta');
		expect(text).not.toContain('enc:v1:');
		expect(out.data?.meilisearch.fase).toBe('error');
		expect(out.data?.meilisearch.llave_configurada).toBe(false);
		expect(out.data?.redis.fase).toBe('inactivo');
	});
});
