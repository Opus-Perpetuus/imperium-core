import { createHash, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { authenticate_for_surface } from '@opus-perpetuus/imperium-core-kit';
import { gui_session_user } from './auth.ts';
import { read_imperium_body } from './body.ts';
import type { ImperiumDoc } from './envelope.ts';
import { FEATURE_MAP_TEST_COLUMN_DDL } from './feature-map-test.ts';
import type { ImperiumStore } from './store.ts';
import {
	count_active_user_devices,
	ensure_user_device_table,
	insert_user_device,
} from './user-device.ts';

export const PUSH_ENROLL_PREFIX = 'ipush1_';
export const PUSH_ENROLL_TTL_S = 600;
export const MAX_ACTIVE_USER_DEVICES = 3;
export const MAX_LIVE_ENROLL_CODES = 1;

const CODE_RE = /^ipush1_[A-Za-z0-9_-]{43}$/;
const NAME_MAX = 80;
const MODEL_MAX = 120;
const FCM_MAX = 4096;
const ATTEST_MAX = 65_536;
const KEY_MAX = 512;

const SESSION_MESSAGE = 'Se necesita una sesión abierta.';
const LINK_MESSAGE = 'El código de enlace no sirve.';
const ACCOUNT_MESSAGE = 'Esta cuenta no puede registrar un celular.';
const KEY_MESSAGE = 'La llave tiene que ser ECDSA P-256.';
const PRIVATE_MESSAGE = 'La llave privada no sale del teléfono.';
const NAME_MESSAGE = 'Falta el nombre del aparato.';
const NAME_LONG_MESSAGE = 'El nombre del aparato es demasiado largo.';
const CAP_MESSAGE = 'Esta cuenta ya tiene 3 celulares activos.';
const LINK_CAP_MESSAGE = 'Ya hay un código de enlace vigente.';

export type DeviceKeyClass = 'p256' | 'rsa' | 'privada' | 'invalida';

type Reject = { ok: false; status: number; code: string; message: string };

function json(body: unknown, status = 200): Response {
	return Response.json(body, {
		status,
		headers: { 'cache-control': 'no-store' },
	});
}

function reject(status: number, code: string, message: string): Response {
	return json({ code, message, error: message }, status);
}

function as_reject(result: Reject): Response {
	return reject(result.status, result.code, result.message);
}

function is_reject(value: ImperiumDoc | Reject | null): value is Reject {
	if (!value) return false;
	const row = value as Reject;
	return row.ok === false && typeof row.status === 'number' && typeof row.code === 'string';
}

function sha256_hex(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

function trimmed(value: unknown): string {
	return String(value ?? '').trim();
}

export function classify_device_key(value: string): DeviceKeyClass {
	const text = value.trim();
	if (!text || text.length > KEY_MAX) return 'invalida';
	if (text.includes('PRIVATE KEY')) return 'privada';
	if (text.startsWith('{')) {
		try {
			const jwk = JSON.parse(text) as { d?: unknown };
			if (jwk && typeof jwk === 'object' && 'd' in jwk) return 'privada';
		} catch {
			return 'invalida';
		}
	}
	let der: Buffer;
	try {
		der = Buffer.from(text, 'base64url');
	} catch {
		return 'invalida';
	}
	if (der.length === 0) return 'invalida';
	try {
		const priv = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
		if (priv.asymmetricKeyType) return 'privada';
	} catch {
		/* SPKI público */
	}
	try {
		const pub = createPublicKey({ key: der, format: 'der', type: 'spki' });
		if (pub.asymmetricKeyType === 'rsa') return 'rsa';
		if (pub.asymmetricKeyType !== 'ec') return 'invalida';
		const jwk = pub.export({ format: 'jwk' }) as { crv?: string; d?: string };
		if (jwk.d) return 'privada';
		return jwk.crv === 'P-256' ? 'p256' : 'invalida';
	} catch {
		return 'invalida';
	}
}

function material_privado(value: unknown): boolean {
	const text = trimmed(value);
	if (!text) return false;
	if (text.includes('PRIVATE KEY')) return true;
	return text.length <= KEY_MAX && classify_device_key(text) === 'privada';
}

export async function ensure_user_device_enroll_code_table(sql: Bun.SQL): Promise<void> {
	await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS public.user_device_enroll_code (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      ${FEATURE_MAP_TEST_COLUMN_DDL}
    )
  `);
	await sql.unsafe(
		`CREATE UNIQUE INDEX IF NOT EXISTS user_device_enroll_code_hash_idx ON public.user_device_enroll_code (code_hash)`,
	);
}

async function tables(sql: Bun.SQL): Promise<void> {
	await ensure_user_device_table(sql);
	await ensure_user_device_enroll_code_table(sql);
}

async function with_user_lock<T>(sql: Bun.SQL, user_id: string, fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
	return sql.begin(async (tx) => {
		await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, [user_id]);
		return fn(tx as unknown as Bun.SQL);
	});
}

async function count_live_enroll_codes(sql: Bun.SQL, user_id: string): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM public.user_device_enroll_code
     WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()`,
		[user_id],
	)) as Array<{ n: number | string }>;
	return Number(rows[0]?.n ?? 0);
}

type CodeHit = { user_id: string };

async function peek_code(sql: Bun.SQL, code: string): Promise<CodeHit | null> {
	if (!CODE_RE.test(code)) return null;
	const rows = (await sql.unsafe(
		`SELECT user_id FROM public.user_device_enroll_code
     WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()`,
		[sha256_hex(code)],
	)) as CodeHit[];
	return rows[0] ?? null;
}

