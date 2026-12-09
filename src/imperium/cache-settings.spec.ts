import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import { ImperiumCache } from './cache-service.ts';
import {
	REDIS_PASSWORD_REF,
	REDIS_URL_REF,
	decrypt_redis_password,
	encrypt_redis_password,
	ensure_redis_defaults,
	load_cache_params,
	prepare_cache_settings_write,
	test_redis_connection,
} from './cache-settings.ts';
import { mask_search_key_response, SEARCH_SECRET_MASK } from './search-engine-settings.ts';
import { cached_query, invalidate_resource } from './query-cache.ts';
import type { ImperiumStore } from './store.ts';

const SEED_ADMIN = { _id: 'u0', _ref: 'user-menu-management-0' } as ImperiumDoc;
const OTHER = { _id: 'u1', _ref: 'user-x' } as ImperiumDoc;

const env_before = {
	url: process.env.REDIS_URL,
	prefix: process.env.REDIS_KEY_PREFIX,
	password: process.env.REDIS_PASSWORD,
	secret: process.env.CORE_SUBJECT_GATEWAY_SECRET,
};

function memory_store(initial: ImperiumDoc[] = []) {
	const rows = initial.map((row) => ({ ...row }));
	return {
		rows,
		has: (resource: string) => resource === 'configuration',
		find_where: async (_r: string, where: { _ref?: string }) => rows.find((row) => row._ref === where._ref) ?? null,
		find_id: async (_r: string, id: string) => rows.find((row) => row._id === id) ?? null,
		insert: async (_r: string, doc: ImperiumDoc) => {
			const row = { ...doc, _id: String(doc._id ?? `n-${rows.length}`) } as ImperiumDoc;
			rows.push(row);
			return row;
		},
		update: async (_r: string, id: string, patch: ImperiumDoc) => {
			const row = rows.find((item) => item._id === id);
			if (!row) return null;
			Object.assign(row, patch);
			return row;
		},
	};
}

beforeEach(() => {
	process.env.CORE_SUBJECT_GATEWAY_SECRET = 'secreto-de-prueba-445';
	delete process.env.REDIS_URL;
	delete process.env.REDIS_KEY_PREFIX;
	delete process.env.REDIS_PREFIX;
	delete process.env.REDIS_PASSWORD;
	delete process.env.REDIS_URI;
});

