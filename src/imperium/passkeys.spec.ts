import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { create_session, handle_auth, is_auth_login_post } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import { passkey_config } from './passkeys.ts';
import type { ImperiumStore } from './store.ts';

afterEach(() => setSystemTime());

const HOST = 'imperium.test';
const ORIGIN = `https://${HOST}`;

type PasskeyRow = {
	id: string;
	user_id: string;
	credential_id: string;
	public_key: string;
	counter: number;
	transports: string;
	device_type: string;
	backed_up: boolean;
	name: string;
	created_at: string;
	last_used_at: string | null;
};

type ChallengeRow = { id: string; kind: string; challenge: string; user_id: string | null; exp: number };

function cbor(value: unknown): Buffer {
	const head = (major: number, n: number) => {
		if (n < 24) return Buffer.from([(major << 5) | n]);
		if (n < 256) return Buffer.from([(major << 5) | 24, n]);
		const b = Buffer.alloc(3);
		b[0] = (major << 5) | 25;
		b.writeUInt16BE(n, 1);
		return b;
	};
	if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
	if (typeof value === 'string') {
		const b = Buffer.from(value, 'utf8');
		return Buffer.concat([head(3, b.length), b]);
	}
	if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
	const entries = value instanceof Map ? [...value.entries()] : Object.entries(value as object);
	return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest();

function flags(): number {
	return 0x01 | 0x04;
}

function counter_bytes(n: number): Buffer {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n);
	return b;
}

class Authenticator {
	readonly credential_id = crypto.getRandomValues(new Uint8Array(16));
	private readonly key: KeyObject;
	private readonly cose: Buffer;
	counter = 0;

	constructor() {
		const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
		this.key = privateKey;
		const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
		this.cose = cbor(
			new Map<number, unknown>([
				[1, 2],
				[3, -7],
				[-1, 1],
				[-2, new Uint8Array(Buffer.from(jwk.x, 'base64url'))],
				[-3, new Uint8Array(Buffer.from(jwk.y, 'base64url'))],
			]),
		);
	}

	get id(): string {
		return b64u(Buffer.from(this.credential_id));
	}

	create(challenge: string, opts: { origin?: string; rp_id?: string } = {}) {
		const client = JSON.stringify({ type: 'webauthn.create', challenge, origin: opts.origin ?? ORIGIN, crossOrigin: false });
		const id_len = Buffer.alloc(2);
		id_len.writeUInt16BE(this.credential_id.length);
		const auth_data = Buffer.concat([
			sha256(opts.rp_id ?? HOST),
			Buffer.from([flags() | 0x40]),
			counter_bytes(this.counter),
			Buffer.alloc(16),
			id_len,
			Buffer.from(this.credential_id),
			this.cose,
		]);
		const attestation = cbor({ fmt: 'none', attStmt: {}, authData: new Uint8Array(auth_data) });
		return {
			id: this.id,
			rawId: this.id,
			type: 'public-key',
			response: { clientDataJSON: b64u(client), attestationObject: b64u(attestation), transports: ['internal'] },
			clientExtensionResults: {},
		};
	}

	get(challenge: string, opts: { origin?: string; rp_id?: string; counter?: number } = {}) {
		this.counter = opts.counter ?? this.counter + 1;
		const client = JSON.stringify({ type: 'webauthn.get', challenge, origin: opts.origin ?? ORIGIN, crossOrigin: false });
		const auth_data = Buffer.concat([sha256(opts.rp_id ?? HOST), Buffer.from([flags()]), counter_bytes(this.counter)]);
		const signature = sign('sha256', Buffer.concat([auth_data, sha256(client)]), this.key);
		return {
			id: this.id,
			rawId: this.id,
			type: 'public-key',
			response: {
				clientDataJSON: b64u(client),
				authenticatorData: b64u(auth_data),
				signature: b64u(signature),
			},
			clientExtensionResults: {},
		};
	}
}

