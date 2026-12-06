import { fail } from './envelope.ts';
import { password_policy_message } from './password-policy.ts';
import { request_ip } from './auth-rate-limit.ts';
import { rate_limited_response, take_token, type BucketRule } from './rate-bucket.ts';
import {
	SUPERADMIN_EMAIL,
	any_user_exists,
	seed_superadmin_with_password,
} from './superadmin-seed.ts';
import type { ImperiumStore } from './store.ts';

export const BOOTSTRAP_ADMIN_PATH = '/auth/setup-admin';

export const BOOTSTRAP_ADMIN_RATE: BucketRule = { capacity: 8, refill_per_s: 8 / 60 };

const YA_EXISTE = 'Ya existe un administrador.';
const CONFIRMA = 'Confirma la contraseña.';
const NO_COINCIDEN = 'Las contraseñas no coinciden.';
const SIN_TABLA = 'La base todavía no está lista para crear el administrador.';
const NO_SE_PUDO = 'No se pudo crear el administrador.';
const NO_SE_CONSULTO = 'No se pudo consultar el administrador.';

export function bootstrap_admin_rate_key(req: Request): string {
	return `bootstrap-admin:${request_ip(req)}`;
}

export function is_bootstrap_admin_request(req: Request): boolean {
	const method = req.method.toUpperCase();
	if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return false;
	const path = new URL(req.url).pathname.replace(/\/$/, '');
	return path === BOOTSTRAP_ADMIN_PATH || path === `/api${BOOTSTRAP_ADMIN_PATH}`;
}

function json_fail(message: string, status: number, code?: string): Response {
	const extra = code ? { code } : undefined;
	const body = fail(message, status, extra);
	return Response.json(body.body, { status: body.status });
}

export async function handle_bootstrap_admin(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Response> {
	const method = req.method.toUpperCase();
	if (method === 'GET' || method === 'HEAD') {
		try {
			const exists = await any_user_exists(store, sql);
			return Response.json({ superadmin_exists: exists });
		} catch {
			return json_fail(NO_SE_CONSULTO, 503);
		}
	}

	const gate = take_token(bootstrap_admin_rate_key(req), BOOTSTRAP_ADMIN_RATE);
	if (!gate.ok) return rate_limited_response(gate.retry_after_s);

	let exists = false;
	try {
		exists = await any_user_exists(store, sql);
	} catch {
		return json_fail(SIN_TABLA, 503);
	}
	if (exists) return json_fail(YA_EXISTE, 409, 'superadmin_exists');

	let password: unknown;
	let confirmacion: unknown;
	try {
		const parsed: unknown = await req.json();
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			password = Reflect.get(parsed, 'password');
			confirmacion = Reflect.get(parsed, 'password_confirm');
		}
	} catch {
		password = undefined;
		confirmacion = undefined;
	}
	if (typeof confirmacion !== 'string') return json_fail(CONFIRMA, 400);
	if (typeof password === 'string' && password !== confirmacion) {
		return json_fail(NO_COINCIDEN, 400);
	}

	try {
		const created = await seed_superadmin_with_password(
			store,
			typeof password === 'string' ? password : '',
		);
		if (created === 0) return json_fail(YA_EXISTE, 409, 'superadmin_exists');
		return Response.json({
			ok: true,
			email: SUPERADMIN_EMAIL,
			superadmin_exists: true,
		});
	} catch (err) {
		const policy = password_policy_message(err);
		if (policy) return json_fail(policy, 400);
		if (err instanceof Error && err.message === 'Falta definir la contraseña de arranque') {
			return json_fail(SIN_TABLA, 503);
		}
		return json_fail(NO_SE_PUDO, 500);
	}
}
