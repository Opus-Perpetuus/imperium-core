import { createHmac, randomBytes } from 'node:crypto';
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
	type AuthenticationResponseJSON,
	type AuthenticatorTransportFuture,
	type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { authenticate_for_surface } from '@opus-perpetuus/imperium-core-kit';
import {
	build_access,
	build_menus,
	create_session,
	gui_session_user,
	public_user,
	read_login_badge_enabled,
	request_is_https,
	session_set_cookie,
} from './auth.ts';
import { record_auth_attempt } from './auth-attempts.ts';
import {
	consume_login_limits,
	normalize_auth_rate_limit_email,
	request_ip,
} from './auth-rate-limit.ts';
import { is_badge_exempt_admin, password_login_block, read_terminal } from './badge-terminal.ts';
import { read_imperium_body } from './body.ts';
import type { ImperiumDoc } from './envelope.ts';
import { FEATURE_MAP_TEST_COLUMN_DDL } from './feature-map-test.ts';
import type { ImperiumStore } from './store.ts';

export const PASSKEY_RP_ID_ENV = 'IMPERIUM_PASSKEY_RP_ID';
export const PASSKEY_ORIGINS_ENV = 'IMPERIUM_PASSKEY_ORIGINS';
export const PASSKEY_RP_NAME_ENV = 'IMPERIUM_PASSKEY_RP_NAME';
export const PASSKEY_CHALLENGE_TTL_ENV = 'IMPERIUM_PASSKEY_CHALLENGE_TTL_S';

const DEFAULT_RP_NAME = 'IMPERIUM SIC';
const DEFAULT_TTL_S = 300;
const NAME_MAX = 80;
const DEFAULT_NAME = 'Passkey';

const SESSION_MESSAGE = 'Se necesita una sesión abierta.';
const UNAVAILABLE_MESSAGE = 'Las passkeys no están disponibles en este servidor.';
const CHALLENGE_INVALID_MESSAGE = 'El reto de la passkey no es válido o ya se usó.';
const CHALLENGE_EXPIRED_MESSAGE = 'El reto de la passkey venció. Intenta de nuevo.';
const RESPONSE_MESSAGE = 'Falta la respuesta de la passkey.';
const VERIFY_MESSAGE = 'No se pudo verificar la passkey.';
const DUPLICATE_MESSAGE = 'Esta passkey ya está registrada.';
const NOT_FOUND_MESSAGE = 'No se encontró la passkey.';
const LOGIN_MESSAGE = 'No se pudo iniciar sesión con la passkey.';

type ChallengeKind = 'register' | 'login';

export type PasskeyConfig = {
	rp_id: string;
	rp_name: string;
	origins: string[];
	challenge_ttl_ms: number;
};

type ChallengeRow = { challenge: string; user_id: string | null; exp: number };

type PasskeyRow = {
	id: string;
	user_id: string;
	credential_id: string;
	public_key: string;
	counter: number | string;
	transports: string;
};

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function reject(status: number, code: string, message: string): Response {
	return json({ code, message, error: message }, status);
}

function as_origin(value: string): string | null {
	try {
		const url = new URL(value.trim());
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
		return url.origin;
	} catch {
		return null;
	}
}

function env_ttl_ms(env: Record<string, string | undefined>): number {
	const n = Number(env[PASSKEY_CHALLENGE_TTL_ENV]);
	return Number.isFinite(n) && n >= 30 && n <= 3600 ? n * 1000 : DEFAULT_TTL_S * 1000;
}

function request_origin(req: Request): string | null {
	const url = new URL(req.url);
	const host = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() || url.host;
	return host ? as_origin(`${request_is_https(req) ? 'https' : 'http'}://${host}`) : null;
}

export function passkey_config(
	req: Request,
	env: Record<string, string | undefined> = process.env,
): PasskeyConfig | null {
	const configured = String(env[PASSKEY_ORIGINS_ENV] ?? '')
		.split(',')
		.map(as_origin)
		.filter((o): o is string => Boolean(o));
	let origins = configured;
	if (!origins.length) {
		const derived = request_origin(req);
		if (!derived) return null;
		origins = [derived];
		const browser = as_origin(req.headers.get('origin') ?? '');
		if (browser && new URL(derived).hostname === 'localhost' && new URL(browser).hostname === 'localhost') {
			origins.push(browser);
		}
	}
	const rp_id = String(env[PASSKEY_RP_ID_ENV] ?? '').trim().toLowerCase() || new URL(origins[0]!).hostname;
	return {
		rp_id,
		rp_name: String(env[PASSKEY_RP_NAME_ENV] ?? '').trim() || DEFAULT_RP_NAME,
		origins: [...new Set(origins)],
		challenge_ttl_ms: env_ttl_ms(env),
	};
}