function fixture() {
	const users: ImperiumDoc[] = [
		{ _id: 'u-admin', _ref: 'user-menu-management-0', email: 'admin@local', name: 'Admin', type: 'internal', is_active: true, password: 'hash' },
		{ _id: 'u-otro', email: 'otro@local', type: 'internal', is_active: true },
		{ _id: 'u-inactivo', email: 'inactivo@local', type: 'internal', is_active: false },
		{ _id: 'u-gafete', email: 'gafete@local', type: 'internal', is_active: true, login_mode: 'badge_only' },
	];
	const passkeys: PasskeyRow[] = [];
	const challenges: ChallengeRow[] = [];
	const sessions = new Map<string, { payload: ImperiumDoc; exp: number }>();
	const attempts: unknown[][] = [];
	const store = {
		async find_id(_resource: string, id: string) {
			return users.find((u) => u._id === id) ?? null;
		},
		async find_where(_resource: string, where: Record<string, unknown>) {
			return users.find((u) => u.email === where.email) ?? null;
		},
		has: () => false,
		available_mongoose_models: () => [],
		is_model_installed: () => true,
	} as unknown as ImperiumStore;
	const select = (row: PasskeyRow) => ({ ...row });
	const sql = {
		async unsafe(query: string, params: unknown[] = []) {
			if (query.includes('CREATE ')) return [];
			if (query.includes('user_passkey_challenge')) {
				if (query.includes('expires_at < now()')) {
					const keep = challenges.filter((c) => c.exp >= Date.now());
					challenges.splice(0, challenges.length, ...keep);
					return [];
				}
				if (query.startsWith('INSERT')) {
					challenges.push({
						id: String(params[0]),
						kind: String(params[1]),
						challenge: String(params[2]),
						user_id: (params[3] as string | null) ?? null,
						exp: Number(params[4]),
					});
					return [];
				}
				const i = challenges.findIndex((c) => c.id === params[0] && c.kind === params[1]);
				if (i < 0) return [];
				const [row] = challenges.splice(i, 1);
				return [{ challenge: row!.challenge, user_id: row!.user_id, exp: row!.exp }];
			}
			if (query.includes('public.user_passkey')) {
				if (query.trim().startsWith('INSERT')) {
					if (passkeys.some((p) => p.credential_id === params[2])) return [];
					const row: PasskeyRow = {
						id: String(params[0]),
						user_id: String(params[1]),
						credential_id: String(params[2]),
						public_key: String(params[3]),
						counter: Number(params[4]),
						transports: String(params[5]),
						device_type: String(params[6]),
						backed_up: Boolean(params[7]),
						name: String(params[8]),
						created_at: new Date().toISOString(),
						last_used_at: null,
					};
					passkeys.push(row);
					return [{ id: row.id, name: row.name, device_type: row.device_type, backed_up: row.backed_up, created_at: row.created_at }];
				}
				if (query.trim().startsWith('DELETE')) {
					const i = passkeys.findIndex((p) => p.id === params[0] && p.user_id === params[1]);
					if (i < 0) return [];
					passkeys.splice(i, 1);
					return [{ id: params[0] }];
				}
				if (query.trim().startsWith('UPDATE')) {
					const row = passkeys.find((p) => p.id === params[0])!;
					row.counter = Number(params[1]);
					row.last_used_at = new Date().toISOString();
					return [];
				}
				if (query.includes('WHERE credential_id')) {
					return passkeys.filter((p) => p.credential_id === params[0]).map(select);
				}
				const own = passkeys.filter((p) => p.user_id === params[0]);
				if (query.includes('ORDER BY')) {
					return own.map(({ id, name, device_type, backed_up, transports, created_at, last_used_at }) => ({
						id,
						name,
						device_type,
						backed_up,
						transports,
						created_at,
						last_used_at,
					}));
				}
				return own.map(select);
			}
			if (query.includes('imperium_sessions')) {
				if (query.trim().startsWith('INSERT')) {
					sessions.set(String(params[0]), { payload: JSON.parse(String(params[1])), exp: Number(params[2]) });
					return [];
				}
				const s = sessions.get(String(params[0]));
				return s ? [{ payload: s.payload, exp: s.exp }] : [];
			}
			if (query.includes('imperium_system_flag')) return [{ enabled: true }];
			if (query.includes('imperium_auth_attempts')) {
				attempts.push(params);
				return [];
			}
			return [];
		},
	} as unknown as Bun.SQL;
	return { users, passkeys, challenges, sessions, attempts, store, sql };
}

