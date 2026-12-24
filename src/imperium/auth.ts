/**
 * Auth Imperium: login/sesión/menús contra `user` + `access-rights` + `menu-management`.
 */
import { to_coronium_icon } from './coronium-icons.ts';
import {
	GENERIC_CREDENTIALS_MESSAGE,
	PUBLIC_LOGIN_DESTINATION,
	authenticate_for_surface,
	can_enter_internal,
	type AuthSurface,
} from '@opus-perpetuus/imperium-core-kit';
import { as_array, as_object, ok, type ImperiumDoc } from './envelope.ts';
import { read_imperium_body } from './body.ts';
import { prepare_user_write } from './crud.ts';
import { PREFER_OWNER, type ImperiumStore, type SubjectInfo } from './store.ts';
import {
	ensure_super_admin_tracker_menu,
	should_hide_tracker_menu,
} from './postgres-table-tracker.ts';
import { disabled_subject_slugs } from './subjects-admin.ts';
import {
	load_installed_menu_snapshots,
	overlay_snapshot_menus,
} from './snapshot-menu-overlay.ts';
import {
	email_is_configured,
	resolve_email_settings,
	send_password_reset_email,
	send_subject_notification_email,
} from './email.ts';
import { read_public_registration } from './public-registration.ts';
import { ensure_auth_attempts_table, record_auth_attempt } from './auth-attempts.ts';
import { ensure_user_device_table } from './user-device.ts';
import {
	handle_push_login_enroll,
	handle_push_login_link,
	handle_push_login_nonce,
} from './push-login-enroll.ts';
import { handle_passkeys } from './passkeys.ts';
import {
	BADGE_RESOURCE,
	BADGE_SESSION,
	authenticate_badge,
	issue_badge,
	reset_badge_pin,
	revoke_badge,
} from './badge.ts';
import { share_binding_of } from './share-binding.ts';
import {
	find_user_by_define_token,
	find_user_by_reset_token,
	generate_password_reset,
	issue_password_define_grant,
	PASSWORD_DEFINE_KIND,
} from './password-reset.ts';
import {
	consume_login_limits,
	consume_password_reset_ip_limit,
	consume_password_reset_request_limits,
	consume_public_register_limits,
	ensure_auth_rate_limit_table,
	normalize_auth_rate_limit_email,
	request_ip,
} from './auth-rate-limit.ts';
import {
	access_flag,
	assert_record_in_scope,
	build_model_denied_message,
	load_record_rules_by_model,
	record_rule_lookup_keys,
	record_rule_scope_from_access,
	type RecordRuleOperationFlag,
} from './record-rules.ts';
import { debug_error, debug_info } from './debug-request-log.ts';
import { report_archived_login_attempt } from './archived-login-alert.ts';
import {
	access_has_full_admin_scope,
	collect_group_menu_ids,
	filter_menus_for_access,
	keep_reshaped_menus_for_access,
} from './group-access.ts';
import { disconnect_sockets_for_auth_sid } from './socket-stub.ts';
import { is_chat_private_resource } from './chat-access.ts';
import { FEATURE_MAP_TEST_COLUMN_DDL } from './feature-map-test.ts';
import { interactive_manual_readable } from './interactive-manual-access.ts';
import {
	is_badge_exempt_admin,
	password_login_block,
	read_terminal,
	register_terminal,
	revoke_terminal,
	terminal_set_cookie,
} from './badge-terminal.ts';
import {
	default_google_login_deps,
	GoogleLoginError,
	resolve_google_email,
	type GoogleLoginDeps,
} from './google-login.ts';

const COOKIE = 'connect.sid';
const SECRET = process.env.SESSION_SECRET ?? 'imperium-modular-dev-session';
const SEED_ADMIN_REF = 'user-menu-management-0';

function id_list(value: unknown): string[] {
	return as_array(value)
		.map((item) => {
			if (item && typeof item === 'object') {
				const rec = item as Record<string, unknown>;
				return String(rec._id ?? rec.id ?? '');
			}
			return String(item ?? '');
		})
		.filter(Boolean);
}

type Session = {
	id: string;
	user: ImperiumDoc;
	expires: number;
	checked_at?: number;
};

const SESSION_RECHECK_MS = 60 * 1000;
const LAST_SEEN_WRITE_MS = 60 * 1000;

const memory = new Map<string, Session>();

/**
 * Trabajo de arranque, no de cada petición.
 *
 * Estas dos tablas se aseguraban en **toda** petición de la API: dos viajes a
 * Postgres en la ruta caliente para un `CREATE TABLE IF NOT EXISTS` que solo
 * puede cambiar algo la primera vez. Se recuerda la promesa por proceso y, si
 * falla, se olvida para que la siguiente petición lo vuelva a intentar.
 */
let session_tables_ready: Promise<void> | null = null;

export function ensure_session_table(sql: Bun.SQL): Promise<void> {
	session_tables_ready ??= (async () => {
		await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS public.imperium_sessions (
      id TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      ${FEATURE_MAP_TEST_COLUMN_DDL}
    )
  `);
		await ensure_auth_rate_limit_table(sql);
		await sql.unsafe(
			`CREATE INDEX IF NOT EXISTS imperium_sessions_user_id_idx ON public.imperium_sessions ((payload->>'_id'))`,
		);
		await ensure_auth_attempts_table(sql);
		await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS public.imperium_system_flag (
      key TEXT PRIMARY KEY,
      enabled BOOLEAN NOT NULL,
      minutes INTEGER,
      ${FEATURE_MAP_TEST_COLUMN_DDL}
    )
  `);
		await sql.unsafe(
			`ALTER TABLE public.imperium_system_flag ADD COLUMN IF NOT EXISTS minutes INTEGER`,
		);
		await sql.unsafe(
			`INSERT INTO public.imperium_system_flag (key, enabled)
       VALUES ('login_badge', TRUE)
       ON CONFLICT (key) DO NOTHING`,
		);
		await sql.unsafe(
			`INSERT INTO public.imperium_system_flag (key, enabled, minutes)
       VALUES ('badge_idle_minutes', TRUE, 15)
       ON CONFLICT (key) DO NOTHING`,
		);
		await ensure_user_device_table(sql);
	})().catch((err) => {
		session_tables_ready = null;
		throw err;
	});
	return session_tables_ready;
}

function auth_pathname(req: Request): string {
	const url = new URL(req.url);
	const path = url.pathname;
	if (path === '/api') return '/';
	if (path.startsWith('/api/')) return path.slice(4) || '/';
	return path;
}

export function is_public_login_post(req: Request): boolean {
	const path = auth_pathname(req);
	return (
		req.method.toUpperCase() === 'POST' &&
		(path === '/auth/public/login' ||
			path === '/auth/public/login/' ||
			path === '/auth/public/register' ||
			path === '/auth/public/register/')
	);
}

export function is_password_define_post(req: Request): boolean {
	if (req.method.toUpperCase() !== 'POST') return false;
	const path = auth_pathname(req).replace(/\/$/, '');
	return path === '/auth/password-reset/definir';
}

export function is_auth_login_post(req: Request): boolean {
	const path = auth_pathname(req);
	if (req.method.toUpperCase() !== 'POST') return false;
	return (
		path === '/auth/login' ||
		path === '/auth/login/' ||
		path === '/auth/public/login' ||
		path === '/auth/public/login/' ||
		path === '/auth/badge/login' ||
		path === '/auth/badge/login/' ||
		path === '/auth/google' ||
		path === '/auth/google/' ||
		path === '/auth/passkeys/login/options' ||
		path === '/auth/passkeys/login/options/' ||
		path === '/auth/passkeys/login/verify' ||
		path === '/auth/passkeys/login/verify/'
	);
}

/** GET públicos de sesión/marca: no deben esperar ensure_defaults del catálogo. */
export function is_public_auth_get(req: Request): boolean {
	const method = req.method.toUpperCase();
	if (method !== 'GET' && method !== 'HEAD') return false;
	const path = auth_pathname(req);
	return (
		path === '/auth' ||
		path === '/auth/' ||
		path.startsWith('/auth/branding') ||
		path === '/auth/badge/terminal' ||
		path === '/auth/badge/terminal/' ||
		path === '/auth/google' ||
		path === '/auth/google/'
	);
}

