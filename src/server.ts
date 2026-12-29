/**
 * Imperium Core — host de apps (subjects), mismos principios que Kirel NOX:
 * Postgres compartido, el núcleo aplica DDL, gateway /api/m/<technicalId>,
 * data plane kit-mediado. Las apps no abren la base de dominio.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	can_enter_internal,
	pg_schema_name,
	type KirletSchemaBundle,
} from '@opus-perpetuus/imperium-core-kit';
import {
	ensure_feature_map_test_columns,
	FEATURE_MAP_TEST_COLUMN,
	FEATURE_MAP_TEST_COLUMN_DDL,
	feature_map_test_requested,
	in_feature_map_test,
	run_with_feature_map_test,
} from './imperium/feature-map-test.ts';
import { handle_service_plane, service_plane_match } from './service-plane.ts';
import { add_cors, create_imperium_layer } from './imperium/router.ts';
import { restore_gate } from './imperium/db-admin-restore-gate.ts';
import { CORE_VERSION, health_status, min_app_version, probe_database } from './imperium/health.ts';
import {
	current_user,
	ensure_session_table,
	user_for_session_id,
} from './imperium/auth.ts';
import { start_call_sweeper } from './imperium/calls-flow.ts';
import { register_call_socket_handlers } from './imperium/calls-realtime.ts';
import { ConectorShopify } from '@opus-perpetuus/imperium-core-kit';
import { registrar_conector_canal, start_canales_jobs } from './imperium/canales-jobs.ts';
import { registrar_mercadolibre_desde_entorno } from './imperium/mercadolibre-hub.ts';
import { start_tienda_propia_jobs } from './imperium/tienda-propia-jobs.ts';
import { start_chat_jobs } from './imperium/chat-jobs.ts';
import { start_chat_realtime } from './imperium/chat-realtime.ts';
import { start_subject_auto_update } from './imperium/subject-auto-update.ts';
import { start_image_autoscan } from './imperium/subject-image-autoscan.ts';
import { subject_files } from './imperium/subject-files.ts';
import { start_support_sync } from './imperium/support-bridge.ts';
import { start_orquestador_sync } from './imperium/orquestador-outbox.ts';
import { seed_new_install } from './imperium/module-data.ts';
import { fetch_subject_schemas } from './imperium/install-schemas.ts';
import {
	bootstrap_password_of,
	seed_superadmin_with_password,
	superadmin_exists,
} from './imperium/superadmin-seed.ts';
import { password_policy_message } from './imperium/password-policy.ts';
import {
	bind_socket_identity_resolver,
	handle_socket_io,
	socket_websocket_handler,
	SOCKET_IO_IDLE_TIMEOUT_SECONDS,
	upgrade_socket_io,
} from './imperium/socket-stub.ts';
import {
	is_noisy_path,
	print_console_log,
} from './imperium/debug-request-log.ts';
import { apply_subject_schema_bundle } from './imperium/subject-schema.ts';
import { ColumnListCache } from './imperium/column-list-cache.ts';
import {
	is_column_name,
	qident,
	search_sql,
	where_sql,
} from './imperium/data-plane-where.ts';
import {
	subjects_access_denied,
	technical_id_is_installed,
} from './imperium/subjects-admin.ts';
import { portal_html_sanitize } from './imperium/portal-sanitize.ts';
import { share_binding_of } from './imperium/share-binding.ts';
import {
	gate_share_request,
	handle_public_share,
	record_share_scope,
	scope_entry_of,
	share_deps,
	type ShareGate,
} from './imperium/shares.ts';
import { remember_socket_ip } from './imperium/auth-rate-limit.ts';
import { get_published } from './imperium/portal.ts';
import {
	merge_subject_page,
	subject_override_slug,
} from './imperium/subject-page-override.ts';
import { is_stale_schema_cache } from './imperium/postgres-stale-plan.ts';
import {
	resolve_email_settings,
	send_subject_notification_email,
} from './imperium/email.ts';
import {
	resolve_subject_identity,
	service_subject_identity,
	subject_grant_refs,
	subject_proxy_headers,
	subject_proxy_response,
	type SubjectIdentityRealm,
	type SubjectModuleRef,
} from './imperium/subject-identity.ts';
import {
	load_installed_menu_snapshots,
	overlay_snapshot_menus,
} from './imperium/snapshot-menu-overlay.ts';
import {
	resolve_subject_caller,
	SUBJECT_CALL_PROXY_TIMEOUT_MS,
} from './imperium/subject-caller.ts';
import { dress_subject_sheet } from './imperium/subject-sheet-schema.ts';
import {
	authorize_subject_plane,
	dev_attach_enabled,
	gateway_secret_warnings,
	is_master_request,
	is_subject_request,
	master_secret,
	subject_secret_mode,
} from './imperium/subject-secret.ts';
import {
	AppProxyRequestError,
	bytes_for_proxy,
	guard_app_proxy_body,
} from './imperium/app-proxy-body.ts';
import { caught_http_error } from './imperium/envelope.ts';
import {
	align_socket_timeout_to_deadline,
	http_deadline_ms,
	open_core_sql,
	request_with_received_body,
	with_deadline,
} from './imperium/sql-client.ts';

const PORT = Number(process.env.PORT ?? 3100);
const DATABASE_URL =
	process.env.DATABASE_URL ??
	'postgres://imperium:imperium@127.0.0.1:5434/imperium_core';
const CATALOG_PATH =
	process.env.CATALOG_PATH ?? join(import.meta.dir, '../../catalog.json');

type Catalog = {
	subjects: Array<{
		slug: string;
		name: string;
		technical_id: string;
		catalog_id: string;
		image: string;
		resource: string;
		table: string;
		collection: string;
		path: string;
		kind: string;
		menu_ref?: string;
		modules?: Array<
			SubjectModuleRef & { path?: string; name?: string; icon?: string }
		>;
		menus?: Array<{
			menu_ref: string;
			name?: string;
			path?: string;
			icon?: string;
			parent_ref?: string;
			resources?: string[];
		}>;
	}>;
};

const catalog_text = readFileSync(CATALOG_PATH, 'utf8');
const catalog: Catalog = JSON.parse(catalog_text);
/** Los tid que aceptan el plano de datos y el de servicios. */
const CATALOG_TIDS = new Set(catalog.subjects.map((s) => s.technical_id));
/**
 * Huella del catálogo con el que arrancó el proceso. El fichero es un bind
 * mount: un update puede reescribirlo sin recrear el contenedor, y entonces el
 * núcleo sigue sirviendo los pines viejos. Comparar este hash con el
 * `sha256sum` del fichero en disco delata ese desfase.
 */
