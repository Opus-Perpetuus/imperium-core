import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, test } from 'bun:test';
import { GENERIC_CREDENTIALS_MESSAGE } from '@opus-perpetuus/imperium-core-kit';
import { handle_auth, is_auth_login_post, is_public_auth_get, login_with_google, user_for_session_id } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import {
	GOOGLE_JWKS_URL,
	google_id_token_verifier,
	google_login_config,
	type Fetch,
	type GoogleLoginDeps,
} from './google-login.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc & { _id: string };

const ORQ = 'http://orquestador:3200';
const CLIENT_ID = 'cliente-web.apps.googleusercontent.com';
const TOKEN = 'token-de-sincronizacion-de-prueba-0123456789';

function fixture() {
	const data: Record<string, Row[]> = {
		user: [
			{ _id: 'u-1', _ref: 'user-menu-management-0', email: 'admin@local', type: 'internal', is_active: true },
			{ _id: 'u-2', email: 'baja@local', type: 'internal', is_active: false },
			{ _id: 'u-3', email: 'cliente@local', type: 'external', is_active: true },
			{ _id: 'u-4', email: 'gafete@local', type: 'internal', is_active: true, login_mode: 'badge_only' },
		],
	};
	const rows = (resource: string) => (data[resource] ??= []);
	const matches = (row: Row, where: Record<string, unknown>) =>
		Object.entries(where).every(([k, v]) => row[k] === v);
	const store = {
		has: (resource: string) => resource in data,
		available_mongoose_models: () => [],
		is_model_installed: () => true,
		async find_where(resource: string, where: Record<string, unknown>) {
			return rows(resource).find((row) => matches(row, where)) ?? null;
		},
		async find_id(resource: string, id: string) {
			return rows(resource).find((row) => row._id === id) ?? null;
		},
		async insert(resource: string, doc: Record<string, unknown>) {
			const row = { ...doc, _id: `${resource}-${rows(resource).length + 1}` } as Row;
			rows(resource).push(row);
			return row;
		},
		async *scan(resource: string, opts: { mongo_match?: Record<string, unknown> }) {
			yield rows(resource).filter((row) => matches(row, opts.mongo_match ?? {}));
		},
	};
	const sessions = new Map<string, ImperiumDoc>();
	const attempts: unknown[][] = [];
	const sql = {
		async unsafe(q: string, params: unknown[] = []) {
			if (q.includes('INSERT INTO public.imperium_sessions')) {
				sessions.set(String(params[0]), JSON.parse(String(params[1])) as ImperiumDoc);
				return [];
			}
			if (q.includes('INSERT INTO public.imperium_auth_attempts')) {
				attempts.push(params);
				return [];
			}
			return [];
		},
	};
	return { store: store as unknown as ImperiumStore, sql: sql as unknown as Bun.SQL, sessions, attempts };
}

type Fixture = ReturnType<typeof fixture>;

function orquestador(tickets: Record<string, string>) {
	const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
	const fetch_fn: Fetch = async (url, init) => {
		const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
		calls.push({ url, auth: new Headers(init?.headers).get('authorization'), body });
		const email = tickets[String(body.ticket)];
		if (!email) return Response.json({ error: 'invalid_or_expired_ticket' }, { status: 401 });
		delete tickets[String(body.ticket)];
		return Response.json({ ok: true, email, tenant_id: body.tenant_id ?? 'alfa', google_sub: 's-1' });
	};
	return { fetch_fn, calls };
}

function llaves() {
	const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
	let jwks_calls = 0;
	const fetch_fn: Fetch = async (url) => {
		expect(url).toBe(GOOGLE_JWKS_URL);
		jwks_calls += 1;
		return Response.json({ keys: [jwk] }, { headers: { 'cache-control': 'public, max-age=600' } });
	};
	return { privateKey, fetch_fn, jwks_calls: () => jwks_calls };
}

function firmar(privateKey: KeyObject, claims: Record<string, unknown>, kid = 'k1'): string {
	const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
	const head = `${b64({ alg: 'RS256', kid, typ: 'JWT' })}.${b64(claims)}`;
	return `${head}.${sign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`;
}

function claims(extra: Record<string, unknown> = {}) {
	return {
		iss: 'https://accounts.google.com',
		aud: CLIENT_ID,
		sub: '1234567890',
		email: 'Admin@Local',
		email_verified: true,
		exp: Math.floor(Date.now() / 1000) + 300,
		...extra,
	};
}

function deps(env: Record<string, string>, extra: Partial<GoogleLoginDeps> = {}): GoogleLoginDeps {
	return {
		config: google_login_config(env),
		fetch: async () => {
			throw new Error('sin red en pruebas');
		},
		verify_id_token: async () => {
			throw new Error('sin verificador en pruebas');
		},
		...extra,
	};
}

const ENV_TICKET = {
	IMPERIUM_ORQUESTADOR_URL: ORQ,
	IMPERIUM_ORQUESTADOR_SYNC_TOKEN: TOKEN,
	IMPERIUM_ORQUESTADOR_TENANT_SLUG: 'alfa',
};