export async function handle_auth(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	url: URL,
): Promise<Response | null> {
	const path = url.pathname;
	if (!path.startsWith('/auth')) return null;
	const method = req.method.toUpperCase();
	const rest = path.slice('/auth'.length) || '/';

	if (method === 'POST' && (rest === '/login' || rest === '/login/')) {
		return login_on_surface(store, sql, req, 'staff');
	}
	if (
		method === 'POST' &&
		(rest === '/public/login' || rest === '/public/login/')
	) {
		return login_on_surface(store, sql, req, 'public');
	}
	if (method === 'POST' && (rest === '/badge/login' || rest === '/badge/login/')) {
		return login_with_badge(store, sql, req);
	}
	if (rest === '/google' || rest === '/google/') {
		if (method === 'POST') return login_with_google(store, sql, req);
		if (method === 'GET' || method === 'HEAD') return google_login_status();
	}
	if (method === 'POST' && (rest === '/badge/issue' || rest === '/badge/issue/')) {
		return issue_badge_for_session(store, sql, req);
	}
	if (method === 'POST' && (rest === '/badge/pin' || rest === '/badge/pin/')) {
		return set_own_badge_pin(store, sql, req);
	}
	if (rest === '/badge/terminal' || rest === '/badge/terminal/') {
		if (method === 'GET' || method === 'HEAD') return get_badge_terminal(store, sql, req);
		if (method === 'POST') return mark_badge_terminal(store, sql, req);
		if (method === 'DELETE') return unmark_badge_terminal(store, sql, req);
	}
	if (method === 'POST' && (rest === '/badge/revoke' || rest === '/badge/revoke/')) {
		return revoke_user_badge(store, sql, req);
	}
	if (method === 'POST' && (rest === '/push/enroll' || rest === '/push/enroll/')) {
		return handle_push_login_enroll(store, sql, req);
	}
	if (method === 'POST' && (rest === '/push/link' || rest === '/push/link/')) {
		return handle_push_login_link(store, sql, req);
	}
	if (method === 'POST' && (rest === '/push/nonce' || rest === '/push/nonce/')) {
		return handle_push_login_nonce(store, sql, req);
	}
	if (rest === '/passkeys' || rest.startsWith('/passkeys/')) {
		return handle_passkeys(store, sql, req, rest.slice('/passkeys'.length));
	}

	if (
		method === 'POST' &&
		(rest === '/logout' ||
			rest === '/logout/' ||
			rest === '/' ||
			rest === '')
	) {
		const sid = read_sid(req);
		if (sid) await destroy_session(sql, sid);
		return with_cookie(Response.json({ ok: true }), '', true, req);
	}
	if (method === 'DELETE' && (rest === '/' || rest === '')) {
		const sid = read_sid(req);
		if (sid) await destroy_session(sql, sid);
		return with_cookie(Response.json({ ok: true }), '', true, req);
	}

	if (method === 'POST' && rest.startsWith('/password-reset/request')) {
		const body = await read_imperium_body(req);
		const email = normalize_auth_rate_limit_email(body.email);
		const limited = await consume_password_reset_request_limits(
			sql,
			email,
			request_ip(req),
		);
		if (limited) {
			return Response.json(limited, { status: 429 });
		}
		const user = email ? await store.find_where('user', { email }) : null;
		if (user && user.is_active !== false) {
			const settings = await resolve_email_settings(store);
			const origin = req.headers.get('origin') ?? '';
			const generated = await generate_password_reset(
				store,
				user,
				'recovery',
				settings,
				origin,
			);
			if (email_is_configured(settings)) {
				try {
					await send_password_reset_email({
						settings,
						to: String(user.email ?? email),
						link: generated.link,
						kind: 'recovery',
						user_name: String(user.name ?? ''),
					});
				} catch {
					/* la respuesta al cliente debe ser genérica */
				}
			}
		}
		return Response.json({
			message:
				'Si el correo está registrado, te enviaremos un enlace para recuperar tu contraseña.',
		});
	}
	if (method === 'GET' && rest.startsWith('/password-reset/validate')) {
		const limited = await consume_password_reset_ip_limit(
			sql,
			request_ip(req),
		);
		if (limited) {
			return Response.json(limited, { status: 429 });
		}
		const codigo = String(url.searchParams.get('codigo') ?? '').trim();
		const user = await find_user_by_reset_token(store, codigo);
		return Response.json({
			valid: Boolean(user),
			type: user ? String(user.reset_password_kind ?? 'recovery') : null,
		});
	}
	if (method === 'GET' && rest.startsWith('/branding')) {
		if (rest.startsWith('/branding/logo')) {
			return branding_logo(store);
		}
		const background = login_background_target(rest);
		if (background) {
			return branding_image(
				store,
				background.ref,
				'Fondo no configurado',
				'Fondo no encontrado',
			);
		}
		if (rest === '/branding' || rest === '/branding/') {
			return branding_json(store, sql);
		}
		return new Response('No encontrado', { status: 404 });
	}

	if (method === 'POST' && rest.startsWith('/password-reset/login')) {
		const limited = await consume_password_reset_ip_limit(
			sql,
			request_ip(req),
		);
		if (limited) {
			return Response.json(limited, { status: 429 });
		}
		const body = await read_imperium_body(req);
		const codigo = String(body.codigo ?? '').trim();
		const user = await find_user_by_reset_token(store, codigo);
		// El token de definir no vuelve a abrir sesión: si lo hiciera, el wizard
		// podría renovarse solo reenviando ese token a este login.
		if (!user || user.reset_password_kind === PASSWORD_DEFINE_KIND) {
			return Response.json(
				{
					message: 'El enlace no es válido o ya expiró.',
					error: 'El enlace no es válido o ya expiró.',
				},
				{ status: 400 },
			);
		}
		const grant = await issue_password_define_grant(store, user);
		const safe = public_user(user);
		const session = await create_session(sql, safe);
		const access_rights = await build_access(store, safe);
		const menus = await build_menus(store, sql, access_rights);
		return with_cookie(
			Response.json({
				user: safe,
				menus,
				access_rights,
				puede_definir_contrasena: true,
				token: grant.token,
			}),
			session.id,
			false,
			req,
		);
	}

	if (method === 'POST' && rest.startsWith('/password-reset/definir')) {
		const limited = await consume_password_reset_ip_limit(
			sql,
			request_ip(req),
		);
		if (limited) {
			return Response.json(limited, { status: 429 });
		}
		const body = await read_imperium_body(req);
		const defined = await define_password_with_grant(
			store,
			String(body.token ?? ''),
			String(body.password ?? ''),
		);
		if (!defined.ok) {
			return Response.json(
				{ message: defined.message, error: defined.message },
				{ status: 400 },
			);
		}
		return Response.json({ message: 'Tu contraseña se actualizó.' });
	}

	if (
		method === 'POST' &&
		(rest === '/public/register' || rest === '/public/register/')
	) {
		return register_public_user(store, sql, req);
	}

	const session = await load_session(sql, req);
	const actor = session?.user ?? (cli_user_lookup ? await cli_user_lookup(req) : null);
	if (!actor) {
		return Response.json(
			{ error: 'No estás autenticado', message: 'No estás autenticado' },
			{ status: 401 },
		);
	}

	if (method === 'GET' && (rest === '/' || rest === '')) {
		return Response.json(actor);
	}
	if (method === 'GET' && rest.startsWith('/menus')) {
		const access_rights = await build_access(store, actor);
		const menus = await build_menus(store, sql, access_rights);
		return Response.json({ menus, access_rights });
	}
	return Response.json(actor);
}

/**
 * Busca primero la cookie de la GUI; si no hay sesión, un Bearer `icli_…`
 * (la CLI). El usuario es el mismo de la GUI, con el mismo `build_access`.
 * Los tokens MCP (`isic_`) no autentican aquí: siguen en `/api/mcp-agent/v1`.
 */
type CliUserLookup = (req: Request) => Promise<ImperiumDoc | null>;
let cli_user_lookup: CliUserLookup | null = null;

export function bind_cli_user_lookup(fn: CliUserLookup | null): void {
	cli_user_lookup = fn;
}

export async function current_user(
	sql: Bun.SQL,
	req: Request,
): Promise<ImperiumDoc | null> {
	const s = await load_session(sql, req);
	if (s?.user) return s.user;
	// El token CLI nace del mismo login de la GUI: un usuario legado sin `type`
	// es del personal igual que en su sesión, o las apps lo verían externo.
	const cli_user = cli_user_lookup ? await cli_user_lookup(req) : null;
	return cli_user ? with_session_principal_type(cli_user) : null;
}

const DEFINE_PASSWORD_INVALID =
	'El enlace para definir la contraseña no es válido o ya expiró.';

export async function define_password_with_grant(
	store: ImperiumStore,
	token: string,
	password: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
	const user = await find_user_by_define_token(store, token);
	if (!user) return { ok: false, message: DEFINE_PASSWORD_INVALID };
	let prepared: ImperiumDoc;
	try {
		prepared = await prepare_user_write(
			'user',
			{ password } as ImperiumDoc,
			true,
		);
	} catch (err) {
		return { ok: false, message: String((err as Error).message) };
	}
	await store.update('user', String(user._id), {
		password: prepared.password,
		reset_password_token_hash: null,
		reset_password_expires: null,
		reset_password_kind: null,
		recovery_token: null,
		recovery_expires: null,
	});
	return { ok: true };
}

export function public_user(user: ImperiumDoc): ImperiumDoc {
	const {
		password: _p,
		reset_password_token_hash: _h,
		reset_password_expires: _e,
		reset_password_kind: _k,
		recovery_token: _rt,
		recovery_expires: _re,
		...rest
	} = user;
	return rest;
}

async function verify_password(plain: string, hash: string): Promise<boolean> {
	try {
		if (await Bun.password.verify(plain, hash)) return true;
	} catch {
		/* hashes de node-argon2 a veces no los acepta Bun.password */
	}
	try {
		const argon2 = await import('argon2');
		return await argon2.verify(hash, plain);
	} catch {
		return false;
	}
}

export async function dummy_verify(): Promise<boolean> {
	try {
		const dummy = await Bun.password.hash(
			'imperium-dummy-login',
			'argon2id',
		);
		await Bun.password.verify('x', dummy);
	} catch {
		/* ignore */
	}
	return false;
}

/**
 * Alta de un cliente del sitio publico.
 *
 * El goal del producto dice que puede haber usuarios publicos que no sean del
 * personal, pero no habia forma de que existiera ninguno: ni registro, ni nada
 * que creara un `type: external`. Esto es esa puerta, y solo esa.
 *
 * El documento se arma con lista blanca —nombre, correo y contraseña— y nunca
 * con lo que venga en el cuerpo. Aceptar un spread dejaria colar `_ref`,
 * `groups` o `access_rights`, y el administrador de verdad no se decide por
 * `is_admin` sino por el `_ref` de la semilla y por los grupos: un registro
 * publico que copiara el cuerpo seria una via de escalada.
 *
 * La contraseña la valida y la hashea `prepare_user_write`, el mismo camino que
 * el alta interna (Argon2id, minimo de longitud), para que no haya dos reglas.
 */