const tables_ready = new WeakMap<Bun.SQL, Promise<void>>();

export function ensure_passkey_tables(sql: Bun.SQL): Promise<void> {
	let ready = tables_ready.get(sql);
	if (!ready) {
		ready = (async () => {
			await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS public.user_passkey (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      credential_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      counter BIGINT NOT NULL DEFAULT 0,
      transports TEXT NOT NULL DEFAULT '',
      device_type TEXT,
      backed_up BOOLEAN NOT NULL DEFAULT FALSE,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ,
      ${FEATURE_MAP_TEST_COLUMN_DDL}
    )
  `);
			await sql.unsafe(
				`CREATE INDEX IF NOT EXISTS user_passkey_user_idx ON public.user_passkey (user_id)`,
			);
			await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS public.user_passkey_challenge (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('register', 'login')),
      challenge TEXT NOT NULL,
      user_id TEXT,
      expires_at TIMESTAMPTZ NOT NULL,
      ${FEATURE_MAP_TEST_COLUMN_DDL}
    )
  `);
		})().catch((err) => {
			tables_ready.delete(sql);
			throw err;
		});
		tables_ready.set(sql, ready);
	}
	return ready;
}

async function issue_challenge(
	sql: Bun.SQL,
	kind: ChallengeKind,
	challenge: string,
	user_id: string | null,
	ttl_ms: number,
): Promise<string> {
	await sql.unsafe(`DELETE FROM public.user_passkey_challenge WHERE expires_at < now()`);
	const id = crypto.randomUUID();
	await sql.unsafe(
		`INSERT INTO public.user_passkey_challenge (id, kind, challenge, user_id, expires_at)
     VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0))`,
		[id, kind, challenge, user_id, Date.now() + ttl_ms],
	);
	return id;
}

async function consume_challenge(
	sql: Bun.SQL,
	id: string,
	kind: ChallengeKind,
): Promise<ChallengeRow | 'invalid' | 'expired'> {
	if (!id) return 'invalid';
	const rows = (await sql.unsafe(
		`DELETE FROM public.user_passkey_challenge WHERE id = $1 AND kind = $2
     RETURNING challenge, user_id, extract(epoch from expires_at) * 1000 AS exp`,
		[id, kind],
	)) as ChallengeRow[];
	const row = rows[0];
	if (!row) return 'invalid';
	if (Number(row.exp) <= Date.now()) return 'expired';
	return row;
}

function challenge_reject(result: 'invalid' | 'expired'): Response {
	return result === 'expired'
		? reject(400, 'challenge_vencido', CHALLENGE_EXPIRED_MESSAGE)
		: reject(400, 'challenge_invalido', CHALLENGE_INVALID_MESSAGE);
}

function split_transports(value: string): AuthenticatorTransportFuture[] {
	return value
		.split(',')
		.map((t) => t.trim())
		.filter(Boolean) as AuthenticatorTransportFuture[];
}

function user_id_of(user: ImperiumDoc): string {
	return String(user._id ?? user.id ?? '');
}

async function passkeys_of(sql: Bun.SQL, user_id: string): Promise<PasskeyRow[]> {
	return (await sql.unsafe(
		`SELECT id, user_id, credential_id, public_key, counter, transports
     FROM public.user_passkey WHERE user_id = $1`,
		[user_id],
	)) as PasskeyRow[];
}

const decoy_key = randomBytes(32);

function decoy_credential_id(email: string): string {
	return createHmac('sha256', decoy_key).update(email).digest('base64url');
}

async function register_options(sql: Bun.SQL, req: Request, user: ImperiumDoc): Promise<Response> {
	const config = passkey_config(req);
	if (!config) return reject(503, 'passkeys_no_disponibles', UNAVAILABLE_MESSAGE);
	const user_id = user_id_of(user);
	const existing = await passkeys_of(sql, user_id);
	const options = await generateRegistrationOptions({
		rpName: config.rp_name,
		rpID: config.rp_id,
		userName: String(user.email ?? '') || user_id,
		userDisplayName: String(user.name ?? user.email ?? ''),
		userID: new TextEncoder().encode(user_id),
		attestationType: 'none',
		timeout: config.challenge_ttl_ms,
		excludeCredentials: existing.map((row) => ({
			id: row.credential_id,
			transports: split_transports(row.transports),
		})),
		authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
	});
	const challenge_id = await issue_challenge(sql, 'register', options.challenge, user_id, config.challenge_ttl_ms);
	return json({ challenge_id, options });
}

