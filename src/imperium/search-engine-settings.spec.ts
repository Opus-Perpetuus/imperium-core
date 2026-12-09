import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import { SearchEngine } from './search-engine.ts';
import {
	SEARCH_KEY_REF,
	SEARCH_SECRET_MASK,
	SEARCH_URL_REF,
	decrypt_search_key,
	encrypt_search_key,
	ensure_search_engine_defaults,
	load_search_params,
	mask_search_key_response,
	normalize_search_url,
	prepare_search_settings_write,
	search_status_info,
	test_search_connection,
} from './search-engine-settings.ts';
import type { ImperiumStore } from './store.ts';

const SEED_ADMIN = { _id: 'u0', _ref: 'user-menu-management-0' } as ImperiumDoc;
const OTHER = { _id: 'u1', _ref: 'user-x' } as ImperiumDoc;
const original_fetch = globalThis.fetch;
const env_before = { url: process.env.MEILI_URL, key: process.env.MEILI_MASTER_KEY, secret: process.env.CORE_SUBJECT_GATEWAY_SECRET };

function fake_store(rows: ImperiumDoc[]): ImperiumStore {
	return {
		has: (resource: string) => resource === 'configuration',
		find_where: async (_r: string, where: { _ref?: string }) => rows.find((row) => row._ref === where._ref) ?? null,
		find_id: async (_r: string, id: string) => rows.find((row) => row._id === id) ?? null,
	} as unknown as ImperiumStore;
}

const url_row = (value = ''): ImperiumDoc => ({ _id: 'c-url', _ref: SEARCH_URL_REF, value, is_active: true }) as ImperiumDoc;
const key_row = (value = ''): ImperiumDoc => ({ _id: 'c-key', _ref: SEARCH_KEY_REF, value, is_active: true }) as ImperiumDoc;