async function register_public_user(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Response> {
	const body = await read_imperium_body(req);
	const email = normalize_auth_rate_limit_email(body.email);

	// Cubo propio: darse de alta y recuperar la contraseña no deben gastarse el
	// presupuesto la una a la otra.
	const limited = await consume_public_register_limits(
		sql,
		email,
		request_ip(req),
	);
	if (limited) return Response.json(limited, { status: 429 });

	const read = read_public_registration(body);
	if (!read.ok) {
		return Response.json(
			{ error: read.message, message: read.message },
			{ status: 400 },
		);
	}

	let doc: ImperiumDoc;
	try {
		doc = await prepare_user_write(
			'user',
			{
				name: read.value.name,
				email: read.value.email,
				password: read.value.password,
				type: 'external',
			} as ImperiumDoc,
			true,
		);
	} catch (err) {
		// Longitud minima y demas reglas de contraseña: el mensaje del núcleo ya
		// esta escrito para que lo lea una persona.
		return Response.json(
			{ error: String((err as Error).message), message: String((err as Error).message) },
			{ status: 400 },
		);
	}

	let created: ImperiumDoc;
	try {
		created = (await store.insert('user', doc)) as ImperiumDoc;
	} catch (err) {
		// El correo es unico en la base. Decir "ya existe" delataria que esa
		// cuenta esta registrada, asi que se responde lo mismo que si el dato
		// fuera invalido y se deja que la persona entre por "Iniciar sesion".
		debug_error(`registro publico rechazado: ${String((err as Error).message)}`);
		return Response.json(
			{
				error: 'No se pudo crear la cuenta',
				message:
					'No se pudo crear la cuenta con ese correo. Si ya tienes una, inicia sesión.',
			},
			{ status: 409 },
		);
	}

	const safe = public_user(created);
	safe.type = 'external';
	safe.is_admin = false;
	const session = await create_session(sql, safe);
	void send_public_welcome(store, read.value.name, read.value.email);
	return with_cookie(
		Response.json({ user: safe, destination: PUBLIC_LOGIN_DESTINATION }),
		session.id,
		false,
		req,
	);
}

/**
 * Bienvenida al cliente que se acaba de dar de alta.
 *
 * Le confirma con qué correo quedó la cuenta —el que tendrá que usar para
 * entrar— y le avisa si alguien la creó con su dirección sin pedírselo. Sin
 * correo configurado no hay nada que mandar, y un servidor caído no debe
 * frenar ni tumbar el alta: va aparte y sus errores solo se registran.
 */
async function send_public_welcome(
	store: ImperiumStore,
	name: string,
	email: string,
): Promise<void> {
	try {
		const settings = await resolve_email_settings(store);
		if (!email_is_configured(settings)) return;
		const app_name = settings.app_name || 'la plataforma';
		await send_subject_notification_email({
			settings,
			to: email,
			title: `Tu cuenta en ${app_name} está lista`,
			body: [
				`Hola ${name}:`,
				`Creaste tu cuenta con el correo ${email}. Úsalo junto con tu contraseña para entrar cuando quieras.`,
				'Si tú no creaste esta cuenta, responde a este correo y la damos de baja.',
			].join('\n\n'),
		});
	} catch (err) {
		debug_error(`bienvenida de alta publica no enviada: ${String((err as Error).message)}`);
	}
}

async function login_on_surface(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	surface: AuthSurface,
): Promise<Response> {
	const body = await read_imperium_body(req);
	const email = normalize_auth_rate_limit_email(body.email);
	const password = String(body.password ?? '');
	const limited = await consume_login_limits(sql, email, request_ip(req));
	if (limited) {
		return Response.json(limited, { status: 429 });
	}
	if (!email || !password) {
		return Response.json(
			{
				message: 'Usuario o contraseña no válido',
				error: 'Usuario o contraseña no válido',
			},
			{ status: 400 },
		);
	}
	const user = await store.find_where('user', { email });
	const hash = String(user?.password ?? '');
	const ok_pw =
		user && user.is_active !== false && hash
			? await verify_password(password, hash)
			: await dummy_verify();
	const gate = authenticate_for_surface(surface, user, Boolean(ok_pw));
	if (!gate.ok) {
		if (user && user.is_active === false) {
			debug_error('Usuario no encontrado o inactivo');
			await report_archived_login_attempt(store, user);
		}
		return Response.json(
			{
				message: GENERIC_CREDENTIALS_MESSAGE,
				error: GENERIC_CREDENTIALS_MESSAGE,
			},
			{ status: 401 },
		);
	}
	if (gate.kind !== 'external') {
		// #343: solo con la contraseña ya validada, así una contraseña mala
		// sigue siendo el 401 genérico.
		const blocked = await badge_only_block(store, sql, req, user as ImperiumDoc, 'password');
		if (blocked) return blocked;
	}
	const safe = public_user(user as ImperiumDoc);
	if (gate.kind === 'external') {
		safe.type = 'external';
		safe.is_admin = false;
	}
	const session = await create_session(sql, safe);
	debug_info('Sesión guardada correctamente');
	if (surface === 'public') {
		return with_cookie(
			Response.json({
				user: safe,
				destination: gate.destination,
			}),
			session.id,
			false,
			req,
		);
	}
	return staff_session_response(store, sql, req, safe, session.id, gate.destination);
}

async function badge_only_block(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	user: ImperiumDoc,
	method: 'password' | 'google',
): Promise<Response | null> {
	if (!(await read_login_badge_enabled(store, sql))) return null;
	const terminal = await read_terminal(sql, req);
	const is_admin = await is_badge_exempt_admin(store, user);
	const block = password_login_block(user, terminal, is_admin);
	const attempt = {
		method,
		user_id: String(user?._id ?? ''),
		ip: request_ip(req),
		device_id: terminal?.id ?? '',
		user_agent: req.headers.get('user-agent') ?? '',
	};
	if (block) {
		await record_auth_attempt(sql, { ...attempt, result: 'blocked', reason: block.error });
		return Response.json({ message: block.message, error: block.error }, { status: block.status });
	}
	if (terminal?.badge_only && is_admin) {
		await record_auth_attempt(sql, { ...attempt, result: 'ok', reason: 'admin_en_terminal_gafete' });
	}
	return null;
}

async function staff_session_response(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	safe: ImperiumDoc,
	sid: string,
	destination: string,
): Promise<Response> {
	const access_rights = await build_access(store, safe);
	const menus = await build_menus(store, sql, access_rights);
	return with_cookie(
		Response.json({ user: safe, menus, access_rights, destination }),
		sid,
		false,
		req,
	);
}

function google_login_status(): Response {
	const { config } = default_google_login_deps();
	return Response.json({
		enabled: Boolean(config.ticket || config.client_id),
		authorize_url: config.authorize_url,
	});
}

export async function login_with_google(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
	deps: GoogleLoginDeps = default_google_login_deps(),
): Promise<Response> {
	const limited = await consume_login_limits(sql, '', request_ip(req));
	if (limited) {
		return Response.json(limited, { status: 429 });
	}
	let email: string;
	try {
		email = normalize_auth_rate_limit_email(
			await resolve_google_email(await read_imperium_body(req), deps),
		);
	} catch (err) {
		if (!(err instanceof GoogleLoginError)) throw err;
		return Response.json({ error: err.code, message: err.message }, { status: err.status });
	}
	const user = await store.find_where('user', { email });
	const gate = authenticate_for_surface('staff', user, Boolean(user));
	if (!gate.ok) {
		if (user && user.is_active === false) {
			await report_archived_login_attempt(store, user);
		}
		return Response.json(
			{ message: GENERIC_CREDENTIALS_MESSAGE, error: GENERIC_CREDENTIALS_MESSAGE },
			{ status: 401 },
		);
	}
	const blocked = await badge_only_block(store, sql, req, user as ImperiumDoc, 'google');
	if (blocked) return blocked;
	const safe = public_user(user as ImperiumDoc);
	const session = await create_session(sql, safe);
	return staff_session_response(store, sql, req, safe, session.id, gate.destination);
}

async function issue_badge_for_session(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Response> {
	const user = await gui_session_user(sql, req);
	if (!user) {
		return Response.json({ message: 'No estás autenticado' }, { status: 401 });
	}
	if (!(await read_login_badge_enabled(store, sql))) {
		return Response.json({ message: 'El gafete está apagado' }, { status: 403 });
	}
	const user_id = String(user._id ?? user.id ?? '');
	const fresh = (await store.find_id('user', user_id)) ?? user;
	if (fresh.badge_can_issue !== true) {
		return Response.json(
			{ message: 'Este usuario no puede emitir gafetes' },
			{ status: 403 },
		);
	}
	try {
		const issued = await issue_badge(store, sql, user_id, user_id);
		return Response.json({
			token: issued.token,
			serie: issued.serie,
			token_prefix: issued.token_prefix,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : 'No se pudo emitir el gafete';
		return Response.json({ message }, { status: 400 });
	}
}

const OWN_BADGE_PIN_RE = /^\d{4}$/;

async function set_own_badge_pin(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Response> {
	const user = await gui_session_user(sql, req);
	if (!user) {
		return Response.json({ message: 'No estás autenticado' }, { status: 401 });
	}
	const body = await read_imperium_body(req);
	const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
	if (!OWN_BADGE_PIN_RE.test(pin)) {
		return Response.json({ message: 'El PIN debe tener 4 dígitos' }, { status: 400 });
	}
	const user_id = String(user._id ?? user.id ?? '');
	const badge = user_id
		? await store.find_where(BADGE_RESOURCE, { user_id, estado: 'activo' })
		: null;
	if (!badge?._id) {
		return Response.json({ message: 'No tienes un gafete activo' }, { status: 404 });
	}
	try {
		const updated = await reset_badge_pin(store, String(badge._id), pin);
		if (!updated) {
			return Response.json({ message: 'No tienes un gafete activo' }, { status: 404 });
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : 'No se pudo guardar el PIN';
		return Response.json({ message }, { status: 400 });
	}
	return Response.json({ ok: true });
}

/** `GET /auth/badge/terminal`: ¿esta terminal es «solo gafete»? Público: lo pide el login. */
async function get_badge_terminal(store: ImperiumStore, sql: Bun.SQL, req: Request): Promise<Response> {
	const terminal = await read_terminal(sql, req);
	const enabled = terminal ? await read_login_badge_enabled(store, sql).catch(() => false) : false;
	return Response.json({
		badge_only: enabled && terminal?.badge_only === true,
		name: terminal?.name ?? null,
	});
}

async function admin_session(store: ImperiumStore, sql: Bun.SQL, req: Request): Promise<ImperiumDoc | Response> {
	const user = await gui_session_user(sql, req);
	if (!user) return Response.json({ message: 'No estás autenticado' }, { status: 401 });
	if (!(await is_badge_exempt_admin(store, user))) {
		return Response.json({ message: 'Solo un administrador puede hacer esto' }, { status: 403 });
	}
	return user;
}

/** `POST /auth/badge/terminal {name}`: el administrador marca este equipo como «solo gafete». */
async function mark_badge_terminal(store: ImperiumStore, sql: Bun.SQL, req: Request): Promise<Response> {
	const admin = await admin_session(store, sql, req);
	if (admin instanceof Response) return admin;
	const previous = await read_terminal(sql, req);
	const actor = String(admin._id ?? admin.id ?? '');
	if (previous) await revoke_terminal(sql, previous.id, actor);
	const body = await read_imperium_body(req);
	const { token, terminal } = await register_terminal(sql, actor, String(body.name ?? ''));
	const headers = new Headers({ 'content-type': 'application/json' });
	headers.append('set-cookie', terminal_set_cookie(token, { https: request_is_https(req) }));
	return new Response(JSON.stringify({ badge_only: true, name: terminal.name }), { status: 200, headers });
}

/** `DELETE /auth/badge/terminal`: el administrador regresa este equipo al login normal. */
async function unmark_badge_terminal(store: ImperiumStore, sql: Bun.SQL, req: Request): Promise<Response> {
	const admin = await admin_session(store, sql, req);
	if (admin instanceof Response) return admin;
	const terminal = await read_terminal(sql, req);
	if (terminal) await revoke_terminal(sql, terminal.id, String(admin._id ?? admin.id ?? ''));
	const headers = new Headers({ 'content-type': 'application/json' });
	headers.append('set-cookie', terminal_set_cookie('', { https: request_is_https(req), clear: true }));
	return new Response(JSON.stringify({ badge_only: false, name: null }), { status: 200, headers });
}

/** `POST /auth/badge/revoke {user_id, motivo}`: un administrador revoca el gafete activo de un usuario. */
async function revoke_user_badge(store: ImperiumStore, sql: Bun.SQL, req: Request): Promise<Response> {
	const admin = await admin_session(store, sql, req);
	if (admin instanceof Response) return admin;
	const body = await read_imperium_body(req);
	const user_id = String(body.user_id ?? '').trim();
	if (!user_id) return Response.json({ message: 'Falta el usuario' }, { status: 400 });
	const actor = String(admin._id ?? admin.id ?? '');
	let revoked = 0;
	for (const estado of ['activo', 'bloqueado']) {
		const badge = await store.find_where(BADGE_RESOURCE, { user_id, estado });
		if (badge?._id) {
			await revoke_badge(store, sql, actor, String(badge._id), String(body.motivo ?? 'revocado').slice(0, 120));
			revoked += 1;
		}
	}
	return Response.json({ ok: true, revoked });
}

async function login_with_badge(
	store: ImperiumStore,
	sql: Bun.SQL,
	req: Request,
): Promise<Response> {
	const auth = await authenticate_badge(store, sql, req, await read_imperium_body(req));
	if (!auth.ok) return Response.json(auth.body, { status: auth.status });
	const terminal = await read_terminal(sql, req);
	const global_idle_ms = await read_badge_idle_ms(sql);
	const idle = resolve_badge_idle_ms(auth.user, global_idle_ms);
	const safe: ImperiumDoc = {
		...public_user(auth.user),
		auth_method: 'badge',
		badge_id: String(auth.badge._id),
		badge_serie: auth.badge.serie,
		badge_entry_mode: auth.user.badge_entry_mode === 'kiosk' ? 'kiosk' : 'normal',
		badge_idle_locked: idle.locked,
		idle_ms: idle.idle_ms,
		badge_terminal_id: terminal?.id ?? null,
		badge_terminal_only: terminal?.badge_only === true,
		last_seen: Date.now(),
	};
	const session = await create_session(sql, safe, BADGE_SESSION.ttl_ms);
	const access_rights = await build_access(store, safe);
	const menus = await build_menus(store, sql, access_rights);
	return with_cookie(
		Response.json({ user: safe, menus, access_rights, destination: auth.destination }),
		session.id,
		false,
		req,
		BADGE_SESSION.ttl_ms / 1000,
	);
}

/**
 * Tipo explícito del principal de una sesión. Las sesiones solo nacen del login:
 * el público y el registro graban `type: 'external'`, así que una sesión (o el
 * dueño de un enlace compartido) sin tipo es del personal —los usuarios legados
 * no tienen `type`, igual que en `principal_kind` del kit—. Solo en esta
 * frontera se completa `internal`; fuera de ella `principal_type_of` niega.
 */
export function with_session_principal_type(user: ImperiumDoc): ImperiumDoc {
	const type = user.type;
	if (type !== undefined && type !== null && String(type) !== '') return user;
	return { ...user, type: 'internal' };
}

export async function create_session(
	sql: Bun.SQL,
	raw_user: ImperiumDoc,
	ttl_ms = 7 * 24 * 3600 * 1000,
): Promise<Session> {
	const user = with_session_principal_type(raw_user);
	const id = crypto.randomUUID();
	const expires = Date.now() + ttl_ms;
	const session: Session = { id, user, expires, checked_at: Date.now() };
	memory.set(id, session);
	await sql.unsafe(
		`INSERT INTO public.imperium_sessions (id, payload, expires_at)
     VALUES ($1, $2::jsonb, to_timestamp($3 / 1000.0))
     ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at`,
		[id, JSON.stringify(user), expires],
	);
	return session;
}

/**
 * Olvida todas las sesiones en memoria del proceso.
 *
 * `stored_session` responde desde este mapa sin mirar la base: después de
 * restaurar un respaldo (o de vaciar `imperium_sessions` a mano) una sesión
 * en memoria seguiría viva con el usuario de antes. Devuelve cuántas había.
 */
export function forget_all_sessions(): number {
	const count = memory.size;
	for (const id of memory.keys()) disconnect_sockets_for_auth_sid(id);
	memory.clear();
	return count;
}

/**
 * Re-autenticación para operaciones destructivas (restaurar la base): la
 * contraseña del usuario de la sesión, con el mismo limitador que el login.
 */
export async function verify_user_password(
	store: ImperiumStore,
	sql: Bun.SQL,
	user: ImperiumDoc,
	password: string,
	ip: string,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
	const email = normalize_auth_rate_limit_email(user.email);
	const limited = await consume_login_limits(sql, email, ip);
	if (limited) return { ok: false, status: 429, message: limited.message };
	if (!password) {
		return { ok: false, status: 400, message: 'Escribe tu contraseña para confirmar.' };
	}
	const id = String(user._id ?? user.id ?? '');
	const fresh = id ? await store.find_id('user', id).catch(() => null) : null;
	const row = fresh ?? (email ? await store.find_where('user', { email }) : null);
	const hash = String(row?.password ?? '');
	const ok_pw =
		row && row.is_active !== false && hash
			? await verify_password(password, hash)
			: await dummy_verify();
	if (!ok_pw) return { ok: false, status: 401, message: 'La contraseña no es correcta.' };
	return { ok: true };
}

async function destroy_session(sql: Bun.SQL, id: string): Promise<void> {
	memory.delete(id);
	disconnect_sockets_for_auth_sid(id);
	await sql.unsafe(`DELETE FROM public.imperium_sessions WHERE id = $1`, [
		id,
	]);
}

export async function destroy_sessions_for_user(
	sql: Bun.SQL,
	user_id: string,
	badge_id?: string,
): Promise<number> {
	const rows = (await sql.unsafe(
		badge_id
			? `DELETE FROM public.imperium_sessions WHERE payload->>'_id' = $1 AND payload->>'badge_id' = $2 RETURNING id`
			: `DELETE FROM public.imperium_sessions WHERE payload->>'_id' = $1 RETURNING id`,
		badge_id ? [user_id, badge_id] : [user_id],
	)) as { id: string }[];
	const ids = new Set(rows.map((row) => String(row.id)));
	for (const [id, session] of memory) {
		if (String(session.user._id ?? '') !== user_id) continue;
		if (badge_id && String(session.user.badge_id ?? '') !== badge_id) continue;
		ids.add(id);
	}
	for (const id of ids) {
		memory.delete(id);
		disconnect_sockets_for_auth_sid(id);
	}
	return ids.size;
}

async function load_session(
	sql: Bun.SQL,
	req: Request,
): Promise<Session | null> {
	// Con un enlace público la petición es del dueño, aunque el visitante
	// traiga su propia cookie.
	const shared = share_binding_of(req);
	if (shared) {
		return {
			id: `share:${shared.share_id}`,
			user: with_session_principal_type(shared.owner),
			expires: Number.MAX_SAFE_INTEGER,
		};
	}
	const id = read_sid(req);
	return id ? stored_session(sql, id) : null;
}

/**
 * Usuario de la cookie de la GUI, sin enlaces públicos ni tokens `icli_`.
 * Aprobar un código de dispositivo exige una sesión real del navegador.
 */
export async function gui_session_user(
	sql: Bun.SQL,
	req: Request,
): Promise<ImperiumDoc | null> {
	if (share_binding_of(req)) return null;
	const id = read_sid(req);
	return id ? ((await stored_session(sql, id))?.user ?? null) : null;
}

/** El socket solo trae el id de sesión de su handshake, no la petición HTTP. */
export async function user_for_session_id(
	sql: Bun.SQL,
	id: string,
): Promise<ImperiumDoc | null> {
	return (await stored_session(sql, id))?.user ?? null;
}

async function stored_session(sql: Bun.SQL, id: string): Promise<Session | null> {
	const now = Date.now();
	const mem = memory.get(id);
	const fresh =
		mem !== undefined &&
		mem.expires > now &&
		(mem.user.auth_method !== 'badge' || now - (mem.checked_at ?? 0) <= SESSION_RECHECK_MS);
	if (mem && fresh) return enforce_idle(sql, mem, now);
	const rows = await sql.unsafe(
		`SELECT payload, extract(epoch from expires_at) * 1000 AS exp FROM public.imperium_sessions WHERE id = $1`,
		[id],
	);
	const row = rows[0] as { payload: unknown; exp: number } | undefined;
	if (!row || Number(row.exp) < now) {
		memory.delete(id);
		return null;
	}
	const user = with_session_principal_type(as_object(row.payload) as ImperiumDoc);
	const session: Session = { id, user, expires: Number(row.exp), checked_at: now };
	memory.set(id, session);
	return enforce_idle(sql, session, now);
}

async function enforce_idle(sql: Bun.SQL, session: Session, now: number): Promise<Session | null> {
	if (session.user.auth_method === 'badge' && session.user.badge_idle_locked === true) {
		const own = Number(session.user.idle_ms ?? 0);
		if (!own) return session;
	}
	const idle_ms =
		session.user.auth_method === 'badge'
			? session.user.badge_idle_locked === true
				? Number(session.user.idle_ms ?? 0)
				: await read_badge_idle_ms(sql)
			: Number(session.user.idle_ms ?? 0);
	if (!idle_ms) return session;
	const last_seen = Number(session.user.last_seen ?? 0);
	if (now - last_seen > idle_ms) {
		await destroy_session(sql, session.id);
		return null;
	}
	if (now - last_seen >= LAST_SEEN_WRITE_MS) {
		session.user = { ...session.user, last_seen: now };
		await sql.unsafe(
			`UPDATE public.imperium_sessions SET payload = jsonb_set(payload, '{last_seen}', to_jsonb($2::bigint)) WHERE id = $1`,
			[session.id, now],
		);
	}
	return session;
}

export function read_sid(req: Request): string {
	const raw = req.headers.get('cookie') ?? '';
	const m = raw.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
	return m ? decodeURIComponent(m[1]!) : '';
}

export function request_is_https(req: Request): boolean {
	try {
		if (new URL(req.url).protocol === 'https:') return true;
	} catch {
		/* ignore */
	}
	const forwarded = (req.headers.get('x-forwarded-proto') ?? '')
		.split(',')[0]
		?.trim();
	return forwarded === 'https';
}

export function session_set_cookie(
	sid: string,
	opts: { https: boolean; clear?: boolean; max_age_s?: number },
): string {
	const secure = opts.https ? '; Secure' : '';
	if (opts.clear || !sid) {
		return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
	}
	return `${COOKIE}=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${opts.max_age_s ?? 7 * 24 * 3600}${secure}`;
}

function with_cookie(
	res: Response,
	sid: string,
	clear = false,
	req?: Request,
	max_age_s?: number,
): Response {
	const headers = new Headers(res.headers);
	headers.append(
		'set-cookie',
		session_set_cookie(sid, {
			https: req ? request_is_https(req) : false,
			clear,
			max_age_s,
		}),
	);
	return new Response(res.body, { status: res.status, headers });
}

export async function build_access(store: ImperiumStore, user: ImperiumDoc) {
	const is_admin = user._ref === SEED_ADMIN_REF;
	if (is_admin) {
		// El front (`is_model_available('Pedidos')`) compara contra
		// mongoose.models, no contra slugs kebab del catálogo. Solo los de
		// apps instaladas: así esas guardas ocultan lo de una app ausente.
		const models = [
			...new Set([
				...store
					.available_mongoose_models()
					.map((m) => m.model_name)
					.filter((model) => store.is_model_installed(model)),
				'Auth',
				'McpAgent',
				'ImperiumCli',
			]),
		];
		return {
			access_granted: true,
			has_full_access: true,
			has_user_groups: false,
			models,
			menu_ids: [] as string[],
			user_group_ids: [] as string[],
			user_group_refs: [] as string[],
			permissions_by_model: {},
			record_rules_by_model: {},
			user_group_names: [] as string[],
			allowed_groups: [] as string[],
			message: 'Permisos del usuario calculados correctamente',
			model: '',
			method: 'Leer',
		};
	}
	const uid = String(user._id ?? '');
	const groups: ImperiumDoc[] = [];
	const access_right_ids_assigned_to_any_group = new Set<string>();
	const record_rule_ids_assigned_to_any_group = new Set<string>();
	if (store.has('user-group')) {
		for await (const page of store.scan('user-group', { include_inactive: false })) {
			for (const group of page) {
				for (const id of id_list(group.access_rights_ids)) {
					access_right_ids_assigned_to_any_group.add(id);
				}
				for (const id of id_list(group.record_rules_ids)) {
					record_rule_ids_assigned_to_any_group.add(id);
				}
				if (uid && id_list(group.user_ids).includes(uid)) groups.push(group);
			}
		}
	}
	const user_group_reference_ids = new Set(
		groups.flatMap((g) =>
			[String(g._id ?? ''), String(g._ref ?? '')].filter(Boolean),
		),
	);
	const user_group_access_right_ids = new Set<string>();
	for (const g of groups) {
		for (const id of id_list(g.access_rights_ids))
			user_group_access_right_ids.add(id);
	}
	const mine: ImperiumDoc[] = [];
	if (store.has('access-rights')) {
		for await (const page of store.scan('access-rights', { include_inactive: false })) {
			for (const right of page) {
				const rid = String(right._id ?? '');
				const gid = String(right.group_id ?? '').trim();
				const belongs =
					user_group_access_right_ids.has(rid) ||
					(Boolean(gid) && user_group_reference_ids.has(gid));
				const keep = groups.length
					? belongs
					: !gid && !access_right_ids_assigned_to_any_group.has(rid);
				if (keep) mine.push(right);
			}
		}
	}
	// Los permisos sobreviven a la desinstalación; `models` no.
	const models = [
		...new Set(
			mine
				.filter((r) => access_flag(r.allow_read))
				.map((r) => String(r.model_id))
				.filter((model) => store.is_model_installed(model)),
		),
	];
	const permissions_by_model: Record<string, Record<string, boolean>> = {};
	for (const r of mine) {
		const mid = String(r.model_id ?? '');
		if (!mid) continue;
		const cur = permissions_by_model[mid] ?? {
			allow_read: false,
			allow_create: false,
			allow_update: false,
			allow_delete: false,
		};
		cur.allow_read ||= access_flag(r.allow_read);
		cur.allow_create ||= access_flag(r.allow_create);
		cur.allow_update ||= access_flag(r.allow_update);
		cur.allow_delete ||= access_flag(r.allow_delete);
		permissions_by_model[mid] = cur;
	}
	return {
		access_granted: true,
		has_full_access: false,
		has_user_groups: groups.length > 0,
		models,
		menu_ids: collect_group_menu_ids(groups),
		user_group_ids: groups.map((g) => String(g._id)),
		user_group_refs: groups
			.map((g) => String(g._ref ?? ''))
			.filter(Boolean),
		permissions_by_model,
		record_rules_by_model: await load_record_rules_by_model(
			store,
			groups,
			record_rule_ids_assigned_to_any_group,
		),
		user_group_names: groups.map((g) => String(g.name ?? '')),
		allowed_groups: [] as string[],
		message: 'Permisos del usuario calculados correctamente',
		model: '',
		method: 'Leer',
	};
}

/**
 * Extras que se sirven SIN sesión. La clave es `recurso:acción`, no la acción
 * suelta: indexar solo por nombre hacía pública la acción en CUALQUIER recurso
 * que la declarase.
 */
const PUBLIC_EXTRA_ACTIONS = new Set([
	'tickets:read_public_metadata',
	'tickets:create_public_ticket',
	'tickets:receive_interinstance_ticket',
	// Aviso firmado de Odoo; el handler exige la firma con TKSUPPORT.
	'tickets:receive_support_comment',
	'payments:public_catalog',
	'payments:public_checkout',
	'payments:public_session',
	'payments:stripe_webhook',
	'cobranza:stripe_webhook',
	'cobranza:mitec_webhook',
	// Aviso de Mercado Pago (órdenes de terminal); el handler exige x-signature con el secreto de la pasarela.
	'pos-session:mercadopago_orders_webhook',
	'agua:public_contrato',
	'agua:public_url',
	'messages:receive_interinstance_message',
	// El Chromium que arma el PDF pide las imágenes por `<img src=…>` y no
	// lleva cookie, así que esta tiene que seguir abierta. Lee un adjunto por
	// id y nada más.
	'reports:get_image_base64',
	// Llamadas y reuniones (contrato §0.4): el handler exige `meeting_principal`, que solo acepta
	// una sesión interna o la cookie de invitado firmada para esa reunión.
	'chat-calls:ice_servers',
	'chat-calls:leave_call',
	'chat-calls:sfu_token',
	// Aviso del servidor de medios; el handler exige su firma (JWT con IMPERIUM_SFU_API_SECRET).
	'chat-calls:sfu_webhook',
	'chat-meetings:join_meeting',
	'chat-meetings:guest_ticket',
	'chat-meetings:guest_read_chat',
	'chat-meetings:guest_chat_message',
	'chat-meetings:read_questions',
	'chat-meetings:create_question',
	'chat-meetings:vote_question',
	// Sin principal: lo mínimo de la pantalla previa, con tope por IP.
	'chat-meetings:public_summary',
	// Crea al principal invitado (su cookie firmada); exige invitados encendidos, tope por IP.
	'chat-meetings:guest_join',
]);

/** Extras del original que solo exigen sesión (el handler acota al usuario). */
const SESSION_SCOPED_EXTRAS = new Set([
	'notifications:read_my_summary',
	'notifications:read_my_notifications',
	'notifications:read_my_mentions',
	'notifications:mark_mentions_read',
	'notifications:create_toast_digest',
	'notifications:mark_all_as_read',
	'notifications:update_read_status',
	'notifications:apply_action',
	'notifications:clear_my_notifications',
	'notifications:delete_notification',
	'messages:read_my_messages',
	'messages:read_my_conversations',
	'messages:read_conversation',
	'messages:search_chat_messages',
	'messages:create_chat_message',
	'messages:create_internal_message',
	'messages:create_interinstance_message',
	'messages:issue_socket_ticket',
	'messages:create_chat_upload',
	'messages:delete_chat_upload',
	'messages:read_chat_config',
	'messages:read_message_page',
	'messages:read_message_sync',
	'messages:edit_chat_message',
	'messages:delete_chat_message',
	'messages:read_message_info',
	'messages:toggle_chat_reaction',
	'messages:read_message_reactions',
	'messages:vote_chat_poll',
	'messages:close_chat_poll',
	'messages:read_chat_poll',
	'messages:forward_chat_messages',
	'messages:read_conversation_media',
	'messages:issue_media_tokens',
	'messages:open_view_once',
	'messages:save_chat_message',
	'messages:read_saved_messages',
	'messages:update_saved_message',
	'messages:delete_saved_message',
	'chat-conversations:list_my_conversations',
	'chat-conversations:read_conversation_summary',
	'chat-conversations:read_conversation_detail',
	'chat-conversations:mark_conversation_read',
	'chat-conversations:mark_conversation_unread',
	'chat-conversations:open_direct_conversation',
	'chat-conversations:create_group_conversation',
	'chat-conversations:update_conversation_info',
	'chat-conversations:read_conversation_members',
	'chat-conversations:add_conversation_members',
	'chat-conversations:update_conversation_member',
	'chat-conversations:remove_conversation_member',
	'chat-conversations:leave_conversation',
	'chat-conversations:transfer_conversation_ownership',
	'chat-conversations:update_conversation_prefs',
	'chat-conversations:create_conversation_invite',
	'chat-conversations:revoke_conversation_invite',
	'chat-conversations:read_conversation_invite',
	'chat-conversations:join_conversation_by_invite',
	'chat-conversations:decide_join_request',
	'chat-conversations:pin_conversation_message',
	'chat-conversations:unpin_conversation_message',
	'chat-conversations:read_scheduled_messages',
	'chat-conversations:create_scheduled_message',
	'chat-conversations:update_scheduled_message',
	'chat-conversations:cancel_scheduled_message',
	'chat-stories:read_story_feed',
	'chat-stories:read_author_stories',
	'chat-stories:create_story',
	'chat-stories:delete_story',
	'chat-stories:view_story',
	'chat-stories:read_story_viewers',
	'chat-stories:reply_to_story',
	'chat-calls:read_settings',
	'chat-calls:read_active_calls',
	'chat-calls:read_my_calls',
	'chat-calls:create_call',
	'chat-calls:accept_call',
	'chat-calls:decline_call',
	'chat-calls:cancel_call',
	'chat-calls:join_call',
	'chat-calls:end_call',
	'chat-meetings:read_my_meetings',
	'chat-meetings:create_meeting',
	'chat-meetings:read_meeting',
	'chat-meetings:update_meeting',
	'chat-meetings:cancel_meeting',
	'chat-meetings:meeting_ics',
	'chat-meetings:moderate_question',
	'chat-meetings:transcript_vtt',
	'chat-meetings:start_recording',
	'chat-meetings:recording_chunk',
	'chat-meetings:finish_recording',
	'chat-meetings:read_attendance',
	'chat-meetings:attendance_csv',
	'interactive-manual:board',
	'view-config-preset:available',
	'view-config-preset:baseline',
	'interface-restriction:runtime_read',
	'document-change-history:read_history',
	'document-change-history:read_history_by_id',
	'document-change-history:create_comment',
	'documentation-page:read_all',
	'documentation-page:get_structure',
	'documentation-page:search',
	'documentation-page:check_sync_status',
	'documentation-page:sync_documents',
	'documentation-page:read_by_slug',
	'documentation-page:get_adjacent',
	'documentation-page:read_by_id',
	'attachment-management:view',
	'user-pin:verify',
	'tickets:read_my_tickets',
	'tickets:read_admin_tickets',
	'tickets:read_admin_ticket',
	'tickets:read_ticket_field_values',
	'tickets:create_internal_ticket',
	'tickets:create_error_ticket',
	'tickets:create_log_ticket',
	'tickets:create_interinstance_ticket',
	'tickets:read_received_interinstance_tickets',
	'tickets:update_ticket',
	'debug-log:read_logs',
	'debug-log:get_statistics',
	'debug-log:read_related_request_log',
	'debug-log:read_filter_values',
	'debug-log:read_log_by_id',
	'user-settings:get',
	'user-settings:upsert',
	'user-settings:set_global_default_theme',
	'user-settings:save_table_config',
	'user-settings:list_custom_themes',
	'user-settings:create_custom_theme',
	'user-settings:update_custom_theme',
	'user-settings:delete_custom_theme',
	'home-pin:list_mine',
	'home-pin:create_mine',
	'home-pin:update_mine',
	'home-pin:delete_mine',
	'reports:get_first_record',
	'reports:get_model_fields',
	'reports:get_model_fields_detailed',
	'reports:get_report_models',
	'reports:get_model_records',
	'reports:get_model_record_by_id',
	'reports:validate_template',
	'reports:get_image_base64',
	'reports:generate_pdf',
	'reports:generate_full_report_pdf',
	'reports:get_pdf_direct_target',
	'reports:print_pdf_direct',
	'reports:process_preview',
	'lista-de-precios:sync_offline',
	'sku:sync_offline',
	'medical-file:read_pending',
	'medical-file:read_for_doctor',
	'medical-file:claim_next',
	'delivery-package:read_offline_catalog',
	'delivery-package:read_load_manifest',
	'delivery-package:read_by_pedido',
	'delivery-package:read_chofer_queue',
	'delivery-package:close_empaque',
	'delivery-package:correct_surtido',
	'delivery-package:apply_logistics_event',
	'delivery-package:cancel_package',
	'pedidos:sync_offline',
	'pedidos:read_offline_stock',
	'pedidos:reclamar_surtir',
	'pedidos:asignar_empleado',
	'physical-device:report',
	'pos-session:get_next_consecutive',
	'pos-session:get_last_closure_reference',
	'pos-session:save_runtime_state',
	'pos-session:generate_partial_report',
	'pos-session:generate_close_report',
	'pos-session:conclude_close_report',
	'pos-session:cancel_open_session',
	'pos-session:bulk_close_sessions',
	'pos-session:list_adeudo_services',
	'pos-session:search_adeudo',
	'pos-session:settle_adeudo',
	'ticketing-system-turn:take_next_turn',
	'ticketing-system-turn:take_turn',
	'ticketing-system-turn:notify_turn',
	'ticketing-system-turn:end_attending_turn',
	'ticketing-system-turn:attending_turn_for_box',
	'ticketing-system-turn:boxes_attending_turns',
	'ticketing-system-turn:box_turns_summary',
	'ticketing-system-turn:read_print_settings',
	'ticketing-system-turn:print_turn_ticket',
	'citizen-report:reverse_geocode',
	'purchase-order:replenish_from_order',
	'purchase-order:parse_document',
	'cfdi-catalog:lookup',
	'cfdi-catalog:search',
	'cfdi-document:from_invoice_request',
	'cfdi-document:from_payroll_receipt',
	'cfdi-document:from_purchase_order',
	'cfdi-document:validate_document',
	'cfdi-document:stamp_document',
	'cfdi-document:export_xml',
	'cfdi-document:export_json',
	'invoice-request:generate_from_order',
	'invoice-request:authorize',
	'invoice-request:send_to_commercial',
	'invoice-request:mark_invoiced',
	'invoice-request:link_cfdi_document',
	'invoice-request:request_cfdi_draft',
	'invoice-request:cancel_request',
	'delivery-route:read_route_map',
	'delivery-route:read_chofer_routes',
	'delivery-route:optimize_route',
	'delivery-route:read_driver_location',
	'delivery-return:recibir',
	'lista-asistencia:mark_attendance',
	'cobranza:lookup',
	'cobranza:checkout',
	'inventory-reception:read_in_transit',
	'inventory-reception:read_pending_for_product',
	'inventory-stock-quant:read_picking_route',
	'inventory-stock-quant:validar_consistencia',
	'payroll-period:generate_drafts',
	'payroll-receipt:prepare_stamp',
	'payroll-receipt:export_payload',
	'configuration:ai_generate_text',
	'postgres-table-tracker:get_all_models',
	'postgres-table-tracker:get_search_engine_status',
	'postgres-table-tracker:read_field_values_globally',
	'auto-increment-control:preview',
	'auto-increment-control:get_available_models',
	'auto-increment-control:increment',
	'auto-increment-control:consolidate_duplicates',
	'auto-increment-control:normalize_counters',
	'custom-pattern-increment-sequence-parts:get_by_counter_config',
	'status-option-control:save_module_configuration',
	'status-option-control:normalize_state_values',
	'status-option-control:resolve_spurious_options',
	'status-option-control:seed_defaults',
	'general-option-list-control:read_options',
	'general-option-list-control:seed_defaults',
	'general-option-list-control:save_module_configuration',
	'general-option-list-control:add_option',
]);

/** Catálogos de referencia que todo el personal usa (el selector de íconos). */
const SESSION_READABLE_RESOURCES = new Set(['font-awesome-icon-catalog']);

function is_session_scoped_extra(resource?: string, action?: string) {
	return Boolean(
		resource &&
		action &&
		SESSION_SCOPED_EXTRAS.has(`${resource}:${action}`),
	);
}

const READ_EXTRA_ACTIONS = new Set([
	'widget_data',
	'ai_query',
	'generate_pdf',
	'generate_full_report_pdf',
	'validate_template',
	'process_preview',
	'print_pdf_direct',
	'print_turn_ticket',
	'read_print_settings',
	'parse_document',
	'generate_close_report',
]);

export class HttpAuthRequiredError extends Error {
	status = 401;
	code = 'not_authenticated';
	constructor(message = 'No estás autenticado') {
		super(message);
		this.name = 'HttpAuthRequiredError';
	}
}

export class HttpAccessDeniedError extends Error {
	status = 403;
	code = 'access_denied';
	constructor(message: string) {
		super(message);
		this.name = 'HttpAccessDeniedError';
	}
}

export function is_public_extra_action(
	resource?: string,
	action?: string
): boolean {
	return Boolean(
		resource && action && PUBLIC_EXTRA_ACTIONS.has(`${resource}:${action}`)
	);
}

function crud_flag(method: string, rest = ''): RecordRuleOperationFlag {
	const m = method.toUpperCase();
	if (m === 'POST' && rest.replace(/^\/+|\/+$/g, '') === 'mass-query') return 'allow_read';
	if (m === 'POST') return 'allow_create';
	if (m === 'PUT' || m === 'PATCH') return 'allow_update';
	if (m === 'DELETE') return 'allow_delete';
	return 'allow_read';
}

function extra_flag(method: string, action: string): RecordRuleOperationFlag {
	const m = method.toUpperCase();
	if (m === 'GET' || m === 'HEAD' || READ_EXTRA_ACTIONS.has(action))
		return 'allow_read';
	if (m === 'DELETE') return 'allow_delete';
	if (
		action.startsWith('create_') ||
		action.startsWith('from_') ||
		action.startsWith('generate_from') ||
		action.startsWith('seed_')
	) {
		return 'allow_create';
	}
	if (m === 'POST' || m === 'PUT' || m === 'PATCH') return 'allow_update';
	return 'allow_read';
}

function flag_http_method(flag: RecordRuleOperationFlag): string {
	if (flag === 'allow_create') return 'POST';
	if (flag === 'allow_update') return 'PUT';
	if (flag === 'allow_delete') return 'DELETE';
	return 'GET';
}

/**
 * Permisos del modelo de un recurso. El `model_id` de un permiso puede no ser
 * el PascalCase del recurso (`postgres-table-tracker` ↔ `PostGressTableTracker`,
 * con doble s): además de las claves derivadas se acepta cualquier modelo que el
 * catálogo (`resource_for_model`) resuelva a este recurso. Sin eso el
 * Administrador recibía 403 en «Indexar búsqueda» aunque tuviera el permiso (#264).
 */
export function permissions_for_resource(
	access: Pick<Awaited<ReturnType<typeof build_access>>, 'permissions_by_model'>,
	resource: string,
	store?: Pick<ImperiumStore, 'resource_for_model'>,
): { perms?: Record<string, boolean>; model: string } {
	const keys = record_rule_lookup_keys(resource);
	for (const key of keys) {
		const hit = access.permissions_by_model?.[key];
		if (hit) return { perms: hit, model: key };
	}
	const collapsed = resource.replace(/-/g, '').toLowerCase();
	const entries = Object.entries(access.permissions_by_model ?? {});
	for (const [model, perms] of entries) {
		if (model.replace(/[^A-Za-z0-9]/g, '').toLowerCase() === collapsed) {
			return { perms, model };
		}
	}
	if (typeof store?.resource_for_model === 'function') {
		for (const [model, perms] of entries) {
			if (store.resource_for_model(model) === resource) return { perms, model };
		}
	}
	return { model: keys[1] ?? resource };
}

/**
 * Permiso de Leer sobre el modelo del documento (no sobre document-change-history).
 * Replica validate_read_access del original.
 */
export async function assert_target_model_read(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	model_or_resource: string,
): Promise<string> {
	if (!actor) throw new HttpAuthRequiredError();
	return target_model_read(store, await build_access(store, actor), model_or_resource);
}

/**
 * Modelos que el usuario puede leer (creador de reportes): una sola lectura de
 * permisos y el mismo filtro que `assert_target_model_read` modelo por modelo.
 */
export async function readable_models<T extends { model_name: string }>(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	models: T[],
): Promise<T[]> {
	if (!actor) throw new HttpAuthRequiredError();
	const access = await build_access(store, actor);
	return models.filter((model) => {
		try {
			target_model_read(store, access, model.model_name);
			return true;
		} catch {
			return false;
		}
	});
}

function target_model_read(
	store: ImperiumStore,
	access: Awaited<ReturnType<typeof build_access>>,
	model_or_resource: string,
): string {
	const canonical = store.has(model_or_resource)
		? store.loc(model_or_resource).resource
		: model_or_resource;
	if (is_chat_private_resource(store.resource_for_model(canonical) ?? canonical)) {
		throw new HttpAccessDeniedError(
			'Los chats y los avisos de cada persona son privados: no se consultan desde aquí.',
		);
	}
	if (access.has_full_access) return canonical;
	const { perms, model } = permissions_for_resource(access, canonical, store);
	if (perms?.allow_read) return model;
	throw new HttpAccessDeniedError(
		build_model_denied_message('GET', model, access.user_group_names ?? []),
	);
}

/**
 * Leer un registro concreto de otro modelo: el permiso de Leer del modelo y las reglas de
 * registro de lectura, como el GET del CRUD. Devuelve el recurso, o null si el modelo no tiene tabla.
 */
export async function assert_target_record_read(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	model_or_resource: string,
	id: string,
): Promise<string | null> {
	if (!actor) throw new HttpAuthRequiredError();
	const access = await build_access(store, actor);
	target_model_read(store, access, model_or_resource);
	const resource = store.has(model_or_resource)
		? store.loc(model_or_resource).resource
		: store.resource_for_model(model_or_resource);
	if (!resource) return null;
	const keys = record_rule_lookup_keys(resource, model_or_resource);
	await assert_record_in_scope(store, resource, id, record_rule_scope_from_access(access, actor, keys, 'allow_read'), 'GET');
	return resource;
}

const REPORTS_PDF_SETTING_ID = /^[a-f0-9]{24}$/i;

function reports_pdf_setting_public_read(
	resource: string,
	method: string,
	rest = '',
) {
	if (resource !== 'reports-pdf-setting' || method !== 'GET') return false;
	const id = rest.replace(/^\/+|\/+$/g, '').split('/')[0] ?? '';
	return REPORTS_PDF_SETTING_ID.test(id);
}

export async function assert_http_access(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	resource: string,
	method: string,
	opts: {
		action?: string;
		extra?: boolean;
		rest?: string;
		search?: string;
		access?: Awaited<ReturnType<typeof build_access>>;
	} = {},
): Promise<void> {
	if (opts.extra && is_public_extra_action(resource, opts.action)) return;
	if (reports_pdf_setting_public_read(resource, method, opts.rest)) return;
	if (!actor) {
		if (resource === 'reports-pdf-setting' && method === 'GET') {
			throw new HttpAccessDeniedError(
				build_model_denied_message('GET', 'ReportsPdfSetting', []),
			);
		}
		throw new HttpAuthRequiredError();
	}
	if (!can_enter_internal(actor)) {
		throw new HttpAccessDeniedError('Solo usuarios internos');
	}
	const repair =
		Boolean(opts.extra) &&
		opts.action === 'validar_consistencia' &&
		new URLSearchParams(opts.search ?? '').get('reparar') === '1';
	if (opts.extra && is_session_scoped_extra(resource, opts.action) && !repair) return;
	if (!opts.extra && method === 'GET' && SESSION_READABLE_RESOURCES.has(resource)) return;
	const access = opts.access ?? (await build_access(store, actor));
	if (access.has_full_access) return;
	const canonical = store.has(resource)
		? store.loc(resource).resource
		: resource;
	const flag = repair
		? 'allow_update'
		: opts.extra && opts.action
			? extra_flag(method, opts.action)
			: crud_flag(method, opts.rest);
	const { perms, model } = permissions_for_resource(access, canonical, store);
	if (perms?.[flag]) return;
	if (
		!opts.extra &&
		method === 'GET' &&
		canonical === 'interactive-manual' &&
		(await guide_open_for_module(store, actor, access, opts.rest ?? ''))
	) {
		return;
	}
	throw new HttpAccessDeniedError(
		build_model_denied_message(
			flag_http_method(flag),
			model,
			access.user_group_names ?? [],
		),
	);
}

const NOT_A_GUIDE_ID = new Set(['statistics', 'export.csv']);

async function guide_open_for_module(
	store: ImperiumStore,
	actor: ImperiumDoc,
	access: Awaited<ReturnType<typeof build_access>>,
	rest: string,
): Promise<boolean> {
	const segs = rest.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
	if (segs.length !== 1) return false;
	const id = segs[0] ?? '';
	if (!id || NOT_A_GUIDE_ID.has(id)) return false;
	const doc = await store.find_id('interactive-manual', id);
	if (!doc || doc.is_active === false) return false;
	return interactive_manual_readable(doc, {
		user_id: String(actor._id ?? ''),
		has_full_access: access.has_full_access,
		models: access.models,
		user_group_ids: access.user_group_ids,
	});
}

export async function build_menus(
	store: ImperiumStore,
	sql: Bun.SQL,
	access: Awaited<ReturnType<typeof build_access>>,
) {
	if (!store.has('menu-management')) return [];
	const rows: ImperiumDoc[] = [];
	for await (const page of store.scan('menu-management', { include_inactive: false })) {
		rows.push(...page);
	}
	const disabled_subjects = await disabled_subject_slugs(store, sql);
	const menu_view = {
		subjects: overlay_snapshot_menus(
			store.subjects,
			await load_installed_menu_snapshots(sql),
		),
	};
	if (access_has_full_admin_scope(access))
		return reshape_subject_menus(menu_view, rows, disabled_subjects, true).sort(
			by_order,
		);
	const filtered = filter_menus_for_access(rows, access);
	return keep_reshaped_menus_for_access(
		filtered,
		reshape_subject_menus(
			menu_view,
			filtered,
			disabled_subjects,
			access.has_full_access === true,
		),
	).sort(by_order);
}

function by_order(a: ImperiumDoc, b: ImperiumDoc) {
	return Number(a.order ?? 100) - Number(b.order ?? 100);
}



const SUBJECT_ICONS: Record<string, string> = {
	almacen: 'warehouse',
	ventas: 'graph-up',
	configuracion: 'gear',
	rh: 'people',
	reportes: 'bar-chart-steps',
	logistica: 'truck',
	pos: 'shop',
	'control-municipal': 'bank',
	'control-emergencias': 'hospital',
	'control-escolar': 'mortarboard',
	'control-hospitalario': 'hospital',
	turnos: 'person-vcard',
	planeacion: 'card-checklist',
	pagos: 'credit-card',
	'facturacion-electronica': 'receipt',
	'tableros-dinamicos': 'pie-chart',
	vehiculos: 'truck',
	'dispositivos-fisicos': 'pc-display-horizontal',
	'configuraciones-de-vista': 'layout-three-columns',
	tienda: 'shop',
};

const GENERIC_MENU_ICONS = new Set(
	['', 'fa-circle', 'fa-cube', 'fa-folder', 'package', 'home'].map(to_coronium_icon),
);

function is_generic_menu_icon(icon: unknown): boolean {
	return GENERIC_MENU_ICONS.has(to_coronium_icon(icon));
}

function apply_declared_subject_menus(
	sub: SubjectInfo,
	root: ImperiumDoc,
	menus: ImperiumDoc[],
	by_ref: Map<string, ImperiumDoc>,
) {
	const declared = sub.menus ?? [];
	if (!declared.length) return;
	let order = 10;
	for (const spec of declared) {
		const ref = String(spec.menu_ref ?? '').trim();
		if (!ref) continue;
		const parent =
			(spec.parent_ref ? by_ref.get(spec.parent_ref) : null) ?? root;
		let row = by_ref.get(ref);
		if (!row) {
			row = {
				_id: ref,
				id: ref,
				name: spec.name,
				path: spec.path ?? '',
				parent_id: parent._id,
				_ref: ref,
				icon: spec.icon,
				order,
				is_active: true,
				model: '',
			};
			menus.push(row);
			by_ref.set(ref, row);
		} else if (String(row._id) !== String(root._id)) {
			row.name = spec.name || row.name;
			if (spec.path != null) row.path = spec.path;
			row.parent_id = parent._id;
			if (spec.icon) row.icon = spec.icon;
		}
		order += 10;
	}
}

/**
 * True si el menú cuelga (directa o indirectamente) de la raíz de la app.
 * Evita aplanar carpetas intermedias (Agua, Infracciones, …) al reparentar.
 */
export function menu_is_under_root(
	menu: ImperiumDoc,
	root_id: string,
	by_id: Map<string, ImperiumDoc>,
): boolean {
	let cursor: ImperiumDoc | undefined = menu;
	const seen = new Set<string>();
	while (cursor) {
		const id = String(cursor._id ?? '');
		if (!id || seen.has(id)) return false;
		if (id === root_id) return true;
		seen.add(id);
		const pid = cursor.parent_id ? String(cursor.parent_id) : '';
		if (!pid) return false;
		if (pid === root_id) return true;
		cursor = by_id.get(pid);
	}
	return false;
}

export function reshape_subject_menus(
	store: Pick<ImperiumStore, 'subjects'>,
	rows: ImperiumDoc[],
	disabled_subjects: Set<string> = new Set(),
	has_full_access = false,
): ImperiumDoc[] {
	const menus = rows.map((r) => ({ ...r }));
	const by_ref = new Map(menus.map((m) => [String(m._ref ?? ''), m]));
	const root_ids = new Set<string>();
	const norm = (p: unknown) => String(p ?? '').replace(/\/+$/, '');
	const twin_owner = (sub: SubjectInfo, mod: SubjectInfo['modules'][number]) => {
		const prefer = PREFER_OWNER[mod.resource];
		if (!prefer || prefer === sub.slug) return '';
		const owner = store.subjects.find((s) => s.slug === prefer);
		const twin = owner?.modules.some(
			(m) => norm(m.path) === norm(mod.path) && m.name === mod.name,
		);
		return twin ? prefer : '';
	};
	const ref_owner = new Map<string, string>();
	for (const sub of store.subjects) {
		if (sub.menu_ref) ref_owner.set(sub.menu_ref, sub.slug);
		for (const mod of sub.modules) {
			if (mod.menu_ref)
				ref_owner.set(mod.menu_ref, twin_owner(sub, mod) || sub.slug);
		}
		for (const menu of sub.menus ?? []) {
			if (menu.menu_ref) ref_owner.set(menu.menu_ref, sub.slug);
		}
	}

	store.subjects.forEach((sub, i) => {
		if (disabled_subjects.has(sub.slug)) return;
		let root = by_ref.get(sub.menu_ref);
		if (!root) {
			root = menus.find(
				(m) => !m.parent_id && String(m.name) === sub.name,
			);
		}
		if (!root) {
			const id = `subject-root-${sub.slug}`;
			root = {
				_id: id,
				id,
				name: sub.name,
				path: sub.path || '',
				parent_id: null,
				_ref: sub.menu_ref,
				icon: SUBJECT_ICONS[sub.slug] ?? 'box',
				order: (i + 1) * 10,
				is_active: true,
				model: '',
			};
			menus.push(root);
			by_ref.set(sub.menu_ref, root);
		} else {
			root.parent_id = null;
			root.name = sub.name;
			if (!root.icon) root.icon = SUBJECT_ICONS[sub.slug] ?? 'box';
			const order = Number(root.order);
			if (!Number.isFinite(order) || order === 0)
				root.order = (i + 1) * 10;
		}
		root.subject_slug = sub.slug;
		root.icon = `subject:${sub.slug}`;
		root_ids.add(String(root._id));
		const by_id = new Map(menus.map((m) => [String(m._id), m]));

		for (const mod of sub.modules) {
			if (should_hide_tracker_menu(mod, has_full_access)) continue;
			if (twin_owner(sub, mod)) continue;
			let found = false;
			for (const m of menus) {
				if (String(m._id) === String(root._id)) continue;
				const by_ref_hit =
					!!mod.menu_ref && String(m._ref ?? '') === mod.menu_ref;
				const owner = ref_owner.get(String(m._ref ?? ''));
				const hit =
					by_ref_hit ||
					(!!mod.path &&
						norm(m.path) === norm(mod.path) &&
						(!owner || owner === sub.slug));
				if (!hit) continue;
				if (!menu_is_under_root(m, String(root._id), by_id)) {
					m.parent_id = root._id;
				}
				if (mod.icon && is_generic_menu_icon(m.icon)) m.icon = mod.icon;
				if (by_ref_hit && mod.name) m.name = mod.name;
				found = true;
			}
			if (!found && mod.path && norm(mod.path) !== norm(root.path)) {
				const id = `subject-mod-${sub.slug}-${mod.resource}`;
				const created = {
					_id: id,
					id,
					name: mod.name,
					path: mod.path,
					parent_id: root._id,
					_ref: mod.menu_ref || id,
					icon: mod.icon || 'circle',
					order: 10,
					is_active: true,
					model: '',
				};
				menus.push(created);
				by_ref.set(String(created._ref), created);
				by_id.set(id, created);
			}
		}
		apply_declared_subject_menus(sub, root, menus, by_ref);
	});

	const sibling = new Set<string>();
	const disabled_paths = new Set<string>();
	const disabled_ids = new Set<string>();
	for (const sub of store.subjects) {
		if (!disabled_subjects.has(sub.slug)) continue;
		if (sub.path) disabled_paths.add(norm(sub.path));
		for (const mod of sub.modules) {
			if (mod.path) disabled_paths.add(norm(mod.path));
		}
		const root =
			by_ref.get(sub.menu_ref) ??
			menus.find((m) => !m.parent_id && String(m.name) === sub.name);
		if (root) disabled_ids.add(String(root._id));
	}
	// Un path que también declara una app instalada no se oculta: logística
	// sin instalar comparte `/pedidos` con Ventas y Almacén.
	for (const sub of store.subjects) {
		if (disabled_subjects.has(sub.slug)) continue;
		if (sub.path) disabled_paths.delete(norm(sub.path));
		for (const mod of sub.modules) {
			if (mod.path) disabled_paths.delete(norm(mod.path));
		}
	}
	let grew = true;
	while (grew) {
		grew = false;
		for (const m of menus) {
			const id = String(m._id ?? '');
			if (!id || disabled_ids.has(id)) continue;
			const pid = m.parent_id ? String(m.parent_id) : '';
			if (pid && disabled_ids.has(pid)) {
				disabled_ids.add(id);
				grew = true;
			}
		}
	}
	const filtered = menus.filter((m) => {
		if (should_hide_tracker_menu(m, has_full_access)) return false;
		if (disabled_ids.has(String(m._id))) return false;
		if (menu_path_is_disabled(norm(m.path), disabled_paths)) return false;
		if (!m.parent_id) return root_ids.has(String(m._id));
		const path = norm(m.path);
		if (!path) return true;
		const key = `${m.parent_id}::${path}`;
		if (sibling.has(key)) return false;
		sibling.add(key);
		return true;
	});
	return ensure_super_admin_tracker_menu(filtered, has_full_access);
}

/** True si el path es el de una app desinstalada o un hijo suyo. */
export function menu_path_is_disabled(
	path: string,
	disabled_paths: Set<string>,
): boolean {
	const p = String(path ?? '').replace(/\/+$/, '');
	if (!p) return false;
	for (const d of disabled_paths) {
		if (p === d || (d && p.startsWith(`${d}/`))) return true;
	}
	return false;
}

const LOGIN_BACKGROUND_INTERNO_REF = 'configuration-login-background';
const LOGIN_BACKGROUND_PUBLICO_REF = 'configuration-login-background-publico';

/** El path no elige el adjunto: cada fondo lee un solo parámetro de sistema. */
export function login_background_target(
	rest: string,
): { ref: string } | null {
	if (rest.startsWith('/branding/background/publico')) {
		return { ref: LOGIN_BACKGROUND_PUBLICO_REF };
	}
	if (rest.startsWith('/branding/background/interno')) {
		return { ref: LOGIN_BACKGROUND_INTERNO_REF };
	}
	return null;
}

const BRANDING_REFS = [
	'configuration-branding-mode',
	'configuration-company-logo',
	LOGIN_BACKGROUND_INTERNO_REF,
	LOGIN_BACKGROUND_PUBLICO_REF,
	'configuration-branding-logo-width',
	'configuration-branding-logo-height',
	'configuration-branding-logo-text-position',
	'configuration-branding-logo-color',
	'configuration-default-theme',
] as const;

async function config_by_ref(store: ImperiumStore, ref: string) {
	if (!store.has('configuration')) return null;
	return store.find_where('configuration', { _ref: ref });
}

async function branding_json(store: ImperiumStore, sql: Bun.SQL): Promise<Response> {
	const docs = new Map<string, ImperiumDoc>();
	for (const ref of BRANDING_REFS) {
		const doc = await config_by_ref(store, ref);
		if (doc) docs.set(ref, doc);
	}
	const logo = docs.get('configuration-company-logo');
	const login_background = docs.get(LOGIN_BACKGROUND_INTERNO_REF);
	const login_background_publico = docs.get(LOGIN_BACKGROUND_PUBLICO_REF);
	const payload = {
		branding_mode:
			unwrap_config(docs.get('configuration-branding-mode')?.value) ??
			'imperium',
		company_logo: unwrap_config(logo?.value) ?? null,
		company_logo_type: unwrap_config(logo?.type) ?? 'image',
		login_background: unwrap_config(login_background?.value) ?? null,
		login_background_type:
			unwrap_config(login_background?.type) ?? 'image',
		login_background_publico:
			unwrap_config(login_background_publico?.value) ?? null,
		login_background_publico_type:
			unwrap_config(login_background_publico?.type) ?? 'image',
		logo_width:
			unwrap_config(
				docs.get('configuration-branding-logo-width')?.value,
			) ?? null,
		logo_height:
			unwrap_config(
				docs.get('configuration-branding-logo-height')?.value,
			) ?? null,
		logo_text_position:
			unwrap_config(
				docs.get('configuration-branding-logo-text-position')?.value,
			) ?? null,
		logo_color:
			String(
				unwrap_config(docs.get('configuration-branding-logo-color')?.value) ??
					'original',
			).trim() || 'original',
		default_theme:
			String(
				unwrap_config(docs.get('configuration-default-theme')?.value) ??
					'default',
			).trim() || 'default',
		login_badge: await read_login_badge_enabled(store, sql),
	};
	return Response.json({
		data: [payload],
		total_elementos: 1,
		message: 'Branding cargado correctamente',
	});
}

const BADGE_IDLE_DEFAULT_MIN = 15;
const BADGE_IDLE_MIN_MIN = 5;
const BADGE_IDLE_MAX_MIN = 120;

export function resolve_badge_idle_ms(
	user: { badge_idle_minutes?: unknown },
	global_ms: number,
): { idle_ms: number; locked: boolean } {
	const raw = user.badge_idle_minutes;
	if (raw === 0 || raw === '0') return { idle_ms: 0, locked: true };
	if (raw === null || raw === undefined || raw === '') {
		return { idle_ms: global_ms, locked: false };
	}
	const minutes = typeof raw === 'number' ? raw : Number(String(raw).trim());
	if (!Number.isInteger(minutes) || minutes < BADGE_IDLE_MIN_MIN || minutes > BADGE_IDLE_MAX_MIN) {
		return { idle_ms: global_ms, locked: false };
	}
	return { idle_ms: minutes * 60 * 1000, locked: true };
}

export async function read_badge_idle_ms(sql: Bun.SQL): Promise<number> {
	try {
		const rows = (await sql.unsafe(
			`SELECT minutes FROM public.imperium_system_flag WHERE key = 'badge_idle_minutes'`,
		)) as Array<{ minutes?: number | null }>;
		const minutes = Number(rows[0]?.minutes);
		if (
			!Number.isInteger(minutes) ||
			minutes < BADGE_IDLE_MIN_MIN ||
			minutes > BADGE_IDLE_MAX_MIN
		) {
			return BADGE_IDLE_DEFAULT_MIN * 60 * 1000;
		}
		return minutes * 60 * 1000;
	} catch {
		return BADGE_IDLE_DEFAULT_MIN * 60 * 1000;
	}
}

const LOGIN_BADGE_CONFIGURATION_REF = 'configuration-login-badge';

function configuration_flag_enabled(value: unknown): boolean | null {
	if (value === undefined || value === null || value === '') return null;
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return value !== 0;
	const raw = String(value).trim().toLowerCase().replace(/^"+|"+$/g, '');
	if (raw === '') return null;
	return !['0', 'false', 'off', 'no'].includes(raw);
}

export async function read_login_badge_enabled(
	store: ImperiumStore,
	sql: Bun.SQL,
): Promise<boolean> {
	const doc = await config_by_ref(store, LOGIN_BADGE_CONFIGURATION_REF);
	const from_row = configuration_flag_enabled(doc?.value);
	if (from_row !== null) return from_row;
	try {
		const rows = (await sql.unsafe(
			`SELECT enabled FROM public.imperium_system_flag WHERE key = 'login_badge'`,
		)) as Array<{ enabled?: boolean }>;
		if (!rows.length) return true;
		return rows[0]?.enabled !== false;
	} catch {
		return true;
	}
}

function unwrap_config(value: unknown): unknown {
	if (typeof value !== 'string') return value;
	const trimmed = value.trim();
	if (!trimmed) return '';
	try {
		return JSON.parse(trimmed);
	} catch {
		return value;
	}
}

async function branding_image(
	store: ImperiumStore,
	ref: string,
	empty_message: string,
	missing_message: string,
): Promise<Response> {
	const row = await config_by_ref(store, ref);
	const type = String(row?.type ?? 'image');
	const reference = row?.value;
	if (type !== 'image' || !reference) {
		return new Response(empty_message, { status: 404 });
	}
	if (!store.has('attachment-management')) {
		return new Response(missing_message, { status: 404 });
	}
	const attachment = await store.find_id(
		'attachment-management',
		String(reference),
	);
	if (!attachment) {
		return new Response(missing_message, { status: 404 });
	}
	const { serve_attachment_bytes } = await import('./media.ts');
	const served = await serve_attachment_bytes(attachment);
	if (!served) return new Response(missing_message, { status: 404 });
	return new Response(served.body, {
		headers: {
			'content-type': served.mime,
			'cache-control': 'public, max-age=300',
		},
	});
}

async function branding_logo(store: ImperiumStore): Promise<Response> {
	return branding_image(
		store,
		'configuration-company-logo',
		'Logo no configurado',
		'Logo no encontrado',
	);
}

void ok;
void SECRET;