async function register_verify(sql: Bun.SQL, req: Request, user: ImperiumDoc): Promise<Response> {
	const config = passkey_config(req);
	if (!config) return reject(503, 'passkeys_no_disponibles', UNAVAILABLE_MESSAGE);
	const body = await read_imperium_body(req);
	const user_id = user_id_of(user);
	const challenge = await consume_challenge(sql, String(body.challenge_id ?? ''), 'register');
	if (typeof challenge === 'string') return challenge_reject(challenge);
	if (challenge.user_id !== user_id) return challenge_reject('invalid');
	const response = body.response as RegistrationResponseJSON | undefined;
	if (!response || typeof response !== 'object') {
		return reject(400, 'respuesta_invalida', RESPONSE_MESSAGE);
	}
	let info;
	try {
		const verification = await verifyRegistrationResponse({
			response,
			expectedChallenge: challenge.challenge,
			expectedOrigin: config.origins,
			expectedRPID: config.rp_id,
			requireUserVerification: true,
		});
		if (!verification.verified) return reject(400, 'verificacion_fallida', VERIFY_MESSAGE);
		info = verification.registrationInfo;
	} catch {
		return reject(400, 'verificacion_fallida', VERIFY_MESSAGE);
	}
	const name = String(body.name ?? '').trim().slice(0, NAME_MAX) || DEFAULT_NAME;
	const id = crypto.randomUUID();
	const rows = (await sql.unsafe(
		`INSERT INTO public.user_passkey
       (id, user_id, credential_id, public_key, counter, transports, device_type, backed_up, name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (credential_id) DO NOTHING
     RETURNING id, name, device_type, backed_up, created_at`,
		[
			id,
			user_id,
			info.credential.id,
			Buffer.from(info.credential.publicKey).toString('base64url'),
			info.credential.counter,
			(info.credential.transports ?? []).join(','),
			info.credentialDeviceType,
			info.credentialBackedUp,
			name,
		],
	)) as ImperiumDoc[];
	if (!rows[0]) return reject(409, 'passkey_duplicada', DUPLICATE_MESSAGE);
	return json({ passkey: rows[0] }, 201);
}

async function list_passkeys(sql: Bun.SQL, user: ImperiumDoc): Promise<Response> {
	const rows = (await sql.unsafe(
		`SELECT id, name, device_type, backed_up, transports, created_at, last_used_at
     FROM public.user_passkey WHERE user_id = $1 ORDER BY created_at`,
		[user_id_of(user)],
	)) as Array<ImperiumDoc & { transports: string }>;
	return json({
		passkeys: rows.map((row) => ({ ...row, transports: split_transports(row.transports) })),
	});
}

async function revoke_passkey(sql: Bun.SQL, user: ImperiumDoc, id: string): Promise<Response> {
	const rows = (await sql.unsafe(
		`DELETE FROM public.user_passkey WHERE id = $1 AND user_id = $2 RETURNING id`,
		[id, user_id_of(user)],
	)) as Array<{ id: string }>;
	if (!rows[0]) return reject(404, 'passkey_no_encontrada', NOT_FOUND_MESSAGE);
	return json({ ok: true });
}

async function login_options(store: ImperiumStore, sql: Bun.SQL, req: Request): Promise<Response> {
	const ip = request_ip(req);
	const limited = await consume_login_limits(sql, `passkey-options:${ip}`, ip);
	if (limited) return json(limited, 429);
	const config = passkey_config(req);
	if (!config) return reject(503, 'passkeys_no_disponibles', UNAVAILABLE_MESSAGE);
	const body = await read_imperium_body(req);
	const email = normalize_auth_rate_limit_email(body.email);
	let user_id: string | null = null;
	let allow: Array<{ id: string; transports?: AuthenticatorTransportFuture[] }> | undefined;
	if (email) {
		const user = await store.find_where('user', { email });
		const rows = user ? await passkeys_of(sql, user_id_of(user)) : [];
		if (user && rows.length) user_id = user_id_of(user);
		allow = rows.length
			? rows.map((row) => ({ id: row.credential_id, transports: split_transports(row.transports) }))
			: [{ id: decoy_credential_id(email) }];
	}
	const options = await generateAuthenticationOptions({
		rpID: config.rp_id,
		userVerification: 'required',
		timeout: config.challenge_ttl_ms,
		allowCredentials: allow,
	});
	const challenge_id = await issue_challenge(sql, 'login', options.challenge, user_id, config.challenge_ttl_ms);
	return json({ challenge_id, options });
}