type Fx = ReturnType<typeof fixture>;

async function call(fx: Fx, method: string, path: string, body?: unknown, cookie = '') {
	const headers: Record<string, string> = { origin: ORIGIN };
	if (body !== undefined) headers['content-type'] = 'application/json';
	if (cookie) headers.cookie = cookie;
	const req = new Request(`${ORIGIN}/api${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const res = (await handle_auth(fx.store, fx.sql, req, new URL(`${ORIGIN}${path}`)))!;
	return { res, body: (await res.json()) as Record<string, any> };
}

async function login_cookie(fx: Fx, user_id: string): Promise<string> {
	const user = fx.users.find((u) => u._id === user_id)!;
	const session = await create_session(fx.sql, { ...user });
	return `connect.sid=${session.id}`;
}

async function register(fx: Fx, cookie: string, auth = new Authenticator(), name = 'Laptop') {
	const opts = await call(fx, 'POST', '/auth/passkeys/register/options', {}, cookie);
	expect(opts.res.status).toBe(200);
	const verify = await call(
		fx,
		'POST',
		'/auth/passkeys/register/verify',
		{ challenge_id: opts.body.challenge_id, response: auth.create(opts.body.options.challenge), name },
		cookie,
	);
	return { auth, opts, verify };
}

async function login(fx: Fx, auth: Authenticator, opts: Parameters<Authenticator['get']>[1] = {}) {
	const options = await call(fx, 'POST', '/auth/passkeys/login/options', {});
	expect(options.res.status).toBe(200);
	return call(fx, 'POST', '/auth/passkeys/login/verify', {
		challenge_id: options.body.challenge_id,
		response: auth.get(options.body.options.challenge, opts),
	});
}

describe('passkeys: endpoints autenticados', () => {
	test('sin sesión responden 401', async () => {
		const fx = fixture();
		for (const [method, path] of [
			['POST', '/auth/passkeys/register/options'],
			['POST', '/auth/passkeys/register/verify'],
			['GET', '/auth/passkeys'],
			['DELETE', '/auth/passkeys/abc'],
		] as const) {
			const { res, body } = await call(fx, method, path, method === 'POST' ? {} : undefined);
			expect(res.status).toBe(401);
			expect(body.code).toBe('sin_sesion');
		}
	});

	test('registra, lista sin llave pública y excluye la ya registrada', async () => {
		const fx = fixture();
		const cookie = await login_cookie(fx, 'u-admin');
		const { auth, opts, verify } = await register(fx, cookie);
		expect(opts.body.options.rp.id).toBe(HOST);
		expect(opts.body.options.authenticatorSelection.residentKey).toBe('preferred');
		expect(opts.body.options.authenticatorSelection.userVerification).toBe('required');
		expect(verify.res.status).toBe(201);
		expect(verify.body.passkey.name).toBe('Laptop');
		expect(fx.passkeys).toHaveLength(1);
		expect(fx.passkeys[0]!.credential_id).toBe(auth.id);
		expect(fx.passkeys[0]!.user_id).toBe('u-admin');

		const list = await call(fx, 'GET', '/auth/passkeys', undefined, cookie);
		expect(list.res.status).toBe(200);
		expect(list.body.passkeys).toHaveLength(1);
		expect(list.body.passkeys[0].transports).toEqual(['internal']);
		expect(JSON.stringify(list.body)).not.toContain('public_key');

		const again = await call(fx, 'POST', '/auth/passkeys/register/options', {}, cookie);
		expect(again.body.options.excludeCredentials.map((c: { id: string }) => c.id)).toEqual([auth.id]);
	});

	test('la misma credencial no se registra dos veces', async () => {
		const fx = fixture();
		const cookie = await login_cookie(fx, 'u-admin');
		const { auth } = await register(fx, cookie);
		const { verify } = await register(fx, cookie, auth);
		expect(verify.res.status).toBe(409);
	});

	test('revoca la propia; la ajena responde 404', async () => {
		const fx = fixture();
		const admin = await login_cookie(fx, 'u-admin');
		const otro = await login_cookie(fx, 'u-otro');
		await register(fx, admin);
		const id = fx.passkeys[0]!.id;
		const ajena = await call(fx, 'DELETE', `/auth/passkeys/${id}`, undefined, otro);
		expect(ajena.res.status).toBe(404);
		expect(fx.passkeys).toHaveLength(1);
		const propia = await call(fx, 'DELETE', `/auth/passkeys/${id}`, undefined, admin);
		expect(propia.res.status).toBe(200);
		expect(fx.passkeys).toHaveLength(0);
	});

	test('un challenge de registro de otro usuario no sirve', async () => {
		const fx = fixture();
		const admin = await login_cookie(fx, 'u-admin');
		const otro = await login_cookie(fx, 'u-otro');
		const opts = await call(fx, 'POST', '/auth/passkeys/register/options', {}, admin);
		const verify = await call(
			fx,
			'POST',
			'/auth/passkeys/register/verify',
			{ challenge_id: opts.body.challenge_id, response: new Authenticator().create(opts.body.options.challenge) },
			otro,
		);
		expect(verify.res.status).toBe(400);
		expect(verify.body.code).toBe('challenge_invalido');
		expect(fx.passkeys).toHaveLength(0);
	});
});

describe('passkeys: inicio de sesión', () => {
	test('abre la sesión normal y actualiza counter y last_used_at', async () => {
		const fx = fixture();
		const { auth } = await register(fx, await login_cookie(fx, 'u-admin'));
		const { res, body } = await login(fx, auth);
		expect(res.status).toBe(200);
		expect(body.user._id).toBe('u-admin');
		expect(body.user.password).toBeUndefined();
		expect(body.destination).toBeTruthy();
		expect(Array.isArray(body.menus)).toBe(true);
		expect(body.access_rights.access_granted).toBe(true);
		const cookie = res.headers.get('set-cookie') ?? '';
		expect(cookie).toContain('connect.sid=');
		expect(cookie).toContain('HttpOnly');
		expect(fx.passkeys[0]!.counter).toBe(1);
		expect(fx.passkeys[0]!.last_used_at).not.toBeNull();

		const me = await call(fx, 'GET', '/auth', undefined, cookie.split(';')[0]!);
		expect(me.res.status).toBe(200);
		expect(me.body._id).toBe('u-admin');
	});

	test('el challenge es de un solo uso, también si la verificación falla', async () => {
		const fx = fixture();
		const { auth } = await register(fx, await login_cookie(fx, 'u-admin'));
		const options = await call(fx, 'POST', '/auth/passkeys/login/options', {});
		const challenge_id = options.body.challenge_id;
		const malo = await call(fx, 'POST', '/auth/passkeys/login/verify', {
			challenge_id,
			response: auth.get(options.body.options.challenge, { origin: 'https://evil.test' }),
		});
		expect(malo.res.status).toBe(401);
		const reuso = await call(fx, 'POST', '/auth/passkeys/login/verify', {
			challenge_id,
			response: auth.get(options.body.options.challenge),
		});
		expect(reuso.res.status).toBe(400);
		expect(reuso.body.code).toBe('challenge_invalido');
		expect(reuso.res.headers.get('set-cookie')).toBeNull();
	});

	test('un challenge ya usado con éxito no se reusa', async () => {
		const fx = fixture();
		const { auth } = await register(fx, await login_cookie(fx, 'u-admin'));
		const options = await call(fx, 'POST', '/auth/passkeys/login/options', {});
		const payload = { challenge_id: options.body.challenge_id, response: auth.get(options.body.options.challenge) };
		expect((await call(fx, 'POST', '/auth/passkeys/login/verify', payload)).res.status).toBe(200);
		const reuso = await call(fx, 'POST', '/auth/passkeys/login/verify', payload);
		expect(reuso.res.status).toBe(400);
		expect(reuso.body.code).toBe('challenge_invalido');
	});

	test('el challenge vencido se rechaza', async () => {
		const fx = fixture();
		const { auth } = await register(fx, await login_cookie(fx, 'u-admin'));
		const options = await call(fx, 'POST', '/auth/passkeys/login/options', {});
		setSystemTime(new Date(Date.now() + 301_000));
		const { res, body } = await call(fx, 'POST', '/auth/passkeys/login/verify', {
			challenge_id: options.body.challenge_id,
			response: auth.get(options.body.options.challenge),
		});
		expect(res.status).toBe(400);
		expect(body.code).toBe('challenge_vencido');
		expect(fx.challenges).toHaveLength(0);
	});

	test('counter repetido (replay / clon) se rechaza', async () => {
		const fx = fixture();
		const { auth } = await register(fx, await login_cookie(fx, 'u-admin'));
		expect((await login(fx, auth, { counter: 5 })).res.status).toBe(200);
		const replay = await login(fx, auth, { counter: 5 });
		expect(replay.res.status).toBe(401);
		const menor = await login(fx, auth, { counter: 3 });
		expect(menor.res.status).toBe(401);
		expect(fx.passkeys[0]!.counter).toBe(5);
		expect((await login(fx, auth, { counter: 6 })).res.status).toBe(200);
	});

	test('origin o rpID incorrecto se rechaza', async () => {
		const fx = fixture();
		const { auth } = await register(fx, await login_cookie(fx, 'u-admin'));
		const origin = await login(fx, auth, { origin: 'https://evil.test' });
		expect(origin.res.status).toBe(401);
		const rp = await login(fx, auth, { rp_id: 'evil.test' });
		expect(rp.res.status).toBe(401);
		expect(fx.passkeys[0]!.counter).toBe(0);
	});

	test('el registro con origin incorrecto no guarda la passkey', async () => {
		const fx = fixture();
		const cookie = await login_cookie(fx, 'u-admin');
		const opts = await call(fx, 'POST', '/auth/passkeys/register/options', {}, cookie);
		const verify = await call(
			fx,
			'POST',
			'/auth/passkeys/register/verify',
			{
				challenge_id: opts.body.challenge_id,
				response: new Authenticator().create(opts.body.options.challenge, { origin: 'https://evil.test' }),
			},
			cookie,
		);
		expect(verify.res.status).toBe(400);
		expect(fx.passkeys).toHaveLength(0);
	});

	test('credencial desconocida, usuario inactivo y «solo gafete» no entran', async () => {
		const fx = fixture();
		expect((await login(fx, new Authenticator())).res.status).toBe(401);

		const inactivo = new Authenticator();
		await register(fx, await login_cookie(fx, 'u-admin'), inactivo);
		fx.passkeys[0]!.user_id = 'u-inactivo';
		const r1 = await login(fx, inactivo);
		expect(r1.res.status).toBe(401);
		expect(r1.res.headers.get('set-cookie')).toBeNull();

		fx.passkeys[0]!.user_id = 'u-gafete';
		const r2 = await login(fx, inactivo);
		expect(r2.res.status).toBe(403);
		expect(r2.body.error).toBe('badge_only_user');
		expect(r2.res.headers.get('set-cookie')).toBeNull();
		expect(fx.attempts.length).toBeGreaterThan(0);
	});

	test('con correo limita a sus credenciales sin revelar si el correo existe', async () => {
		const fx = fixture();
		const { auth } = await register(fx, await login_cookie(fx, 'u-admin'));
		const known = await call(fx, 'POST', '/auth/passkeys/login/options', { email: 'ADMIN@local' });
		expect(known.body.options.allowCredentials.map((c: { id: string }) => c.id)).toEqual([auth.id]);
		const unknown = await call(fx, 'POST', '/auth/passkeys/login/options', { email: 'nadie@local' });
		const unknown_again = await call(fx, 'POST', '/auth/passkeys/login/options', { email: 'nadie@local' });
		expect(unknown.res.status).toBe(200);
		expect(unknown.body.options.allowCredentials).toHaveLength(1);
		expect(unknown.body.options.allowCredentials[0].id).toBe(unknown_again.body.options.allowCredentials[0].id);
		expect(Object.keys(unknown.body).sort()).toEqual(Object.keys(known.body).sort());
		const discoverable = await call(fx, 'POST', '/auth/passkeys/login/options', {});
		expect(discoverable.body.options.allowCredentials ?? []).toEqual([]);

		const otro = new Authenticator();
		const cookie = await login_cookie(fx, 'u-otro');
		fx.users.find((u) => u._id === 'u-otro')!._ref = 'user-menu-management-0';
		await register(fx, cookie, otro);
		const ajena = await call(fx, 'POST', '/auth/passkeys/login/verify', {
			challenge_id: known.body.challenge_id,
			response: otro.get(known.body.options.challenge),
		});
		expect(ajena.res.status).toBe(401);
	});

	test('solo los POST de login van por la ruta anónima del router', () => {
		const req = (method: string, path: string) => new Request(`http://t${path}`, { method });
		for (const path of [
			'/api/auth/passkeys/login/options',
			'/auth/passkeys/login/options/',
			'/api/auth/passkeys/login/verify',
			'/auth/passkeys/login/verify/',
		]) {
			expect(is_auth_login_post(req('POST', path))).toBe(true);
			expect(is_auth_login_post(req('GET', path))).toBe(false);
		}
		expect(is_auth_login_post(req('POST', '/api/auth/passkeys/register/options'))).toBe(false);
		expect(is_auth_login_post(req('POST', '/api/auth/passkeys/register/verify'))).toBe(false);
		expect(is_auth_login_post(req('GET', '/api/auth/passkeys'))).toBe(false);
		expect(is_auth_login_post(req('DELETE', '/api/auth/passkeys/abc'))).toBe(false);
	});
});