const CATALOG_HASH = new Bun.CryptoHasher('sha256')
	.update(catalog_text)
	.digest('hex');

// Bun termina el proceso ante un rechazo o una excepción sin atender: un
// trabajo en segundo plano que falle no puede tumbar el núcleo entero.
const failure_text = (value: unknown) =>
	value instanceof Error ? (value.stack ?? value.message) : String(value);

function password_rule_message(err: unknown): string | undefined {
	return password_policy_message(err);
}

async function read_bootstrap_password(req: Request): Promise<string | undefined> {
	const env = process.env.IMPERIUM_BOOTSTRAP_PASSWORD;
	const type = req.headers.get('content-type') ?? '';
	const length = Number(req.headers.get('content-length') ?? '0');
	if (!type.includes('json') && !(length > 0)) {
		return bootstrap_password_of(undefined, env);
	}
	try {
		return bootstrap_password_of(await req.json(), env);
	} catch {
		return bootstrap_password_of(undefined, env);
	}
}
process.on('unhandledRejection', (reason) => {
	print_console_log('error', `Promesa rechazada sin atender: ${failure_text(reason)}`);
});

const sql = open_core_sql(DATABASE_URL);
const imperium = create_imperium_layer(sql);
bind_socket_identity_resolver(async (session_id) => {
	const user = await user_for_session_id(sql, session_id);
	return user && can_enter_internal(user) ? String(user._id) : null;
});
start_chat_realtime(imperium.store);
register_call_socket_handlers(imperium.store);
const shares = share_deps(imperium.store, sql);
/** Overrides de desarrollo (`POST /api/subjects/dev-attach`). Gana a env/DNS. */
const subject_url_overrides = new Map<string, string>();

const subject_url = (technical_id: string) => {
	const slug = technical_id.replace(/^subject-/, '');
	const host = process.env.SUBJECT_HOST_PREFIX ?? 'subject-';
	const domain = process.env.SUBJECT_NETWORK_DOMAIN ?? '';
	if (subject_url_overrides.has(slug))
		return subject_url_overrides.get(slug)!;
	if (process.env[`SUBJECT_URL_${slug}`])
		return process.env[`SUBJECT_URL_${slug}`];
	if (domain)
		return `http://${host}${slug}:${process.env.SUBJECT_PORT ?? 3000}`;
	const port = 4000 + (Math.abs(hash(slug)) % 5000);
	return process.env.SUBJECT_DEV_BASE
		? `${process.env.SUBJECT_DEV_BASE.replace(/\/$/, '')}`
		: `http://127.0.0.1:${port}`;
};

function hash(s: string): number {
	let h = 0;
	for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
	return h;
}

async function apply_bundle(bundle: KirletSchemaBundle): Promise<void> {
	await apply_subject_schema_bundle(sql, bundle);
	// Las tablas nuevas de la app también llevan `feature_map_test` (aunque su kit sea viejo).
	await ensure_feature_map_test_columns(sql).catch(() => 0);
	forget_columns(pg_schema_name(bundle.technicalId));
}

const feature_map_test_tables = new Set<string>();

/** La tabla de la app tiene `feature_map_test` antes de marcar una fila (una vez por proceso). */
async function ensure_feature_map_test_column(schema: string, table: string): Promise<void> {
	const key = `${schema}.${table}`;
	if (feature_map_test_tables.has(key)) return;
	try {
		await sql.unsafe(
			`ALTER TABLE ${qident(schema)}.${qident(table)} ADD COLUMN IF NOT EXISTS ${FEATURE_MAP_TEST_COLUMN_DDL}`,
		);
		forget_columns(schema);
	} catch {
		/* el INSERT dirá el error real */
	}
	feature_map_test_tables.add(key);
}