async function badge_only_block(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	user: ImperiumDoc,
): Promise<Response | null> {
	if (!(await read_login_badge_enabled(store, sql))) return null;
	const terminal = await read_terminal(sql, req);
	const is_admin = await is_badge_exempt_admin(store, user);
	const block = password_login_block(user, terminal, is_admin);
	const attempt = {
		method: 'passkey' as const,
		user_id: user_id_of(user),
		ip: request_ip(req),
		device_id: terminal?.id ?? '',
		user_agent: req.headers.get('user-agent') ?? '',
	};
	if (block) {
		await record_auth_attempt(sql, { ...attempt, result: 'blocked', reason: block.error });
		return json({ message: block.message, error: block.error }, block.status);
	}
	if (terminal?.badge_only && is_admin) {
		await record_auth_attempt(sql, { ...attempt, result: 'ok', reason: 'admin_en_terminal_gafete' });
	}
	return null;
}

async function login_verify(store: ImperiumStore, sql: Bun.SQL, req: Request): Promise<Response> {
	const ip = request_ip(req);
	const limited = await consume_login_limits(sql, `passkey:${ip}`, ip);
	if (limited) return json(limited, 429);
	const config = passkey_config(req);
	if (!config) return reject(503, 'passkeys_no_disponibles', UNAVAILABLE_MESSAGE);
	const body = await read_imperium_body(req);
	const challenge = await consume_challenge(sql, String(body.challenge_id ?? ''), 'login');
	if (typeof challenge === 'string') return challenge_reject(challenge);
	const response = body.response as AuthenticationResponseJSON | undefined;
	if (!response || typeof response !== 'object' || typeof response.id !== 'string') {
		return reject(400, 'respuesta_invalida', RESPONSE_MESSAGE);
	}
	const rows = (await sql.unsafe(
		`SELECT id, user_id, credential_id, public_key, counter, transports
     FROM public.user_passkey WHERE credential_id = $1`,
		[response.id],
	)) as PasskeyRow[];
	const row = rows[0];
	if (!row || (challenge.user_id && challenge.user_id !== row.user_id)) {
		return reject(401, 'passkey_invalida', LOGIN_MESSAGE);
	}
	let info;
	try {
		const verification = await verifyAuthenticationResponse({
			response,
			expectedChallenge: challenge.challenge,
			expectedOrigin: config.origins,
			expectedRPID: config.rp_id,
			requireUserVerification: true,
			credential: {
				id: row.credential_id,
				publicKey: new Uint8Array(Buffer.from(row.public_key, 'base64url')),
				counter: Number(row.counter),
				transports: split_transports(row.transports),
			},
		});
		if (!verification.verified) return reject(401, 'passkey_invalida', LOGIN_MESSAGE);
		info = verification.authenticationInfo;
	} catch {
		return reject(401, 'passkey_invalida', LOGIN_MESSAGE);
	}
	await sql.unsafe(
		`UPDATE public.user_passkey
     SET counter = $2, last_used_at = now(), device_type = $3, backed_up = $4
     WHERE id = $1`,
		[row.id, info.newCounter, info.credentialDeviceType, info.credentialBackedUp],
	);
	const user = await store.find_id('user', row.user_id);
	const gate = authenticate_for_surface('staff', user, true);
	if (!gate.ok) return reject(401, 'passkey_invalida', LOGIN_MESSAGE);
	const blocked = await badge_only_block(store, sql, req, user as ImperiumDoc);
	if (blocked) return blocked;
	const safe = public_user(user as ImperiumDoc);
	const session = await create_session(sql, safe);
	const access_rights = await build_access(store, safe);
	const menus = await build_menus(store, sql, access_rights);
	const headers = new Headers({ 'cache-control': 'no-store' });
	headers.append('set-cookie', session_set_cookie(session.id, { https: request_is_https(req) }));
	return Response.json({ user: safe, menus, access_rights, destination: gate.destination }, { headers });
}

export async function handle_passkeys(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	rest: string,
): Promise<Response> {
	await ensure_passkey_tables(sql);
	const method = req.method.toUpperCase();
	const path = rest.replace(/\/+$/, '') || '/';
	if (method === 'POST' && path === '/login/options') return login_options(store, sql, req);
	if (method === 'POST' && path === '/login/verify') return login_verify(store, sql, req);
	const user = await gui_session_user(sql, req);
	if (!user) return reject(401, 'sin_sesion', SESSION_MESSAGE);
	if (method === 'POST' && path === '/register/options') return register_options(sql, req, user);
	if (method === 'POST' && path === '/register/verify') return register_verify(sql, req, user);
	if (method === 'GET' && path === '/') return list_passkeys(sql, user);
	const id = /^\/([A-Za-z0-9-]{1,64})$/.exec(path)?.[1];
	if (method === 'DELETE' && id) return revoke_passkey(sql, user, id);
	return reject(404, 'ruta_no_encontrada', 'Ruta de passkeys no encontrada.');
}