function patch(id: string, body: unknown, method = 'PATCH') {
	return new Request(`http://core.test/api/configuration/${id}`, {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

const as_json = (body: unknown, status: number) => Response.json(body, { status });

beforeEach(() => {
	process.env.CORE_SUBJECT_GATEWAY_SECRET = 'secreto-de-prueba-445';
	delete process.env.MEILI_URL;
	delete process.env.MEILI_MASTER_KEY;
	SearchEngine.apply_params({});
});

afterEach(() => {
	globalThis.fetch = original_fetch;
	for (const [name, value] of [
		['MEILI_URL', env_before.url],
		['MEILI_MASTER_KEY', env_before.key],
		['CORE_SUBJECT_GATEWAY_SECRET', env_before.secret],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	SearchEngine.apply_params({});
});

describe('llave cifrada (#445)', () => {
	it('se cifra con un token distinto cada vez y se descifra de vuelta', () => {
		const a = encrypt_search_key('llave-maestra-1');
		const b = encrypt_search_key('llave-maestra-1');
		expect(a).not.toContain('llave-maestra-1');
		expect(a).not.toBe(b);
		expect(decrypt_search_key(a)).toBe('llave-maestra-1');
	});

	it('con otro secreto del núcleo ya no se descifra (sin lanzar ni mostrar el token)', () => {
		const token = encrypt_search_key('llave-maestra-1');
		process.env.CORE_SUBJECT_GATEWAY_SECRET = 'otro-secreto';
		expect(decrypt_search_key(token)).toBe('');
	});

	it('sin secreto del núcleo no guarda la llave en claro: falla', () => {
		delete process.env.CORE_SUBJECT_GATEWAY_SECRET;
		expect(() => encrypt_search_key('x')).toThrow(/CORE_SUBJECT_GATEWAY_SECRET/);
	});
});

describe('URL', () => {
	it('quita diagonales finales y rechaza lo que no es http(s) o trae usuario', () => {
		expect(normalize_search_url(' http://meili:7700/// ')).toBe('http://meili:7700');
		expect(normalize_search_url('')).toBe('');
		expect(() => normalize_search_url('meili:7700')).toThrow();
		expect(() => normalize_search_url('ftp://meili')).toThrow(/http/);
		expect(() => normalize_search_url('http://u:p@meili:7700')).toThrow(/usuario/);
	});
});

describe('prioridad parámetro > env > sin motor, sin reiniciar', () => {
	it('sin nada no hay motor; el env lo enciende; el parámetro gana y se quita en caliente', async () => {
		expect(SearchEngine.is_enabled()).toBe(false);
		expect(SearchEngine.source()).toBe('ninguno');

		process.env.MEILI_URL = 'http://env-meili:7700/';
		process.env.MEILI_MASTER_KEY = 'llave-env';
		expect(SearchEngine.source()).toBe('env');
		expect(SearchEngine.url()).toBe('http://env-meili:7700');

		const store = fake_store([
			url_row('http://param-meili:7700'),
			key_row(encrypt_search_key('llave-param')),
		]);
		await load_search_params(store);
		expect(SearchEngine.source()).toBe('parametro');
		expect(SearchEngine.url()).toBe('http://param-meili:7700');

		const seen: Array<{ url: string; auth: string | null }> = [];
		globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
			seen.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
			return new Response(JSON.stringify({ status: 'available' }), { status: 200 });
		}) as typeof fetch;
		expect(await SearchEngine.ensure_available(true)).toBe(true);
		expect(seen.filter((c) => c.url.endsWith('/health'))[0]).toEqual({ url: 'http://param-meili:7700/health', auth: 'Bearer llave-param' });

		// Se borra la URL del parámetro: vuelve el env, con la llave del env.
		await load_search_params(fake_store([url_row(''), key_row(encrypt_search_key('llave-param'))]));
		expect(SearchEngine.source()).toBe('env');
		await SearchEngine.ensure_available(true);
		expect(seen.filter((c) => c.url.endsWith('/health'))[1]).toEqual({ url: 'http://env-meili:7700/health', auth: 'Bearer llave-env' });

		delete process.env.MEILI_URL;
		await load_search_params(fake_store([url_row(''), key_row('')]));
		expect(SearchEngine.source()).toBe('ninguno');
		expect(SearchEngine.is_enabled()).toBe(false);
		expect(await SearchEngine.ensure_available(true)).toBe(false);
	});

	it('una llave rechazada deja el motor «no disponible» aunque /health sea público', async () => {
		await load_search_params(fake_store([url_row('http://param-meili:7700'), key_row(encrypt_search_key('mala'))]));
		globalThis.fetch = (async (url: string | URL) =>
			new Response('{}', { status: new URL(String(url)).pathname === '/version' ? 401 : 200 })) as typeof fetch;
		expect(await SearchEngine.ensure_available(true)).toBe(false);
		expect(SearchEngine.is_active()).toBe(false);
		// Sin llave y con el motor exigiéndola, igual: no disponible.
		await load_search_params(fake_store([url_row('http://param-meili:7700')]));
		expect(await SearchEngine.ensure_available(true)).toBe(false);
		globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;
		expect(await SearchEngine.ensure_available(true)).toBe(true);
	});

	it('el interruptor en NO apaga el motor aunque haya URL y entorno', async () => {
		process.env.MEILI_URL = 'http://env-meili:7700';
		process.env.MEILI_MASTER_KEY = 'llave-env';
		await load_search_params(
			fake_store([
				{ _id: 'c-on', _ref: 'configuration-search-engine-enabled', value: false, is_active: true } as ImperiumDoc,
				url_row('http://param-meili:7700'),
				key_row(encrypt_search_key('llave-param')),
			]),
		);
		expect(SearchEngine.is_enabled()).toBe(false);
		expect(SearchEngine.source()).toBe('ninguno');
		expect(await SearchEngine.search_ids('pedidos', 'ana')).toBeNull();
	});

	it('un parámetro inactivo no cuenta', async () => {
		process.env.MEILI_URL = 'http://env-meili:7700';
		await load_search_params(fake_store([{ ...url_row('http://param:7700'), is_active: false }]));
		expect(SearchEngine.source()).toBe('env');
	});

	it('con motor fuera de línea el servicio sigue sin lanzar (fallback ILIKE intacto)', async () => {
		await load_search_params(fake_store([url_row('http://param-meili:7700')]));
		globalThis.fetch = (async () => {
			throw new Error('ECONNREFUSED');
		}) as typeof fetch;
		expect(await SearchEngine.search_ids('pedidos', 'ana')).toBeNull();
	});
});

describe('escritura de Parámetros', () => {
	const store = () => fake_store([url_row('http://viejo:7700'), key_row(encrypt_search_key('vieja'))]);

	it('solo el superadministrador: otro usuario recibe 403 y no se guarda nada', async () => {
		for (const id of ['c-url', 'c-key']) {
			const out = await prepare_search_settings_write(store(), patch(id, { value: 'x' }), OTHER, [id], as_json);
			expect(out.denied?.status).toBe(403);
		}
		const del = new Request('http://core.test/api/configuration/id/c-key', { method: 'DELETE' });
		const out = await prepare_search_settings_write(store(), del, OTHER, ['id', 'c-key'], as_json);
		expect(out.denied?.status).toBe(403);
	});

	it('otros parámetros pasan intactos para cualquiera', async () => {
		const rows = [url_row(), key_row(), { _id: 'c-otro', _ref: 'configuration-x', value: 'a' } as ImperiumDoc];
		const req = patch('c-otro', { value: 'b' });
		const out = await prepare_search_settings_write(fake_store(rows), req, OTHER, ['c-otro'], as_json);
		expect(out.denied).toBeNull();
		expect(out.touched).toBe(false);
		expect(out.req).toBe(req);
	});

	it('la llave nueva se guarda cifrada y la URL normalizada', async () => {
		const key = await prepare_search_settings_write(store(), patch('c-key', { value: 'llave-nueva' }), SEED_ADMIN, ['c-key'], as_json);
		expect(key.denied).toBeNull();
		expect(key.touched).toBe(true);
		const sent = (await key.req.json()) as { value: string };
		expect(sent.value).not.toContain('llave-nueva');
		expect(decrypt_search_key(sent.value)).toBe('llave-nueva');

		const url = await prepare_search_settings_write(store(), patch('c-url', { value: ' http://nuevo:7700/ ' }), SEED_ADMIN, ['c-url'], as_json);
		expect(((await url.req.json()) as { value: string }).value).toBe('http://nuevo:7700');
	});

	it('la llave enmascarada conserva la guardada y vacía la quita', async () => {
		const keep = await prepare_search_settings_write(store(), patch('c-key', { value: SEARCH_SECRET_MASK }), SEED_ADMIN, ['c-key'], as_json);
		expect(decrypt_search_key(((await keep.req.json()) as { value: string }).value)).toBe('vieja');
		const clear = await prepare_search_settings_write(store(), patch('c-key', { value: '' }), SEED_ADMIN, ['c-key'], as_json);
		expect(((await clear.req.json()) as { value: string }).value).toBe('');
	});

	it('PUT con el cuerpo completo (con _id) y lote cifran igual', async () => {
		const put = await prepare_search_settings_write(
			store(),
			patch('', { _id: 'c-key', _ref: SEARCH_KEY_REF, name: 'Llave', value: 'por-put' }, 'PUT'),
			SEED_ADMIN,
			[],
			as_json,
		);
		expect(decrypt_search_key(((await put.req.json()) as { value: string }).value)).toBe('por-put');
		const batch = await prepare_search_settings_write(
			store(),
			patch('batch', { rows: [{ _id: 'c-key', value: 'por-lote' }, { _id: 'c-url', value: 'http://lote:7700' }] }, 'PUT'),
			SEED_ADMIN,
			['batch'],
			as_json,
		);
		const body = (await batch.req.json()) as { rows: Array<{ value: string }> };
		expect(decrypt_search_key(body.rows[0]!.value)).toBe('por-lote');
		expect(body.rows[1]!.value).toBe('http://lote:7700');
	});

	it('URL inválida: 400 sin guardar; sin secreto del núcleo: 409 y nunca en claro', async () => {
		const bad = await prepare_search_settings_write(store(), patch('c-url', { value: 'meili' }), SEED_ADMIN, ['c-url'], as_json);
		expect(bad.denied?.status).toBe(400);
		const with_rows = store();
		delete process.env.CORE_SUBJECT_GATEWAY_SECRET;
		const nokey = await prepare_search_settings_write(with_rows, patch('c-key', { value: 'abc' }), SEED_ADMIN, ['c-key'], as_json);
		expect(nokey.denied?.status).toBe(409);
	});

	it('no se renombra una de estas filas para escapar del cifrado', async () => {
		const out = await prepare_search_settings_write(store(), patch('c-key', { _ref: 'configuration-otra', value: 'abc' }), SEED_ADMIN, ['c-key'], as_json);
		expect(out.denied?.status).toBe(400);
	});

	it('un cuerpo que no es JSON y toca estas filas se rechaza', async () => {
		const form = new FormData();
		form.set('imperium-sic__data__', JSON.stringify({ value: 'x' }));
		const req = new Request('http://core.test/api/configuration/c-key', { method: 'PATCH', body: form });
		const out = await prepare_search_settings_write(store(), req, SEED_ADMIN, ['c-key'], as_json);
		// el id del PATCH identifica la fila aunque el cuerpo no mencione su _ref
		expect(out.denied?.status).toBe(415);
	});
});

describe('la llave no sale en claro', () => {
	it('las respuestas de configuration la traen enmascarada (lista, uno y envoltorios)', async () => {
		const token = encrypt_search_key('secreta');
		const body = { data: [{ _id: 'c-key', _ref: SEARCH_KEY_REF, value: token }, { _id: 'c-url', _ref: SEARCH_URL_REF, value: 'http://m:7700' }], total_elementos: 2 };
		const res = await mask_search_key_response(Response.json(body, { headers: { 'content-length': '999' } }));
		const text = await res.text();
		expect(text).not.toContain('secreta');
		expect(text).not.toContain(token);
		const parsed = JSON.parse(text) as { data: Array<{ value: string }> };
		expect(parsed.data[0]!.value).toBe(SEARCH_SECRET_MASK);
		expect(parsed.data[1]!.value).toBe('http://m:7700');
		expect(res.headers.get('content-length')).toBeNull();
	});

	it('una lista proyectada sin _ref también la enmascara (se reconoce por el token)', async () => {
		const token = encrypt_search_key('secreta');
		const res = await mask_search_key_response(
			Response.json({ data: [{ _id: 'c-key', name: 'Llave', value: token }, { _id: 'x', name: 'Otro', value: 'enc:otra-cosa' }] }),
		);
		const text = await res.text();
		expect(text).not.toContain(token);
		const parsed = JSON.parse(text) as { data: Array<{ value: string }> };
		expect(parsed.data[0]!.value).toBe(SEARCH_SECRET_MASK);
		expect(parsed.data[1]!.value).toBe('enc:otra-cosa');
	});

	it('sin llave guardada muestra vacío, y lo ajeno no se toca', async () => {
		const res = await mask_search_key_response(Response.json({ data: [{ _ref: SEARCH_KEY_REF, value: '' }] }));
		expect(((await res.json()) as { data: Array<{ value: string }> }).data[0]!.value).toBe('');
		const other = Response.json({ data: [{ _ref: 'configuration-x', value: 'a' }] });
		expect(await (await mask_search_key_response(other)).json()).toEqual({ data: [{ _ref: 'configuration-x', value: 'a' }] });
	});

	it('el estado dice si hay llave sin mostrarla', async () => {
		const info = await search_status_info(fake_store([url_row('http://m:7700'), key_row(encrypt_search_key('k'))]));
		expect(JSON.stringify(info)).not.toContain('enc:v1');
		expect(info.llave_configurada).toBe(true);
	});
});

describe('Probar conexión', () => {
	const rows = () => [url_row('http://guardada:7700'), key_row(encrypt_search_key('llave-guardada'))];
	function meili(status_for: (path: string, auth: string | null) => number) {
		const calls: Array<{ url: string; auth: string | null }> = [];
		globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
			const auth = new Headers(init?.headers).get('authorization');
			calls.push({ url: String(url), auth });
			const status = status_for(new URL(String(url)).pathname, auth);
			return new Response(JSON.stringify({ status: 'available', pkgVersion: '1.12.0' }), { status });
		}) as typeof fetch;
		return calls;
	}

	it('solo el superadministrador', async () => {
		const out = await test_search_connection(fake_store(rows()), OTHER, {});
		expect(out.status).toBe(403);
	});

	it('sin cuerpo prueba lo guardado y no devuelve la llave', async () => {
		const calls = meili(() => 200);
		const out = await test_search_connection(fake_store(rows()), SEED_ADMIN, {});
		expect(out).toMatchObject({ status: 200, ok: true, version: '1.12.0' });
		expect(calls[0]).toEqual({ url: 'http://guardada:7700/health', auth: 'Bearer llave-guardada' });
		expect(JSON.stringify(out)).not.toContain('llave-guardada');
	});

	it('con lo que escribe el formulario, y la llave enmascarada usa la guardada', async () => {
		const calls = meili(() => 200);
		await test_search_connection(fake_store(rows()), SEED_ADMIN, { url: 'http://otra:7700/', key: SEARCH_SECRET_MASK });
		expect(calls[0]).toEqual({ url: 'http://otra:7700/health', auth: 'Bearer llave-guardada' });
		await test_search_connection(fake_store(rows()), SEED_ADMIN, { url: 'http://otra:7700', key: 'escrita' });
		expect(calls[2]!.auth).toBe('Bearer escrita');
	});

	it('llave rechazada, motor caído y URL mala dicen qué pasó', async () => {
		meili((path) => (path === '/version' ? 401 : 200));
		const rejected = await test_search_connection(fake_store(rows()), SEED_ADMIN, {});
		expect(rejected).toMatchObject({ ok: false });
		expect(rejected.message).toContain('rechazó la llave');
		globalThis.fetch = (async () => {
			throw new Error('ECONNREFUSED');
		}) as typeof fetch;
		const down = await test_search_connection(fake_store(rows()), SEED_ADMIN, {});
		expect(down.ok).toBe(false);
		expect(down.message).toContain('ECONNREFUSED');
		expect((await test_search_connection(fake_store(rows()), SEED_ADMIN, { url: 'nada' })).status).toBe(400);
		expect((await test_search_connection(fake_store([]), SEED_ADMIN, {})).ok).toBe(false);
	});
});

describe('contrato con el front', () => {
	it('el front usa las mismas refs y el parámetro de la llave es de contraseña, sembrado en el snapshot', () => {
		const front = readFileSync(
			new URL('../../../../frontend/src/app/components/configuration/configuration-select-items.ts', import.meta.url),
			'utf8',
		);
		expect(front).toContain(`'${SEARCH_URL_REF}'`);
		expect(front).toContain(`'${SEARCH_KEY_REF}'`);
		const seeds = JSON.parse(
			readFileSync(new URL('./configuration-parameter-seeds.json', import.meta.url), 'utf8'),
		) as Array<{ _ref: string; type?: string; value?: unknown }>;
		expect(seeds.find((row) => row._ref === SEARCH_KEY_REF)).toMatchObject({ type: 'password', value: '' });
		expect(seeds.find((row) => row._ref === SEARCH_URL_REF)).toMatchObject({ type: 'text', value: '' });
		expect(seeds.find((row) => row._ref === 'configuration-search-engine-enabled')).toMatchObject({
			type: 'switch',
			value: true,
		});
		expect(front).toContain('configuration-search-engine-enabled');
	});
});

describe('siembra idempotente deja Meilisearch activo (#445)', () => {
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

	it('rellena URL y llave vacías una sola vez y no pisa lo que ya se guardó', async () => {
		process.env.MEILI_URL = 'http://meilisearch:7700';
		process.env.MEILI_MASTER_KEY = 'llave-del-despliegue';
		const warned: string[] = [];
		const original = console.warn;
		console.warn = (...args: unknown[]) => {
			warned.push(args.map(String).join(' '));
		};
		try {
			const store = memory_store([url_row(''), key_row('')]);
			const first = await ensure_search_engine_defaults(store as unknown as ImperiumStore);
			expect(first).toContain('configuration-search-engine-enabled');
			expect(first).toContain(SEARCH_URL_REF);
			expect(first).toContain(SEARCH_KEY_REF);
			const url = store.rows.find((row) => row._ref === SEARCH_URL_REF);
			const key = store.rows.find((row) => row._ref === SEARCH_KEY_REF);
			const enabled = store.rows.find((row) => row._ref === 'configuration-search-engine-enabled');
			expect(url?.value).toBe('http://meilisearch:7700');
			expect(String(key?.value)).not.toContain('llave-del-despliegue');
			expect(decrypt_search_key(key?.value)).toBe('llave-del-despliegue');
			expect(enabled?.value).toBe(true);
			expect(warned.join('\n')).not.toContain('llave-del-despliegue');

			await store.update('configuration', String(url?._id), { value: 'http://custom:7700' });
			const second = await ensure_search_engine_defaults(store as unknown as ImperiumStore);
			expect(second).toEqual([]);
			expect(store.rows.find((row) => row._ref === SEARCH_URL_REF)?.value).toBe('http://custom:7700');
		} finally {
			console.warn = original;
		}
	});

	it('con el interruptor en NO no vuelve a rellenar la URL', async () => {
		process.env.MEILI_URL = 'http://meilisearch:7700';
		const store = memory_store([
			{ _id: 'c-on', _ref: 'configuration-search-engine-enabled', value: false, is_active: true } as ImperiumDoc,
			url_row(''),
		]);
		const filled = await ensure_search_engine_defaults(store as unknown as ImperiumStore);
		expect(filled).not.toContain(SEARCH_URL_REF);
		expect(store.rows.find((row) => row._ref === SEARCH_URL_REF)?.value).toBe('');
	});
});