afterEach(() => {
	for (const [name, value] of [
		['REDIS_URL', env_before.url],
		['REDIS_KEY_PREFIX', env_before.prefix],
		['REDIS_PASSWORD', env_before.password],
		['CORE_SUBJECT_GATEWAY_SECRET', env_before.secret],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

describe('Redis en Parámetros (#445)', () => {
	it('cifra la contraseña y la respuesta la enmascara', async () => {
		const token = encrypt_redis_password('clave-redis');
		expect(token).not.toContain('clave-redis');
		expect(decrypt_redis_password(token)).toBe('clave-redis');
		const res = await mask_search_key_response(
			Response.json({ data: [{ _ref: REDIS_PASSWORD_REF, value: token }] }),
		);
		const text = await res.text();
		expect(text).not.toContain('clave-redis');
		expect(text).not.toContain(token);
		expect(JSON.parse(text).data[0].value).toBe(SEARCH_SECRET_MASK);
	});

	it('prioridad parámetro > env > memoria, y sin motor la caché sigue', async () => {
		const store = memory_store();
		expect(await load_cache_params(store as unknown as ImperiumStore)).toBe('memoria');
		expect(ImperiumCache.using()).toBe('memoria');
		await ImperiumCache.set('demo', { n: 1 }, 1000);
		expect(await ImperiumCache.get('demo')).toEqual({ n: 1 });

		process.env.REDIS_URL = 'redis://127.0.0.1:1';
		process.env.REDIS_PASSWORD = 'no-imprimir';
		const warned: string[] = [];
		const original = console.warn;
		console.warn = (...args: unknown[]) => {
			warned.push(args.map(String).join(' '));
		};
		try {
			expect(await load_cache_params(store as unknown as ImperiumStore)).toBe('env');
			expect(ImperiumCache.using()).toBe('memoria');
			await ImperiumCache.set('demo', { n: 2 }, 1000);
			expect(await ImperiumCache.get('demo')).toEqual({ n: 2 });
			expect(warned.join('\n')).not.toContain('no-imprimir');
		} finally {
			console.warn = original;
		}

		const with_param = memory_store([
			{ _id: 'on', _ref: 'configuration-redis-enabled', value: true, is_active: true } as ImperiumDoc,
			{ _id: 'url', _ref: REDIS_URL_REF, value: 'redis://param-redis:6379', is_active: true } as ImperiumDoc,
		]);
		expect(await load_cache_params(with_param as unknown as ImperiumStore)).toBe('parametro');
		expect(ImperiumCache.endpoint()).toBe('redis://param-redis:6379');

		const off = memory_store([
			{ _id: 'on', _ref: 'configuration-redis-enabled', value: false, is_active: true } as ImperiumDoc,
		]);
		expect(await load_cache_params(off as unknown as ImperiumStore)).toBe('memoria');
	});

	it('la siembra deja Redis activo una sola vez y no pisa una URL propia', async () => {
		process.env.REDIS_URL = 'redis://redis:6379';
		const store = memory_store([{ _id: 'url', _ref: REDIS_URL_REF, value: '', is_active: true } as ImperiumDoc]);
		const first = await ensure_redis_defaults(store as unknown as ImperiumStore);
		expect(first).toContain('configuration-redis-enabled');
		expect(store.rows.find((row) => row._ref === REDIS_URL_REF)?.value).toBe('redis://redis:6379');
		expect(store.rows.find((row) => row._ref === 'configuration-redis-enabled')?.value).toBe(true);
		await store.update('configuration', 'url', { value: 'redis://custom:6379' });
		expect(await ensure_redis_defaults(store as unknown as ImperiumStore)).toEqual([]);
		expect(store.rows.find((row) => row._ref === REDIS_URL_REF)?.value).toBe('redis://custom:6379');
	});

	it('solo el superadministrador prueba la conexión y el fallo no trae la contraseña', async () => {
		const store = memory_store([
			{ _id: 'url', _ref: REDIS_URL_REF, value: 'redis://127.0.0.1:1', is_active: true } as ImperiumDoc,
		]);
		expect((await test_redis_connection(store as unknown as ImperiumStore, OTHER, {})).status).toBe(403);
		const out = await test_redis_connection(store as unknown as ImperiumStore, SEED_ADMIN, {
			password: 'clave-redis',
		});
		expect(out.ok).toBe(false);
		expect(JSON.stringify(out)).not.toContain('clave-redis');
	});

	it('guardar la contraseña la cifra', async () => {
		const store = memory_store([
			{ _id: 'pw', _ref: REDIS_PASSWORD_REF, value: '', is_active: true } as ImperiumDoc,
		]);
		const req = new Request('http://core.test/api/configuration/pw', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ value: 'clave-redis' }),
		});
		const out = await prepare_cache_settings_write(
			store as unknown as ImperiumStore,
			req,
			SEED_ADMIN,
			['pw'],
			(body, status) => Response.json(body, { status }),
		);
		expect(out.denied).toBeNull();
		const sent = (await out.req.json()) as { value: string };
		expect(sent.value).not.toContain('clave-redis');
		expect(decrypt_redis_password(sent.value)).toBe('clave-redis');
	});
});

describe('invalidación al escribir (#445)', () => {
	it('una escritura de la colección deja de servir el dato viejo', async () => {
		await ImperiumCache.apply({
			enabled: false,
			url: '',
			password: '',
			prefix: 'imperium:',
			ttl_ms: 60_000,
			max_entries: 100,
		});
		let n = 0;
		expect(await cached_query('permisos', 'user-1', async () => ++n)).toBe(1);
		expect(await cached_query('permisos', 'user-1', async () => ++n)).toBe(1);
		invalidate_resource('user');
		expect(await cached_query('permisos', 'user-1', async () => ++n)).toBe(2);
		expect(await cached_query('fv:products', 'estado', async () => 'viejo')).toBe('viejo');
		invalidate_resource('products');
		expect(await cached_query('fv:products', 'estado', async () => 'nuevo')).toBe('nuevo');
	});
});