/**
 * Lista de columnas de una tabla, en caché.
 *
 * El plano de datos consultaba con `SELECT *`, y ahí está la raíz del fallo tras
 * un DDL: el tipo del resultado depende de las columnas, Postgres invalida el
 * plan preparado al añadir una y Bun guarda el statement por **texto** de la
 * consulta — así que reintentar el mismo `SELECT *` reusa el statement muerto y
 * falla igual, para siempre, hasta reiniciar el núcleo (medido: el reintento
 * corre y vuelve a fallar).
 *
 * Con la lista explícita, añadir una columna cambia el texto: se prepara un
 * statement nuevo y el viejo nunca se vuelve a usar.
 */
const column_cache = new ColumnListCache(30_000);

function forget_columns(schema: string): void {
	column_cache.forget_schema(schema);
}

async function select_list(schema: string, table: string): Promise<string> {
	const key = `${schema}.${table}`;
	let cols = column_cache.get(key);
	if (!cols) {
		const rows = await sql.unsafe(
			`SELECT column_name FROM information_schema.columns
              WHERE table_schema = $1 AND table_name = $2
              ORDER BY ordinal_position`,
			[schema, table],
		);
		cols = rows
			.map((row) => String((row as { column_name: unknown }).column_name))
			.filter(is_column_name);
		// Tabla que aún no existe: `*` deja que Postgres dé el error de siempre
		// («relation does not exist»), que es el que la app sabe leer.
		if (cols.length === 0) return '*';
		column_cache.set(key, cols);
	}
	return cols.map(qident).join(', ');
}

async function data_plane(
	technical_id: string,
	body: Record<string, unknown>,
): Promise<unknown> {
	const schema = pg_schema_name(technical_id);
	const op = body.op as string;
	if (op === 'batch' && Array.isArray(body.ops)) {
		const out = [];
		for (const inner of body.ops as Record<string, unknown>[]) {
			out.push(await data_plane(technical_id, inner));
		}
		return out;
	}
	const table = String(body.table ?? '');
	if (!/^[a-z_][a-z0-9_]*$/i.test(table)) throw new Error('invalid table');
	const qt = `${qident(schema)}.${qident(table)}`;

	if (op === 'findMany') {
		const opts = (body.opts ?? {}) as {
			where?: Record<string, unknown>;
			limit?: number;
			offset?: number;
			orderBy?: Record<string, string>;
			search?: { fields: string[]; q: string };
		};
		const w = where_sql(opts.where);
		const se = search_sql(opts.search, Boolean(w.sql), w.params.length + 1);
		const extra = se.sql;
		const params = [...w.params, ...se.params];
		const order = opts.orderBy
			? ' ORDER BY ' +
				Object.entries(opts.orderBy)
					.filter(([k]) => is_column_name(k))
					.map(
						([k, d]) =>
							`${qident(k)} ${d === 'desc' ? 'DESC' : 'ASC'}`,
					)
					.join(', ')
			: '';
		const limit = Number.isFinite(opts.limit)
			? ` LIMIT ${Number(opts.limit)}`
			: ' LIMIT 200';
		const offset = Number.isFinite(opts.offset)
			? ` OFFSET ${Number(opts.offset)}`
			: '';
		const rows = await sql.unsafe(
			`SELECT ${await select_list(schema, table)} FROM ${qt}${w.sql}${extra}${order}${limit}${offset}`,
			params,
		);
		return rows;
	}
	if (op === 'findOne') {
		const w = where_sql(body.where as Record<string, unknown>);
		const rows = await sql.unsafe(
			`SELECT ${await select_list(schema, table)} FROM ${qt}${w.sql} LIMIT 1`,
			w.params,
		);
		return rows[0] ?? null;
	}
	if (op === 'insert') {
		const row = { ...((body.row ?? {}) as Record<string, unknown>) };
		delete row[FEATURE_MAP_TEST_COLUMN];
		if (in_feature_map_test()) {
			await ensure_feature_map_test_column(schema, table);
			row[FEATURE_MAP_TEST_COLUMN] = true;
		}
		const keys = Object.keys(row).filter(is_column_name);
		const cols = keys.map(qident).join(', ');
		const vals = keys.map((_, i) => `$${i + 1}`).join(', ');
		const rows = await sql.unsafe(
			`INSERT INTO ${qt} (${cols}) VALUES (${vals}) RETURNING ${await select_list(schema, table)}`,
			keys.map((k) => row[k]),
		);
		return rows[0];
	}
	if (op === 'update') {
		const patch = (body.patch ?? {}) as Record<string, unknown>;
		const keys = Object.keys(patch).filter(is_column_name);
		const set = keys.map((k, i) => `${qident(k)} = $${i + 1}`).join(', ');
		const w = where_sql(
			body.where as Record<string, unknown>,
			keys.length + 1,
		);
		const rows = await sql.unsafe(
			`UPDATE ${qt} SET ${set}${w.sql} RETURNING ${await select_list(schema, table)}`,
			[...keys.map((k) => patch[k]), ...w.params],
		);
		return rows[0] ?? null;
	}
	if (op === 'delete') {
		const w = where_sql(body.where as Record<string, unknown>);
		const rows = await sql.unsafe(
			`DELETE FROM ${qt}${w.sql} RETURNING id`,
			w.params,
		);
		return rows.length;
	}
	if (op === 'count') {
		const w = where_sql(body.where as Record<string, unknown>);
		const se = search_sql(
			body.search as { fields?: string[]; q?: string } | undefined,
			Boolean(w.sql),
			w.params.length + 1,
		);
		const rows = await sql.unsafe(
			`SELECT count(*)::int AS n FROM ${qt}${w.sql}${se.sql}`,
			[...w.params, ...se.params],
		);
		return rows[0]?.n ?? 0;
	}
	if (op === 'distinct') {
		const field = String(body.field ?? '');
		if (!is_column_name(field)) throw new Error('invalid field');
		const q = String(body.q ?? '').trim();
		// El mismo `where` que la lista (baja lógica): sin él, field-values
		// enseñaba valores de filas archivadas que la lista ya no muestra.
		const w = where_sql(body.where as Record<string, unknown> | undefined);
		const params: unknown[] = [...w.params];
		let extra = w.sql;
		if (q) {
			params.push(`%${q}%`);
			extra += `${w.sql ? ' AND' : ' WHERE'} ${qident(field)}::text ILIKE $${params.length}`;
		}
		const rows = await sql.unsafe(
			`SELECT DISTINCT ${qident(field)} AS v FROM ${qt}${extra} LIMIT 200`,
			params,
		);
		return rows
			.map((row) => (row as { v: unknown }).v)
			.filter((value) => value != null && value !== '');
	}
	throw new Error(`unknown op ${op}`);
}