async function consume_code(sql: Bun.SQL, code: string): Promise<CodeHit | null> {
	if (!CODE_RE.test(code)) return null;
	const rows = (await sql.unsafe(
		`UPDATE public.user_device_enroll_code
     SET used_at = now()
     WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
     RETURNING user_id`,
		[sha256_hex(code)],
	)) as CodeHit[];
	return rows[0] ?? null;
}

async function staff_user(store: ImperiumStore, user_id: string): Promise<ImperiumDoc | Reject> {
	const user = await store.find_id('user', user_id);
	if (!user) return { ok: false, status: 401, code: 'cuenta_no_puede', message: ACCOUNT_MESSAGE };
	const gate = authenticate_for_surface('staff', user, true);
	if (!gate.ok) return { ok: false, status: 401, code: 'cuenta_no_puede', message: ACCOUNT_MESSAGE };
	return user;
}

async function user_from_session(store: ImperiumStore, sql: Bun.SQL, req: Request): Promise<ImperiumDoc | null | Reject> {
	const session = await gui_session_user(sql, req);
	const user_id = trimmed(session?._id);
	if (!user_id) return null;
	return staff_user(store, user_id);
}

async function user_for_request(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	code: string,
): Promise<ImperiumDoc | Reject> {
	const from_session = await user_from_session(store, sql, req);
	if (is_reject(from_session)) return from_session;
	if (from_session) return from_session;
	if (!code) return { ok: false, status: 401, code: 'sin_sesion', message: SESSION_MESSAGE };
	const hit = await peek_code(sql, code);
	if (!hit) return { ok: false, status: 401, code: 'enlace_invalido', message: LINK_MESSAGE };
	return staff_user(store, hit.user_id);
}

function enroll_code_of(body: Record<string, unknown>): string {
	return trimmed(body.code);
}

export async function handle_push_login_link(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Response> {
	await tables(sql);
	const actor = await user_from_session(store, sql, req);
	if (!actor) return reject(401, 'sin_sesion', SESSION_MESSAGE);
	if (is_reject(actor)) return as_reject(actor);
	const user_id = String(actor._id);
	const code = `${PUSH_ENROLL_PREFIX}${randomBytes(32).toString('base64url')}`;
	const expires_at = new Date(Date.now() + PUSH_ENROLL_TTL_S * 1000).toISOString();
	const minted = await with_user_lock(sql, user_id, async (tx) => {
		const live = await count_live_enroll_codes(tx, user_id);
		if (live >= MAX_LIVE_ENROLL_CODES) return false;
		await tx.unsafe(
			`INSERT INTO public.user_device_enroll_code (id, user_id, code_hash, expires_at)
       VALUES ($1, $2, $3, $4::timestamptz)`,
			[crypto.randomUUID(), user_id, sha256_hex(code), expires_at],
		);
		return true;
	});
	if (!minted) return reject(409, 'enlace_tope', LINK_CAP_MESSAGE);
	return json({ code, expires_at });
}

export async function handle_push_login_nonce(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Response> {
	await tables(sql);
	const body = await read_imperium_body(req);
	const actor = await user_for_request(store, sql, req, enroll_code_of(body));
	if (is_reject(actor)) return as_reject(actor);
	return json({ nonce: randomBytes(32).toString('base64url') });
}

export async function handle_push_login_enroll(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Response> {
	await tables(sql);
	const body = await read_imperium_body(req);
	const code = enroll_code_of(body);
	const actor = await user_for_request(store, sql, req, code);
	if (is_reject(actor)) return as_reject(actor);

	const name = trimmed(body.name);
	if (!name) return reject(400, 'nombre', NAME_MESSAGE);
	if (name.length > NAME_MAX) return reject(400, 'nombre', NAME_LONG_MESSAGE);
	const model_raw = trimmed(body.model);
	const fcm_raw = trimmed(body.fcm_token);
	const attest_raw = trimmed(body.attestation);
	if (
		material_privado(body.private_key) ||
		material_privado(model_raw) ||
		material_privado(fcm_raw) ||
		material_privado(attest_raw)
	) {
		return reject(400, 'llave_privada', PRIVATE_MESSAGE);
	}
	const model = model_raw.slice(0, MODEL_MAX);
	const fcm_token = fcm_raw.length > FCM_MAX ? '' : fcm_raw;
	const attestation = attest_raw.length > ATTEST_MAX ? '' : attest_raw;

	const key_class = classify_device_key(trimmed(body.public_key));
	if (key_class === 'privada') return reject(400, 'llave_privada', PRIVATE_MESSAGE);
	if (key_class !== 'p256') return reject(400, 'llave_invalida', KEY_MESSAGE);

	const user_id = String(actor._id);
	const session = await gui_session_user(sql, req);
	const by_session = Boolean(trimmed(session?._id));
	const id = crypto.randomUUID();
	const public_key = trimmed(body.public_key);
	const placed = await with_user_lock(sql, user_id, async (tx) => {
		const active = await count_active_user_devices(tx, user_id);
		if (active >= MAX_ACTIVE_USER_DEVICES) return 'tope' as const;
		if (!by_session) {
			const consumed = await consume_code(tx, code);
			if (!consumed || consumed.user_id !== user_id) return 'enlace' as const;
		}
		await insert_user_device(tx, {
			id,
			user_id,
			name,
			model: model || null,
			public_key,
			fcm_token: fcm_token || null,
			status: 'activo',
			attestation: attestation || null,
		});
		return 'ok' as const;
	});
	if (placed === 'tope') return reject(409, 'tope', CAP_MESSAGE);
	if (placed === 'enlace') return reject(401, 'enlace_invalido', LINK_MESSAGE);
	return json({ id, name, model: model || null, status: 'activo' });
}
