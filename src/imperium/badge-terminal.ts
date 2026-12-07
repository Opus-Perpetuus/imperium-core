/**
 * Terminal «solo gafete» y usuario «solo gafete» (#343).
 *
 * Terminal: un administrador, con sesión abierta en el equipo, lo marca como
 * «solo gafete». El núcleo guarda solo el hash de un token opaco y deja el token
 * en una cookie HttpOnly de larga duración (`imperium_terminal`), que sirve igual
 * en web, escritorio y APK. En esa terminal `POST /auth/login` con contraseña
 * solo deja entrar a administradores (queda en la bitácora); el resto entra con
 * gafete. Usuario: `login_mode: 'badge_only'` le cierra el login con contraseña
 * en cualquier terminal (salvo administradores, para que nadie quede fuera).
 *
 * El bloqueo se decide aquí, en el servidor, y solo después de validar la
 * contraseña: con una contraseña mala sigue el 401 genérico de siempre.
 */
import { createHash, randomBytes } from 'node:crypto';
import { FEATURE_MAP_TEST_COLUMN_DDL } from './feature-map-test.ts';
import { safe_equal_hex } from './cli-token.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export const TERMINAL_COOKIE = 'imperium_terminal';
export const TERMINAL_COOKIE_MAX_AGE_S = 400 * 24 * 3600;
export const SEED_ADMIN_REF = 'user-menu-management-0';
const TERMINAL_TOKEN_RE = /^igt1_[A-Za-z0-9_-]{43}$/;

export type BadgeTerminal = { id: string; name: string; badge_only: boolean };
export type PasswordLoginBlock = { status: 403; error: string; message: string };

export const BADGE_ONLY_TERMINAL_MESSAGE = 'Esta terminal solo acepta gafete';
export const BADGE_ONLY_USER_MESSAGE = 'Este usuario entra solo con gafete';

let ready: Promise<void> | null = null;

export function ensure_badge_terminal_table(sql: Bun.SQL): Promise<void> {
	ready ??= (async () => {
		await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS public.imperium_badge_terminal (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        badge_only BOOLEAN NOT NULL DEFAULT TRUE,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        revoked_at TIMESTAMPTZ,
        revoked_by TEXT,
        ${FEATURE_MAP_TEST_COLUMN_DDL}
      )
    `);
	})().catch((err) => {
		ready = null;
		throw err;
	});
	return ready;
}

export function hash_terminal_token(token: string): string {
	return createHash('sha256').update(token, 'utf8').digest('hex');
}

export const ADMIN_USER_GROUP_REF = 'user-group-0';

/**
 * Administrador para el bloqueo: el de la semilla (acceso total en
 * `build_access`) o un miembro activo del grupo Administrador sembrado. El
 * `is_admin` del documento no cuenta: no es autoridad.
 */
export async function is_badge_exempt_admin(
	store: ImperiumStore,
	user: ImperiumDoc | null | undefined,
): Promise<boolean> {
	if (!user) return false;
	if (String(user._ref ?? '') === SEED_ADMIN_REF) return true;
	if (!store.has('user-group')) return false;
	const group = await store.find_where('user-group', { _ref: ADMIN_USER_GROUP_REF });
	if (!group || group.is_active === false) return false;
	const uid = String(user._id ?? user.id ?? '');
	const members = Array.isArray(group.user_ids) ? group.user_ids : [];
	return (
		!!uid &&
		members.some((m: unknown) =>
			String(m && typeof m === 'object' ? ((m as ImperiumDoc)._id ?? (m as ImperiumDoc).id) : m) === uid,
		)
	);
}

export function user_is_badge_only(user: ImperiumDoc | null | undefined): boolean {
	return String(user?.login_mode ?? '').trim() === 'badge_only';
}

/**
 * Regla del bloqueo para un login con contraseña ya validada. `null` = entra.
 * Los administradores siempre entran (rescate); el llamador lo deja en la bitácora.
 */
export function password_login_block(
	user: ImperiumDoc,
	terminal: BadgeTerminal | null,
	is_admin: boolean,
): PasswordLoginBlock | null {
	if (is_admin) return null;
	if (terminal?.badge_only) {
		return { status: 403, error: 'badge_only_terminal', message: BADGE_ONLY_TERMINAL_MESSAGE };
	}
	if (user_is_badge_only(user)) {
		return { status: 403, error: 'badge_only_user', message: BADGE_ONLY_USER_MESSAGE };
	}
	return null;
}

export function read_terminal_token(req: Request): string {
	const raw = req.headers.get('cookie') ?? '';
	for (const part of raw.split(';')) {
		const [k, ...v] = part.trim().split('=');
		if (k === TERMINAL_COOKIE) {
			try {
				return decodeURIComponent(v.join('=')).trim();
			} catch {
				return '';
			}
		}
	}
	return '';
}

export async function read_terminal(sql: Bun.SQL, req: Request): Promise<BadgeTerminal | null> {
	const token = read_terminal_token(req);
	if (!TERMINAL_TOKEN_RE.test(token)) return null;
	const token_hash = hash_terminal_token(token);
	try {
		await ensure_badge_terminal_table(sql);
		const rows = (await sql.unsafe(
			`SELECT id, name, badge_only, token_hash FROM public.imperium_badge_terminal
       WHERE token_hash = $1 AND revoked_at IS NULL LIMIT 1`,
			[token_hash],
		)) as Array<{ id: string; name: string; badge_only: boolean; token_hash: string }>;
		const row = rows[0];
		if (!row || !safe_equal_hex(row.token_hash, token_hash)) return null;
		return { id: row.id, name: row.name, badge_only: row.badge_only === true };
	} catch {
		return null;
	}
}

export async function register_terminal(
	sql: Bun.SQL,
	actor_id: string,
	name: string,
): Promise<{ token: string; terminal: BadgeTerminal }> {
	await ensure_badge_terminal_table(sql);
	const token = `igt1_${randomBytes(32).toString('base64url')}`;
	const id = randomBytes(12).toString('hex');
	const clean = name.trim().slice(0, 80) || 'Terminal';
	await sql.unsafe(
		`INSERT INTO public.imperium_badge_terminal (id, token_hash, name, badge_only, created_by)
     VALUES ($1, $2, $3, TRUE, $4)`,
		[id, hash_terminal_token(token), clean, actor_id],
	);
	return { token, terminal: { id, name: clean, badge_only: true } };
}

export async function revoke_terminal(sql: Bun.SQL, terminal_id: string, actor_id: string): Promise<void> {
	await ensure_badge_terminal_table(sql);
	await sql.unsafe(
		`UPDATE public.imperium_badge_terminal SET revoked_at = now(), revoked_by = $2
     WHERE id = $1 AND revoked_at IS NULL`,
		[terminal_id, actor_id],
	);
}

export function terminal_set_cookie(token: string, opts: { https: boolean; clear?: boolean }): string {
	const secure = opts.https ? '; Secure' : '';
	if (opts.clear || !token) {
		return `${TERMINAL_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
	}
	return `${TERMINAL_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TERMINAL_COOKIE_MAX_AGE_S}${secure}`;
}