/**
 * Una sola reintentada cuando el DDL invalidó el plan preparado.
 *
 * `install-schemas` añade columnas y `SELECT *` cambia de tipo de resultado, así
 * que Postgres rechaza cada consulta posterior sobre esa tabla. La segunda
 * preparación ya ve las columnas nuevas. Reintentar aquí —y no vaciar la caché
 * al aplicar el DDL— es lo que cubre el caso real: el DDL puede venir de otra
 * réplica o de una migración a mano, y esas conexiones no son nuestras.
 */
async function data_plane_with_retry(
	technical_id: string,
	body: Record<string, unknown>,
): Promise<unknown> {
	try {
		return await data_plane(technical_id, body);
	} catch (err) {
		if (!is_stale_schema_cache(err)) throw err;
		// El esquema cambió bajo los pies: soltar las columnas en caché hace que
		// el reintento arme otro texto de consulta y, con él, otro statement.
		forget_columns(pg_schema_name(technical_id));
		print_console_log(
			'warning',
			`data plane ${technical_id}: el esquema cambió, releyendo columnas`,
		);
		return await data_plane(technical_id, body);
	}
}

/** Plazo del salto núcleo → app para una petición del navegador. */
const SUBJECT_PROXY_TIMEOUT_MS = 4000;

async function proxy_subject(
	technical_id: string,
	req: Request,
	rest: string,
	identity: Parameters<typeof subject_proxy_headers>[2],
	timeout_ms = SUBJECT_PROXY_TIMEOUT_MS,
): Promise<Response> {
	// Sin maestro no hay firma, y una app en `SUBJECT_AUTH=off` trataría la
	// petición sin firmar como su admin sintético.
	if (!master_secret()) {
		return Response.json(
			{
				error: 'El secreto de gateway del núcleo no está configurado',
				message: 'El secreto de gateway del núcleo no está configurado',
				code: 'gateway_secret_missing',
			},
			{ status: 503 },
		);
	}
	const base = subject_url(technical_id);
	const url = new URL(req.url);
	const target = `${base}${rest}${url.search}`;
	const headers = subject_proxy_headers(req.headers, technical_id, identity);
	const init: RequestInit = { method: req.method, headers };
	if (req.method !== 'GET' && req.method !== 'HEAD') {
		try {
			const raw = await bytes_for_proxy(req);
			init.body = await guard_app_proxy_body(
				raw,
				headers.get('content-type'),
			);
		} catch (err) {
			if (err instanceof AppProxyRequestError) {
				return Response.json(
					{ error: err.message, message: err.message },
					{ status: err.status },
				);
			}
			throw err;
		}
		headers.delete('content-length');
	}
	try {
		const proxied = subject_proxy_response(
			await fetch(target, {
				...init,
				signal: AbortSignal.timeout(timeout_ms),
			}),
		);
		if (req.method !== 'GET') return proxied;
		return await dress_subject_sheet(imperium.store, technical_id, rest, proxied);
	} catch (err) {
		return Response.json(
			{
				error: `subject unreachable: ${technical_id}`,
				code:
					err instanceof Error && err.name === 'TimeoutError'
						? 'subject_timeout'
						: 'subject_unreachable',
				detail: String(err),
			},
			{ status: 502 },
		);
	}
}

/**
 * Página pública de una app, vestida con la personalización publicada.
 *
 * El marco se guarda en el núcleo, así que la app no sabe que existe: sigue
 * sirviendo su página igual y aquí se le pone alrededor lo que se haya
 * configurado desde la GUI. Sin personalización la respuesta de la app pasa sin
 * tocarse —ni siquiera se lee su cuerpo—, que es el caso normal.
 *
 * Solo se viste el realm público: el lanzador interno enseña la página tal como
 * la sirve la app.
 */
