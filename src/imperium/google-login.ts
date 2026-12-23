import { createPublicKey, verify, type KeyObject, type webcrypto } from 'node:crypto';

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

const EMISORES = new Set(['accounts.google.com', 'https://accounts.google.com']);
const SEGMENTO_RE = /^[A-Za-z0-9_-]+$/;
const TENANT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_AGE_RE = /(?:^|,)\s*max-age=(\d+)/i;
const JWKS_TTL_POR_DEFECTO_S = 300;
const REINTENTO_KID_DESCONOCIDO_MS = 60_000;
const TIMEOUT_MS = 5000;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export type GoogleLoginConfig = {
	ticket: { url: string; token: string; tenant_id: string | null } | null;
	client_id: string | null;
	authorize_url: string | null;
};

export class GoogleLoginError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

export const GOOGLE_LOGIN_NOT_CONFIGURED = new GoogleLoginError(
	503,
	'google_login_not_configured',
	'El inicio de sesión con Google no está configurado en este servidor.',
);
const ticket_invalido = () =>
	new GoogleLoginError(401, 'invalid_or_expired_ticket', 'El enlace de Google ya no es válido. Vuelve a intentarlo.');
const token_invalido = () =>
	new GoogleLoginError(401, 'invalid_id_token', 'No se pudo validar tu cuenta de Google.');
const orquestador_no_disponible = () =>
	new GoogleLoginError(502, 'orquestador_unavailable', 'No se pudo contactar al portal de acceso. Inténtalo de nuevo.');
const google_no_disponible = () =>
	new GoogleLoginError(502, 'google_unavailable', 'No se pudo contactar a Google. Inténtalo de nuevo.');

function url_base(raw: unknown): string | null {
	const texto = String(raw ?? '').trim();
	if (!texto) return null;
	try {
		const url = new URL(texto);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		return url.href.replace(/\/+$/, '');
	} catch {
		return null;
	}
}

export function google_login_config(env: Record<string, string | undefined>): GoogleLoginConfig {
	const url = url_base(env.IMPERIUM_ORQUESTADOR_URL);
	const token = String(env.IMPERIUM_ORQUESTADOR_SYNC_TOKEN ?? '').trim();
	const slug = String(env.IMPERIUM_ORQUESTADOR_TENANT_SLUG ?? '').trim();
	const ticket = url && token ? { url, token, tenant_id: TENANT_SLUG_RE.test(slug) ? slug : null } : null;
	const client_id = String(env.IMPERIUM_GOOGLE_CLIENT_ID ?? '').trim() || null;
	const publica = url_base(env.IMPERIUM_ORQUESTADOR_PUBLIC_URL) ?? url;
	const authorize_url =
		ticket && client_id && publica
			? `${GOOGLE_AUTHORIZE_URL}?${new URLSearchParams({
					client_id,
					redirect_uri: `${publica}/auth/google/callback`,
					response_type: 'code',
					scope: 'openid email',
					prompt: 'select_account',
				})}`
			: null;
	return { ticket, client_id, authorize_url };
}

function segmento_json(segmento: string): Record<string, unknown> {
	try {
		const v: unknown = JSON.parse(Buffer.from(segmento, 'base64url').toString('utf8'));
		if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
	} catch {}
	throw token_invalido();
}

function correo(valor: unknown): string | null {
	const email = String(valor ?? '').trim().toLowerCase();
	return email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
}

export type GoogleIdTokenVerifier = (id_token: string, client_id: string) => Promise<string>;