async function post(f: Fixture, body: Record<string, unknown>, d: GoogleLoginDeps) {
	const req = new Request('http://core/api/auth/google', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	const res = await login_with_google(f.store, f.sql, req, d);
	const cookie = res.headers.get('set-cookie') ?? '';
	const sid = decodeURIComponent(cookie.match(/connect\.sid=([^;]*)/)?.[1] ?? '');
	return { status: res.status, body: (await res.json()) as Record<string, unknown>, sid, cookie };
}

describe('POST /api/auth/google con ticket del orquestador', () => {
	test('ticket válido: lo consume con Bearer y tenant_id y abre la sesión normal', async () => {
		const f = fixture();
		const orq = orquestador({ 't-ok': 'ADMIN@local' });
		const res = await post(f, { ticket: 't-ok' }, deps(ENV_TICKET, { fetch: orq.fetch_fn }));
		expect(res.status).toBe(200);
		expect(orq.calls).toEqual([
			{
				url: `${ORQ}/internal/auth/google/tickets/consume`,
				auth: `Bearer ${TOKEN}`,
				body: { ticket: 't-ok', tenant_id: 'alfa' },
			},
		]);
		expect(Object.keys(res.body).sort()).toEqual(['access_rights', 'destination', 'menus', 'user']);
		expect((res.body.user as ImperiumDoc).email).toBe('admin@local');
		expect((res.body.user as ImperiumDoc).password).toBeUndefined();
		expect(res.cookie).toContain('HttpOnly');
		expect(res.sid).not.toBe('');
		expect(f.sessions.get(res.sid)?._id).toBe('u-1');
		expect((await user_for_session_id(f.sql, res.sid))?._id).toBe('u-1');
	});

	test('ticket inválido o ya usado: 401 en español y sin sesión', async () => {
		const f = fixture();
		const orq = orquestador({ 't-uno': 'admin@local' });
		const d = deps(ENV_TICKET, { fetch: orq.fetch_fn });
		expect((await post(f, { ticket: 't-uno' }, d)).status).toBe(200);
		for (const ticket of ['t-uno', 'no-existe']) {
			const res = await post(f, { ticket }, d);
			expect(res.status).toBe(401);
			expect(res.body.error).toBe('invalid_or_expired_ticket');
			expect(String(res.body.message)).toContain('Google');
			expect(res.sid).toBe('');
		}
	});

	test('sin slug no manda tenant_id; orquestador caído da 502 controlado', async () => {
		const f = fixture();
		const orq = orquestador({ 't-ok': 'admin@local' });
		const env = { IMPERIUM_ORQUESTADOR_URL: `${ORQ}/`, IMPERIUM_ORQUESTADOR_SYNC_TOKEN: TOKEN };
		expect((await post(f, { ticket: 't-ok' }, deps(env, { fetch: orq.fetch_fn }))).status).toBe(200);
		expect(orq.calls[0]?.body).toEqual({ ticket: 't-ok' });
		const caido = await post(f, { ticket: 'x' }, deps(env));
		expect(caido.status).toBe(502);
		expect(caido.body.error).toBe('orquestador_unavailable');
	});
});

describe('POST /api/auth/google con id_token', () => {
	const ENV = { IMPERIUM_GOOGLE_CLIENT_ID: CLIENT_ID };

	test('id_token válido (RS256 contra JWKS de Google) abre la sesión', async () => {
		const k = llaves();
		const verify_id_token = google_id_token_verifier({ fetch: k.fetch_fn });
		const f = fixture();
		const d = deps(ENV, { verify_id_token });
		const res = await post(f, { id_token: firmar(k.privateKey, claims()) }, d);
		expect(res.status).toBe(200);
		expect((res.body.user as ImperiumDoc)._id).toBe('u-1');
		expect(res.sid).not.toBe('');
		expect((await post(f, { id_token: firmar(k.privateKey, claims()) }, d)).status).toBe(200);
		expect(k.jwks_calls()).toBe(1);
	});

	test('firma, aud, iss, exp, email_verified o kid inválidos dan 401', async () => {
		const k = llaves();
		const otro = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
		const verify_id_token = google_id_token_verifier({ fetch: k.fetch_fn });
		const f = fixture();
		const d = deps(ENV, { verify_id_token });
		const malos = [
			firmar(otro, claims()),
			firmar(k.privateKey, claims({ aud: 'otro-cliente' })),
			firmar(k.privateKey, claims({ iss: 'https://evil.example' })),
			firmar(k.privateKey, claims({ exp: Math.floor(Date.now() / 1000) - 10 })),
			firmar(k.privateKey, claims({ email_verified: false })),
			firmar(k.privateKey, claims(), 'kid-desconocido'),
			'no.es-un.jwt!',
		];
		for (const id_token of malos) {
			const res = await post(f, { id_token }, d);
			expect(res.status).toBe(401);
			expect(res.body.error).toBe('invalid_id_token');
			expect(res.sid).toBe('');
		}
		expect(f.sessions.size).toBe(0);
	});

	test('Google inaccesible responde 502 sin romper', async () => {
		const verify_id_token = google_id_token_verifier({
			fetch: async () => {
				throw new Error('ECONNREFUSED');
			},
		});
		const k = llaves();
		const res = await post(fixture(), { id_token: firmar(k.privateKey, claims()) }, deps(ENV, { verify_id_token }));
		expect(res.status).toBe(502);
		expect(res.body.error).toBe('google_unavailable');
	});
});

describe('POST /api/auth/google: configuración y usuarios', () => {
	test('sin ninguna vía configurada responde 503 google_login_not_configured', async () => {
		const f = fixture();
		for (const body of [{ ticket: 't' }, { id_token: 'a.b.c' }, {}]) {
			const res = await post(f, body, deps({}));
			expect(res.status).toBe(503);
			expect(res.body.error).toBe('google_login_not_configured');
		}
		expect((await post(f, { id_token: 'a.b.c' }, deps(ENV_TICKET))).status).toBe(503);
		expect((await post(f, {}, deps(ENV_TICKET))).status).toBe(400);
	});

	test('usuario inexistente, inactivo o externo: 401 genérico sin sesión', async () => {
		const f = fixture();
		const orq = orquestador({ a: 'nadie@local', b: 'baja@local', c: 'cliente@local' });
		const d = deps(ENV_TICKET, { fetch: orq.fetch_fn });
		for (const ticket of ['a', 'b', 'c']) {
			const res = await post(f, { ticket }, d);
			expect(res.status).toBe(401);
			expect(res.body.message).toBe(GENERIC_CREDENTIALS_MESSAGE);
			expect(res.sid).toBe('');
		}
		expect(f.sessions.size).toBe(0);
	});

	test('usuario «solo gafete» (#343) queda bloqueado igual que con contraseña', async () => {
		const f = fixture();
		const orq = orquestador({ g: 'gafete@local' });
		const res = await post(f, { ticket: 'g' }, deps(ENV_TICKET, { fetch: orq.fetch_fn }));
		expect(res.status).toBe(403);
		expect(res.body.error).toBe('badge_only_user');
		expect(res.sid).toBe('');
		expect(f.attempts[0]?.[0]).toBe('google');
	});
});

describe('ruteo de /api/auth/google', () => {
	const vars = [
		'IMPERIUM_ORQUESTADOR_URL',
		'IMPERIUM_ORQUESTADOR_SYNC_TOKEN',
		'IMPERIUM_ORQUESTADOR_TENANT_SLUG',
		'IMPERIUM_ORQUESTADOR_PUBLIC_URL',
		'IMPERIUM_GOOGLE_CLIENT_ID',
	];
	const previos = Object.fromEntries(vars.map((k) => [k, process.env[k]]));
	afterEach(() => {
		for (const k of vars) {
			if (previos[k] === undefined) delete process.env[k];
			else process.env[k] = previos[k];
		}
	});

	test('POST es login anónimo y GET es público', () => {
		const req = (method: string, path: string) => new Request(`http://t${path}`, { method });
		expect(is_auth_login_post(req('POST', '/api/auth/google'))).toBe(true);
		expect(is_auth_login_post(req('POST', '/auth/google'))).toBe(true);
		expect(is_public_auth_get(req('GET', '/api/auth/google'))).toBe(true);
		expect(is_auth_login_post(req('GET', '/api/auth/google'))).toBe(false);
	});

	test('handle_auth sin configuración: POST 503 y GET deshabilitado', async () => {
		for (const k of vars) delete process.env[k];
		const f = fixture();
		const post_req = new Request('http://core/auth/google', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ticket: 't' }),
		});
		const res = await handle_auth(f.store, f.sql, post_req, new URL(post_req.url));
		expect(res?.status).toBe(503);
		const get_req = new Request('http://core/auth/google');
		const status = await handle_auth(f.store, f.sql, get_req, new URL(get_req.url));
		expect(await status?.json()).toEqual({ enabled: false, authorize_url: null });
	});

	test('GET arma la URL de Google hacia el callback público del orquestador', async () => {
		for (const k of vars) delete process.env[k];
		Object.assign(process.env, ENV_TICKET, {
			IMPERIUM_GOOGLE_CLIENT_ID: CLIENT_ID,
			IMPERIUM_ORQUESTADOR_PUBLIC_URL: 'https://acceso.example.com/',
		});
		const f = fixture();
		const req = new Request('http://core/auth/google');
		const body = (await (await handle_auth(f.store, f.sql, req, new URL(req.url)))?.json()) as {
			enabled: boolean;
			authorize_url: string;
		};
		expect(body.enabled).toBe(true);
		const url = new URL(body.authorize_url);
		expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
		expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
		expect(url.searchParams.get('redirect_uri')).toBe('https://acceso.example.com/auth/google/callback');
		expect(url.searchParams.get('response_type')).toBe('code');
		expect(body.authorize_url).not.toContain(TOKEN);
	});
});