async function dress_public_page(
	technical_id: string,
	req: Request,
	rest: string,
	res: Response,
): Promise<Response> {
	if (req.method !== 'GET') return res;
	const page = rest.match(/^\/pages\/([^/?]+)$/);
	if (!page || !res.ok) return res;
	if (!(res.headers.get('content-type') ?? '').includes('application/json')) {
		return res;
	}
	let page_id: string;
	try {
		page_id = decodeURIComponent(page[1]!);
	} catch {
		return res;
	}
	let override: Record<string, unknown> | null = null;
	try {
		override = await get_published(
			imperium.portal_store,
			subject_override_slug(technical_id, page_id),
		);
	} catch {
		override = null;
	}
	if (!override) return res;
	// Sobre una copia: si el cuerpo no resulta ser el descriptor esperado hay
	// que poder devolver el original, y leerlo aquí ya lo habría consumido.
	try {
		const doc = (await res.clone().json()) as unknown;
		return Response.json(merge_subject_page(doc, override));
	} catch {
		// La personalización no puede ser motivo de que una página deje de verse.
		return res;
	}
}

/**
 * Clave de memoria de grants: la cookie de sesión, no el usuario.
 *
 * Dos pestañas del mismo usuario comparten entrada, y cerrar sesión invalida la
 * suya sin tocar la de nadie más.
 */
function session_key_of(req: Request): string {
	const binding = share_binding_of(req);
	if (binding) return `share:${binding.share_id}`;
	const cookie = req.headers.get('cookie') ?? '';
	const hit = cookie.match(/connect\.sid=([^;]+)/);
	return hit?.[1] ?? 'anon';
}

function subject_of(technical_id: string) {
	return catalog.subjects.find((s) => s.technical_id === technical_id);
}

function catalog_menu_subject(technical_id: string) {
	const sub = subject_of(technical_id);
	if (!sub) return null;
	return {
		slug: sub.slug,
		name: sub.name,
		path: sub.path ?? '',
		menu_ref: sub.menu_ref ?? `${sub.slug}-menu-root`,
		technical_id: sub.technical_id,
		image: sub.image ?? '',
		modules: (sub.modules ?? []).map((mod) => ({
			resource: mod.resource,
			path: mod.path ?? '',
			menu_ref: mod.menu_ref ?? '',
			name: mod.name ?? mod.resource,
			icon: mod.icon,
			read_only: mod.read_only,
		})),
		menus: (sub.menus ?? []).map((menu) => ({
			menu_ref: menu.menu_ref,
			name: menu.name ?? menu.menu_ref,
			path: menu.path,
			icon: menu.icon || 'circle',
			parent_ref: menu.parent_ref,
			resources: menu.resources,
		})),
	};
}

async function catalog_subject_with_snapshot(technical_id: string) {
	const base = catalog_menu_subject(technical_id);
	if (!base) return null;
	const snapshots = await load_installed_menu_snapshots(sql);
	return overlay_snapshot_menus([base], snapshots)[0] ?? base;
}

/** Identidad firmada para un salto del gateway, o el 401 del realm interno. */
async function gateway_identity(
	technical_id: string,
	req: Request,
	realm: SubjectIdentityRealm,
): Promise<
	| { ok: true; identity: Awaited<ReturnType<typeof resolve_subject_identity>>['identity'] }
	| { ok: false; response: Response }
> {
	const sub = await catalog_subject_with_snapshot(technical_id);
	const resolved = await resolve_subject_identity({
		store: imperium.store,
		sql,
		req,
		technical_id,
		slug: sub?.slug ?? technical_id.replace(/^subject-/, ''),
		modules: sub
			? subject_grant_refs({ modules: sub.modules, menus: sub.menus })
			: [],
		realm,
		session_key: session_key_of(req),
	});
	if (realm === 'internal' && !resolved.authenticated) {
		return {
			ok: false,
			response: Response.json(
				{
					error: 'No has iniciado sesión',
					message: 'No has iniciado sesión',
					code: 'unauthorized',
				},
				{ status: 401 },
			),
		};
	}
	return { ok: true, identity: resolved.identity };
}

function log_api(
	req: Request,
	path: string,
	status: number,
	started_ms: number,
	caller: string | null,
) {
	if (is_noisy_path(path)) return;
	// persist_request_log ya imprime el tráfico /api de Imperium (CRUD, auth).
	if (
		path.startsWith('/api/') &&
		!path.includes('/kirlets/') &&
		!path.includes('/subjects/data') &&
		!path.startsWith('/api/m/')
	) {
		return;
	}
	const level =
		status >= 400 ? 'error' : status >= 300 ? 'warning' : 'success';
	print_console_log(
		level,
		`${req.method} ${path} ${status} ${Date.now() - started_ms}ms${caller ? ` caller=${caller}` : ''}`,
	);
}