describe('passkeys: rpID y origin', () => {
	const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

	test('por entorno manda la lista configurada', () => {
		const config = passkey_config(req('http://10.0.0.5:3100/api/auth/passkeys/login/options', { origin: 'https://evil.test' }), {
			IMPERIUM_PASSKEY_RP_ID: 'Example.com',
			IMPERIUM_PASSKEY_ORIGINS: 'https://app.example.com/, https://example.com, nada',
			IMPERIUM_PASSKEY_RP_NAME: 'Mi empresa',
			IMPERIUM_PASSKEY_CHALLENGE_TTL_S: '120',
		})!;
		expect(config.rp_id).toBe('example.com');
		expect(config.origins).toEqual(['https://app.example.com', 'https://example.com']);
		expect(config.rp_name).toBe('Mi empresa');
		expect(config.challenge_ttl_ms).toBe(120_000);
	});

	test('sin entorno deriva del host del proxy y no acepta el Origin del navegador', () => {
		const config = passkey_config(
			req('http://10.0.0.5:3100/api/auth/passkeys/login/options', {
				'x-forwarded-host': 'tenant.example.com',
				'x-forwarded-proto': 'https',
				origin: 'https://evil.test',
			}),
			{},
		)!;
		expect(config.rp_id).toBe('tenant.example.com');
		expect(config.origins).toEqual(['https://tenant.example.com']);
		expect(config.challenge_ttl_ms).toBe(300_000);
	});

	test('en localhost acepta el puerto del dev server', () => {
		const config = passkey_config(req('http://localhost:3100/api/auth/passkeys/login/options', { origin: 'http://localhost:4213' }), {})!;
		expect(config.rp_id).toBe('localhost');
		expect(config.origins).toEqual(['http://localhost:3100', 'http://localhost:4213']);
	});
});