export function google_id_token_verifier(
	opciones: { fetch?: Fetch; now?: () => number; jwks_url?: string } = {},
): GoogleIdTokenVerifier {
	const pedir: Fetch = opciones.fetch ?? ((url, init) => fetch(url, init));
	const ahora = opciones.now ?? Date.now;
	const jwks_url = opciones.jwks_url ?? GOOGLE_JWKS_URL;
	let cache: { llaves: Map<string, KeyObject>; vence: number; pedido: number } | null = null;

	async function cargar_jwks(): Promise<void> {
		const pedido = ahora();
		let r: Response;
		let cuerpo: unknown;
		try {
			r = await pedir(jwks_url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
			cuerpo = await r.json();
		} catch {
			throw google_no_disponible();
		}
		const keys = (cuerpo as { keys?: unknown })?.keys;
		if (!r.ok || !Array.isArray(keys)) throw google_no_disponible();
		const llaves = new Map<string, KeyObject>();
		for (const jwk of keys as (webcrypto.JsonWebKey & { kid?: unknown })[]) {
			if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || (jwk.alg !== undefined && jwk.alg !== 'RS256')) continue;
			try {
				llaves.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
			} catch {}
		}
		const max_age = Number(MAX_AGE_RE.exec(r.headers.get('cache-control') ?? '')?.[1] ?? JWKS_TTL_POR_DEFECTO_S);
		cache = { llaves, vence: pedido + max_age * 1000, pedido };
	}

	async function llave(kid: string): Promise<KeyObject> {
		const vigente = cache !== null && ahora() < cache.vence;
		const k = vigente ? cache?.llaves.get(kid) : undefined;
		if (k) return k;
		if (!vigente || ahora() - (cache?.pedido ?? 0) >= REINTENTO_KID_DESCONOCIDO_MS) await cargar_jwks();
		const nueva = cache?.llaves.get(kid);
		if (!nueva) throw token_invalido();
		return nueva;
	}

	return async (id_token, client_id) => {
		const partes = id_token.split('.');
		if (partes.length !== 3 || !partes.every((p) => SEGMENTO_RE.test(p))) throw token_invalido();
		const [h, p, firma] = partes as [string, string, string];
		const header = segmento_json(h);
		if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid === '') throw token_invalido();
		const clave = await llave(header.kid);
		let firma_valida = false;
		try {
			firma_valida = verify('RSA-SHA256', Buffer.from(`${h}.${p}`), clave, Buffer.from(firma, 'base64url'));
		} catch {}
		if (!firma_valida) throw token_invalido();
		const c = segmento_json(p);
		const email = correo(c.email);
		const valido =
			typeof c.iss === 'string' &&
			EMISORES.has(c.iss) &&
			c.aud === client_id &&
			typeof c.exp === 'number' &&
			c.exp * 1000 > ahora() &&
			c.email_verified === true &&
			typeof c.sub === 'string' &&
			c.sub.trim() !== '' &&
			email !== null;
		if (!valido) throw token_invalido();
		return email as string;
	};
}

export async function consume_google_ticket(
	ticket: string,
	config: NonNullable<GoogleLoginConfig['ticket']>,
	pedir: Fetch,
): Promise<string> {
	let r: Response;
	let cuerpo: unknown;
	try {
		r = await pedir(`${config.url}/internal/auth/google/tickets/consume`, {
			method: 'POST',
			headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
			body: JSON.stringify(config.tenant_id ? { ticket, tenant_id: config.tenant_id } : { ticket }),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		cuerpo = await r.json().catch(() => null);
	} catch {
		throw orquestador_no_disponible();
	}
	if (r.status === 401 && (cuerpo as { error?: unknown } | null)?.error === 'invalid_or_expired_ticket') {
		throw ticket_invalido();
	}
	if (r.status === 400) throw ticket_invalido();
	const email = correo((cuerpo as { email?: unknown } | null)?.email);
	if (!r.ok || !email) throw orquestador_no_disponible();
	return email;
}

export type GoogleLoginDeps = {
	config: GoogleLoginConfig;
	fetch: Fetch;
	verify_id_token: GoogleIdTokenVerifier;
};

let verificador_por_defecto: GoogleIdTokenVerifier | null = null;

export function default_google_login_deps(): GoogleLoginDeps {
	verificador_por_defecto ??= google_id_token_verifier();
	return {
		config: google_login_config(process.env),
		fetch: (url, init) => fetch(url, init),
		verify_id_token: verificador_por_defecto,
	};
}

export async function resolve_google_email(body: Record<string, unknown>, deps: GoogleLoginDeps): Promise<string> {
	const { config } = deps;
	if (!config.ticket && !config.client_id) throw GOOGLE_LOGIN_NOT_CONFIGURED;
	const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
	const id_token = typeof body.id_token === 'string' ? body.id_token.trim() : '';
	if (ticket) {
		if (!config.ticket) throw GOOGLE_LOGIN_NOT_CONFIGURED;
		if (ticket.length > 512) throw ticket_invalido();
		return consume_google_ticket(ticket, config.ticket, deps.fetch);
	}
	if (id_token) {
		if (!config.client_id) throw GOOGLE_LOGIN_NOT_CONFIGURED;
		if (id_token.length > 8192) throw token_invalido();
		return deps.verify_id_token(id_token, config.client_id);
	}
	throw new GoogleLoginError(400, 'missing_credential', 'Falta el ticket o el token de Google.');
}