const server = Bun.serve({
	port: PORT,
	idleTimeout: SOCKET_IO_IDLE_TIMEOUT_SECONDS,
	websocket: socket_websocket_handler,
	async fetch(req, server) {
		// La IP del socket, que el cliente no elige: el limitador la prefiere
		// sobre `x-forwarded-for` salvo que el despliegue declare que hay un
		// proxy delante (ver `request_ip`).
		const socket_ip = server.requestIP(req)?.address ?? null;
		remember_socket_ip(req, socket_ip);
		const upgraded = upgrade_socket_io(req, server);
		if (upgraded === 'upgraded') return undefined;
		if (upgraded) return upgraded;
		const started_ms = Date.now();
		const url = new URL(req.url);
		const path = url.pathname;
		// Restauración en marcha: escrituras (o todo, durante el swap) en 503.
		const restoring = restore_gate(req.method, path);
		if (restoring) return add_cors(req, restoring)!;
		/** Remitente app → app, solo si el gateway lo aceptó. */
		let accepted_caller: string | null = null;
		let shared = { kind: 'none' } as ShareGate;
		let res: Response;
		try {
			const raw_req = req;
			req = await request_with_received_body(req);
			remember_socket_ip(req, socket_ip);
			const deadline_ms = http_deadline_ms();
			align_socket_timeout_to_deadline(raw_req, server, deadline_ms, SOCKET_IO_IDLE_TIMEOUT_SECONDS);
			// Corrida de feature map: lo que esta petición inserte queda `feature_map_test`.
			res = await with_deadline(run_with_feature_map_test(feature_map_test_requested(req.headers), async (): Promise<Response> => {
			if (
				(req.method === 'GET' || req.method === 'HEAD') &&
				(path === '/' || path === '/app' || path === '/app/')
			) {
				const html = readFileSync(
					join(import.meta.dir, 'ui.html'),
					'utf8',
				);
				return new Response(html, {
					headers: { 'content-type': 'text/html; charset=utf-8' },
				});
			}

			const socket = handle_socket_io(req);
			if (socket) return socket;

			if (path === '/health' || path === '/api/health') {
				const boot = imperium.boot_state();
				const db_ok = await probe_database(sql);
				const status = health_status(boot, db_ok);
				// Con CORS: el navegador lo usa como sonda de conectividad desde
				// el sitio publico, que corre en otro origen en desarrollo.
				return add_cors(
					req,
					Response.json({
						ok: status === 200,
						boot,
						db: db_ok,
						version: CORE_VERSION,
						min_version: min_app_version(),
						unit: 'imperium-core',
						subjects: catalog.subjects.length,
						catalog_hash: CATALOG_HASH,
						imperium_resources: imperium.store.locs.size,
						// Solo el modo, nunca material secreto: dev-local elige
						// con él si la app recibe el maestro o su derivado.
						secret_mode: subject_secret_mode(),
					}, { status }),
				)!;
			}

			if (path.startsWith('/api/p/compartido/')) {
				return add_cors(req, await handle_public_share(req, url, shares))!;
			}
			shared = await gate_share_request(req, url, shares);
			if (shared.kind === 'response') return add_cors(req, shared.response)!;

			if (path === '/api/subjects/dev-attach' && req.method === 'POST') {
				// Repunta el tráfico de una app a cualquier URL: fuera de
				// desarrollo la ruta no existe.
				if (!dev_attach_enabled()) {
					return Response.json({ error: 'not found' }, { status: 404 });
				}
				if (!is_master_request(req)) {
					return Response.json(
						{ error: 'forbidden' },
						{ status: 403 },
					);
				}
				let body: { slug?: string; url?: string | null } = {};
				try {
					body = (await req.json()) as typeof body;
				} catch {
					return Response.json(
						{ error: 'invalid json' },
						{ status: 400 },
					);
				}
				const slug = String(body.slug ?? '')
					.replace(/^subject-/, '')
					.trim();
				if (!slug || !catalog.subjects.some((s) => s.slug === slug)) {
					return Response.json(
						{ error: `unknown subject ${slug}` },
						{ status: 404 },
					);
				}
				const url = body.url == null ? '' : String(body.url).trim();
				if (!url) {
					subject_url_overrides.delete(slug);
				} else {
					if (!/^https?:\/\/[^ \t\n]+$/i.test(url)) {
						return Response.json(
							{ error: 'url must be http(s)' },
							{ status: 400 },
						);
					}
					subject_url_overrides.set(slug, url.replace(/\/$/, ''));
				}
				return Response.json({
					data: {
						slug,
						url: subject_url(`subject-${slug}`),
						overridden: subject_url_overrides.has(slug),
					},
				});
			}
			let svc: ReturnType<typeof service_plane_match> = null;
			try {
				svc = service_plane_match(path);
			} catch {
				// Tid mal codificado (`decodeURIComponent` lanza): no es ninguna app.
				return Response.json({ error: 'unknown subject' }, { status: 404 });
			}
			if (svc) {
				if (!CATALOG_TIDS.has(svc.tid)) {
					return Response.json(
						{ error: `unknown subject ${svc.tid}` },
						{ status: 404 },
					);
				}
				return handle_service_plane(
					sql,
					is_subject_request,
					req,
					svc.tid,
					svc.rest,
					url,
					{
						sanitize_html: portal_html_sanitize,
						send_email: async (input) =>
							send_subject_notification_email({
								settings: await resolve_email_settings(
									imperium.store,
								),
								...input,
							}),
						files: subject_files(imperium.store),
					},
				);
			}

			const data_m = path.match(
				/^\/api\/(?:subjects|kirlets)\/data\/([^/]+)$/,
			);
			if (data_m && req.method === 'POST') {
				let technical_id = '';
				try {
					technical_id = decodeURIComponent(data_m[1]!);
				} catch {
					/* mal codificado: fuera del catálogo, 404 */
				}
				const denied = authorize_subject_plane(
					req,
					technical_id,
					CATALOG_TIDS,
				);
				if (denied) return denied;
				let body: Record<string, unknown> = {};
				try {
					body = (await req.json()) as Record<string, unknown>;
					const data = await data_plane_with_retry(
						technical_id,
						body,
					);
					return Response.json({ data });
				} catch (err) {
					// La app solo ve el 400; sin esta línea el motivo (columna,
					// operador, SQL) no queda en ningún log del núcleo.
					print_console_log(
						'error',
						`data plane ${technical_id} ${String(body.op ?? '?')} ${String(body.table ?? '')}: ${String(err)}`,
					);
					return Response.json(
						{ error: String(err) },
						{ status: 400 },
					);
				}
			}

			const gw = path.match(
				/^\/api\/(p\/)?m\/(subject-[a-z0-9-]+)(\/.*)?$/,
			);
			if (gw) {
				const realm: SubjectIdentityRealm = gw[1] ? 'public' : 'internal';
				const technical_id = gw[2]!;
				const rest = gw[3] ?? '/';
				if (
					!(await technical_id_is_installed(
						imperium.store,
						sql,
						technical_id,
					))
				) {
					const sub = imperium.store.subjects.find(
						(item) => item.technical_id === technical_id,
					);
					const name = sub?.name ?? 'Esta app';
					return add_cors(
						req,
						Response.json(
							{
								error: `${name} no está instalada`,
								message: `${name} no está instalada`,
								code: 'subject_not_installed',
								details: {
									slug: sub?.slug,
									name: sub?.name,
									technical_id,
								},
							},
							{ status: 404 },
						),
					)!;
				}
				// Otra app llamando en servidor: sin sesión, con su secreto y
				// una identidad de servicio hacia el destino.
				const call = await resolve_subject_caller(req, technical_id, realm, {
					master_configured: () => Boolean(master_secret()),
					catalog_tids: CATALOG_TIDS,
					is_subject_request,
					installed: (caller) =>
						technical_id_is_installed(imperium.store, sql, caller),
				});
				if (call) {
					if (!call.ok) return add_cors(req, call.response)!;
					accepted_caller = call.caller;
					const sub = await catalog_subject_with_snapshot(technical_id);
					return add_cors(
						req,
						await proxy_subject(
							technical_id,
							req,
							rest,
							service_subject_identity({
								caller: call.caller,
								target: sub ?? {
									technical_id,
									slug: technical_id.replace(/^subject-/, ''),
								},
							}),
							SUBJECT_CALL_PROXY_TIMEOUT_MS,
						),
					)!;
				}
				const gate = await gateway_identity(technical_id, req, realm);
				if (!gate.ok) return add_cors(req, gate.response)!;
				const proxied = await proxy_subject(
					technical_id,
					req,
					rest,
					gate.identity,
				);
				// Todo lo que sale del núcleo lleva CORS menos esto, que se
				// devolvía crudo. El escaparate público de una app
				// (`/api/p/m/<app>/…`) se consume desde otro origen —la APK se
				// sirve a sí misma desde `https://localhost`, y una tienda web
				// puede vivir en otro dominio—, así que sin cabeceras el
				// navegador tiraba la respuesta y el catálogo salía como
				// "Esta aplicación no está disponible".
				return add_cors(
					req,
					realm === 'public'
						? await dress_public_page(
								technical_id,
								req,
								rest,
								proxied,
							)
						: proxied,
				)!;
			}

			const install_one = path.match(
				/^\/api\/subjects\/install-schemas\/(subject-[a-z0-9-]+)$/,
			);
			if (
				req.method === 'POST' &&
				(path === '/api/subjects/install-schemas' || install_one)
			) {
				// Aplica DDL de cualquier app: el mismo candado que instalar
				// desde /subjects. El maestro para el arranque en frío (todavía
				// no hay usuario ni cookie) o la sesión del administrador.
				if (!is_master_request(req)) {
					// La tabla de sesión la crea la capa Imperium; aquí se
					// entra antes, así que hay que asegurarla o revienta en una
					// base virgen.
					await ensure_session_table(sql);
					const actor = await current_user(sql, req).catch(() => null);
					const denied = subjects_access_denied(req.method, actor, false);
					if (denied) return denied;
				}
				const only =
					install_one?.[1] ??
					url.searchParams.get('technical_id') ??
					'';
				const targets = only
					? catalog.subjects.filter((s) => s.technical_id === only)
					: catalog.subjects;
				if (only && targets.length === 0) {
					return Response.json(
						{ error: `unknown subject ${only}` },
						{ status: 404 },
					);
				}
				const fetched = await fetch_subject_schemas(
					targets.map((s) => s.technical_id),
					subject_url,
				);
				const results = [];
				for (const f of fetched) {
					if (!f.ok) {
						results.push(f);
						continue;
					}
					try {
						await apply_bundle(f.bundle);
						results.push({
							id: f.id,
							ok: true,
							schema: pg_schema_name(f.id),
						});
					} catch (err) {
						results.push({
							id: f.id,
							ok: false,
							error: String(err),
						});
					}
				}
				// Sin superadministrador la base es de una instalación nueva: se
				// siembran opciones con las tablas ya puestas. El usuario nace
				// solo con la clave del instalador. Una base que ya lo tiene no
				// se toca, aunque el POST traiga otra clave.
				let seeded = false;
				let needs_bootstrap_password = false;
				let bootstrap_message: string | undefined;
				if (
					results.some((r) => r.ok) &&
					!(await superadmin_exists(imperium.store, sql).catch(() => true))
				) {
					try {
						await seed_new_install(imperium.store, sql);
						const plain = await read_bootstrap_password(req);
						if (plain === undefined) {
							needs_bootstrap_password = true;
						} else {
							try {
								seeded = (await seed_superadmin_with_password(imperium.store, plain)) > 0;
							} catch (err) {
								needs_bootstrap_password = true;
								bootstrap_message = password_rule_message(err);
								if (!bootstrap_message) {
									print_console_log(
										'error',
										`install-schemas: no se creó el administrador: ${failure_text(err)}`,
									);
								}
							}
						}
					} catch (err) {
						needs_bootstrap_password = true;
						print_console_log(
							'error',
							`install-schemas: no se sembró la instalación nueva: ${failure_text(err)}`,
						);
					}
				}
				if (needs_bootstrap_password) {
					const body: Record<string, unknown> = {
						data: results,
						seeded: false,
						needs_bootstrap_password: true,
					};
					if (bootstrap_message) body.message = bootstrap_message;
					return Response.json(body, { status: 409 });
				}
				return Response.json({
					data: results,
					seeded,
					needs_bootstrap_password: false,
				});
			}

			const compat = await imperium.handle(req);
			if (compat) return compat;

			return Response.json({ error: 'not found' }, { status: 404 });
			}), deadline_ms);
		} catch (err) {
			const mapped = caught_http_error(err);
			const raw = err instanceof Error ? err.message : String(err);
			print_console_log('error', `${path} sin respuesta: ${raw}`);
			const body: Record<string, unknown> = {
				error: mapped.message,
				message: mapped.message,
			};
			if (mapped.code) body.code = mapped.code;
			res = Response.json(body, { status: mapped.status });
		}
		// La vista previa del dueño enseña qué llamadas hace la vista: eso es
		// lo único que el enlace podrá pedir después.
		if (shared.kind === 'bound' && shared.record && res.status < 400) {
			await record_share_scope(sql, shared.share.id, scope_entry_of(url));
		}
		log_api(req, path, res.status, started_ms, accepted_caller);
		// Clientes fuera del navegador (MCP, TUI) comparan contra esto su compatibilidad.
		if (res.status !== 101) {
			try {
				res.headers.set('X-Imperium-Version', CORE_VERSION);
			} catch {
				/* respuesta reenviada con cabeceras inmutables */
			}
		}
		return res;
	},
});

console.log(`imperium-core listening on :${server.port}`);
// Después de escuchar: un fallo de arranque (puerto ocupado) debe seguir
// tumbando el proceso con código de error, no dejarlo vivo sin servir.
process.on('uncaughtException', (err) => {
	print_console_log('error', `Excepción sin atender: ${failure_text(err)}`);
});
for (const warning of gateway_secret_warnings()) {
	print_console_log('warning', warning);
}

// Reloj de actualización automática de apps. Apagado mientras el parámetro de
// sistema esté en NO, que es como nace. Solo corre en el proceso del núcleo:
// el operador arranca por `subject-operator.ts` y no pasa por aquí.
start_subject_auto_update(imperium.store, sql);

// Autodetección de apps (repos Git y de imágenes): solo hace algo si la
// encendió Odoo (modo odoo) o Módulos / el `.env` (IMPERIUM_MANAGEMENT_MODE=self).
start_image_autoscan(imperium.store, sql);

// Reintentos hacia el soporte en Odoo. Solo con TKSUPPORT en el entorno.
start_support_sync(imperium.store);

// Directorio del orquestador multi-tenant. Solo con IMPERIUM_ORQUESTADOR_* en el entorno.
start_orquestador_sync(sql);

// Caducidad de los mensajes temporales y limpieza de subidas del chat sin ligar.
start_chat_jobs(imperium.store);
if (process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET && process.env.SHOPIFY_REDIRECT_URI) {
	try {
		registrar_conector_canal('shopify', new ConectorShopify({ env: process.env }));
	} catch (err) {
		print_console_log('error', `Conector Shopify sin registrar: ${err instanceof Error ? err.message : String(err)}`);
	}
}
registrar_mercadolibre_desde_entorno(process.env, data_plane_with_retry);
start_canales_jobs(imperium.store);
start_tienda_propia_jobs(imperium.store);

// Timbres vencidos, patas sin socket y llamadas que un reinicio dejó a medias.
start_call_sweeper(imperium.store);
