import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
	method_to_action,
	require_access,
	resolve_identity,
} from '@opus-perpetuus/imperium-core-kit';
import { bind_cli_user_lookup, current_user } from './auth.ts';
import {
	authenticate_cli_user,
	CLI_TOKEN_PREFIX,
	CLI_TOKEN_RESOURCE,
	hash_cli_token,
	issue_token,
} from './cli-token.ts';
import type { ImperiumDoc } from './envelope.ts';
import { share_binding_of } from './share-binding.ts';
import {
	reset_subject_identity_cache,
	resolve_subject_identity,
	subject_grant_refs,
	subject_proxy_headers,
	type SubjectIdentityRealm,
} from './subject-identity.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc & { _id: string };

const SECRET = 'maestro-de-prueba-grants-cache';
const TID = 'subject-taller';
const SLUG = 'taller';
const RESOURCE = 'ordenes';
const MENU_REF = 'taller-ordenes';
const GRANT = `kirlet.${SLUG}.${RESOURCE}`;
const FULL_GRANT = { resource: GRANT, c: true, r: true, u: true, d: true };

const SUBJECT = {
	slug: SLUG,
	name: 'Taller',
	path: '/taller',
	menu_ref: 'taller-menu-root',
	technical_id: TID,
	image: '',
	modules: [
		{
			resource: RESOURCE,
			path: '/taller/ordenes',
			menu_ref: MENU_REF,
			name: 'Órdenes',
		},
	],
	menus: [] as Array<{ menu_ref: string; name: string; path?: string; icon: string; resources?: string[] }>,
};

const TEC_CON: Row = {
	_id: 'tec-con',
	name: 'Técnico con menú',
	email: 'tec.con@prueba.local',
	type: 'internal',
	is_active: true,
};
const TEC_SIN: Row = {
	_id: 'tec-sin',
	name: 'Técnico sin menú',
	email: 'tec.sin@prueba.local',
	type: 'internal',
	is_active: true,
};

const ENV_KEYS = ['CORE_SUBJECT_GATEWAY_SECRET', 'CORE_SUBJECT_SECRET_MODE'] as const;
let saved_env: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = Object.fromEntries(
		Object.entries(seed).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]),
	);
	const known = new Set([
		'user',
		'user-group',
		'access-rights',
		'menu-management',
		CLI_TOKEN_RESOURCE,
	]);
	const ensure = (resource: string) => {
		data[resource] ??= [];
		return data[resource]!;
	};
	let seq = 1;
	const store = {
		data,
		subjects: [SUBJECT],
		has: (resource: string) => known.has(resource) || resource in data,
		available_mongoose_models: () => [],
		is_model_installed: () => true,
		is_resource_installed: () => true,
		async find_where(resource: string, where: Record<string, unknown>) {
			return (
				ensure(resource).find((row) =>
					Object.entries(where).every(([k, v]) => String(row[k] ?? '') === String(v)),
				) ?? null
			);
		},
		async find_id(resource: string, id: string) {
			return ensure(resource).find((row) => String(row._id) === id) ?? null;
		},
		async insert(resource: string, row: Record<string, unknown>) {
			const doc = {
				...row,
				_id: String(row._id ?? `${resource}-${seq++}`),
				createdAt: new Date().toISOString(),
			} as Row;
			ensure(resource).push(doc);
			return doc;
		},
		async update(resource: string, id: string, patch: Record<string, unknown>) {
			const row = ensure(resource).find((r) => String(r._id) === id);
			if (!row) return null;
			Object.assign(row, patch);
			return row;
		},
		async *scan(
			resource: string,
			opts?: { mongo_match?: Record<string, unknown>; include_inactive?: boolean },
		) {
			let rows = ensure(resource).slice();
			if (!opts?.include_inactive) rows = rows.filter((r) => r.is_active !== false);
			const match = opts?.mongo_match ?? {};
			rows = rows.filter((row) =>
				Object.entries(match).every(([k, v]) => String(row[k] ?? '') === String(v)),
			);
			yield rows;
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, Row[]> };
}

const store = memory_store({
	user: [TEC_CON, TEC_SIN],
	'user-group': [
		{
			_id: 'g-con',
			name: 'Técnicos con órdenes',
			user_ids: [TEC_CON._id],
			menus_ids: ['menu-ordenes'],
			access_rights_ids: [],
			is_active: true,
		},
		{
			_id: 'g-sin',
			name: 'Técnicos sin órdenes',
			user_ids: [TEC_SIN._id],
			menus_ids: ['menu-otra'],
			access_rights_ids: [],
			is_active: true,
		},
	],
	'access-rights': [],
	'menu-management': [
		{
			_id: 'menu-ordenes',
			_ref: MENU_REF,
			name: 'Órdenes',
			path: '/taller/ordenes',
			parent_id: null,
			model: '',
			is_active: true,
		},
		{
			_id: 'menu-otra',
			_ref: 'taller-otra',
			name: 'Otra pantalla',
			path: '/taller/otra',
			parent_id: null,
			model: '',
			is_active: true,
		},
	],
	[CLI_TOKEN_RESOURCE]: [],
});

const sql = {
	async unsafe(query: string) {
		if (query.includes('FROM public.subject_installs')) {
			return [
				{
					technical_id: TID,
					installed: true,
					status: 'installed',
					installed_at: null,
					uninstalled_at: null,
					version: 1,
					installed_image: null,
					discovered_image: null,
					discovered_created_at: null,
					discovered_note: null,
					last_error: null,
					last_error_at: null,
				},
			];
		}
		return [];
	},
} as unknown as Bun.SQL;

function session_key_of(req: Request): string {
	const binding = share_binding_of(req);
	if (binding) return `share:${binding.share_id}`;
	const cookie = req.headers.get('cookie') ?? '';
	const hit = cookie.match(/connect\.sid=([^;]+)/);
	return hit?.[1] ?? 'anon';
}

function apply_test_secret(): void {
	process.env.CORE_SUBJECT_GATEWAY_SECRET = SECRET;
	delete process.env.CORE_SUBJECT_SECRET_MODE;
}

let subject: ReturnType<typeof Bun.serve> | null = null;

beforeAll(() => {
	saved_env = {};
	for (const key of ENV_KEYS) saved_env[key] = process.env[key];
	apply_test_secret();
	subject = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			const url = new URL(req.url);
			const resolved = resolve_identity(req, url.pathname, {
				technical_id: TID,
				gateway_secret: SECRET,
				auth_disabled: false,
			});
			const echoed: Record<string, string> = {};
			req.headers.forEach((value, key) => {
				echoed[key] = value;
			});
			if (!resolved.ok) {
				const body = (await resolved.response.json()) as Record<string, unknown>;
				return Response.json({ ...body, headers: echoed }, { status: resolved.response.status });
			}
			const denied = require_access(
				resolved.identity,
				SLUG,
				RESOURCE,
				method_to_action(req.method),
			);
			if (denied) {
				const body = (await denied.json()) as Record<string, unknown>;
				return Response.json(
					{
						...body,
						user_id: resolved.identity?.user_id ?? null,
						headers: echoed,
					},
					{ status: denied.status },
				);
			}
			return Response.json({
				ok: true,
				user_id: resolved.identity?.user_id ?? null,
				email: resolved.identity?.email ?? null,
				is_admin: resolved.identity?.is_admin ?? null,
				grants: resolved.identity?.grants ?? [],
				headers: echoed,
			});
		},
	});
});

afterAll(() => {
	subject?.stop(true);
	subject = null;
	for (const key of ENV_KEYS) {
		if (saved_env[key] === undefined) delete process.env[key];
		else process.env[key] = saved_env[key];
	}
});

beforeEach(() => {
	apply_test_secret();
	bind_cli_user_lookup((req) => authenticate_cli_user(store, req));
	reset_subject_identity_cache();
});

afterEach(() => {
	bind_cli_user_lookup(null);
	reset_subject_identity_cache();
});

async function issue(user: Row, device_name: string) {
	const issued = await issue_token(store, user, { name: device_name, device_name }, 'Token de prueba');
	const row = issued.data[0]!;
	const token = String(row.token);
	expect(token.startsWith(CLI_TOKEN_PREFIX)).toBe(true);
	const stored = store.data[CLI_TOKEN_RESOURCE]!.find((item) => String(item._id) === String(row.id));
	expect(stored?.token_hash).toBe(hash_cli_token(token));
	expect(JSON.stringify(stored).includes(token)).toBe(false);
	expect(stored && 'token' in stored).toBe(false);
	return token;
}

type Hop = {
	status: number;
	body: Record<string, unknown>;
	headers: Record<string, string>;
};

async function hop(
	token: string,
	opts?: { cookie?: string; realm?: SubjectIdentityRealm },
): Promise<Hop> {
	apply_test_secret();
	const realm = opts?.realm ?? 'internal';
	const prefix = realm === 'public' ? '/api/p/m' : '/api/m';
	const headers_in = new Headers({ authorization: `Bearer ${token}` });
	if (opts?.cookie) headers_in.set('cookie', opts.cookie);
	const req = new Request(`http://127.0.0.1${prefix}/${TID}/${RESOURCE}`, {
		method: 'GET',
		headers: headers_in,
	});
	const resolved = await resolve_subject_identity({
		store,
		sql,
		req,
		technical_id: TID,
		slug: SLUG,
		modules: subject_grant_refs({ modules: SUBJECT.modules, menus: SUBJECT.menus }),
		realm,
		session_key: session_key_of(req),
	});
	const actor = await current_user(sql, req);
	expect(actor?._id ?? null).toBe(resolved.user?._id ?? null);
	if (!resolved.authenticated) {
		return {
			status: 401,
			body: {
				error: 'No has iniciado sesión',
				message: 'No has iniciado sesión',
				code: 'unauthorized',
			},
			headers: {},
		};
	}
	const port = subject?.port;
	if (!port) throw new Error('subject de prueba sin puerto');
	const headers = subject_proxy_headers(req.headers, TID, resolved.identity);
	const res = await fetch(`http://127.0.0.1:${port}/${RESOURCE}`, { method: 'GET', headers });
	const body = (await res.json()) as Record<string, unknown>;
	return {
		status: res.status,
		body,
		headers: (body.headers ?? {}) as Record<string, string>,
	};
}

function expect_own_user(res: Hop, user: Row) {
	expect(res.headers['x-nox-user-id']).toBe(user._id);
	expect(res.body.user_id).toBe(user._id);
	expect(res.headers['x-nox-user-email']).toBe(user.email);
	expect(res.headers['x-nox-is-admin']).toBe('false');
}

function expect_allowed(res: Hop, user: Row, realm: SubjectIdentityRealm) {
	expect_own_user(res, user);
	expect(res.status).toBe(200);
	expect(res.body.grants).toEqual([FULL_GRANT]);
	expect(res.headers['x-nox-realm']).toBe(realm);
}

function expect_denied(res: Hop, user: Row, realm: SubjectIdentityRealm) {
	expect_own_user(res, user);
	expect(res.status).toBe(403);
	expect(res.body.error).toBe('forbidden');
	expect(res.body.message).toBe(`missing grant ${GRANT} read`);
	expect(res.headers['x-nox-realm']).toBe(realm);
}

describe('caché de grants con Bearer icli_ sin sesión propia', () => {
	test('sin cookie: quien tiene el menú 200 y el siguiente, sin menú, 403 con su usuario', async () => {
		const con = await issue(TEC_CON, 'equipo-con');
		const sin = await issue(TEC_SIN, 'equipo-sin');
		const first = await hop(con);
		const second = await hop(sin);
		expect_allowed(first, TEC_CON, 'internal');
		expect_denied(second, TEC_SIN, 'internal');
	});

	test('sin cookie, al revés: sin menú 403 y el siguiente, con menú, 200 con su usuario', async () => {
		const sin = await issue(TEC_SIN, 'equipo-sin-primero');
		const con = await issue(TEC_CON, 'equipo-con-despues');
		const first = await hop(sin);
		const second = await hop(con);
		expect_denied(first, TEC_SIN, 'internal');
		expect_allowed(second, TEC_CON, 'internal');
	});

	test('la misma cookie connect.sid inválida: 200 y luego 403, cada uno con su usuario', async () => {
		const cookie = 'connect.sid=caducada';
		const con = await issue(TEC_CON, 'equipo-cookie-con');
		const sin = await issue(TEC_SIN, 'equipo-cookie-sin');
		const first = await hop(con, { cookie });
		const second = await hop(sin, { cookie });
		expect_allowed(first, TEC_CON, 'internal');
		expect_denied(second, TEC_SIN, 'internal');
	});

	test('la misma cookie inválida, al revés: 403 y luego 200', async () => {
		const cookie = 'connect.sid=caducada';
		const sin = await issue(TEC_SIN, 'equipo-cookie-sin-primero');
		const con = await issue(TEC_CON, 'equipo-cookie-con-despues');
		const first = await hop(sin, { cookie });
		const second = await hop(con, { cookie });
		expect_denied(first, TEC_SIN, 'internal');
		expect_allowed(second, TEC_CON, 'internal');
	});

	test('realm público /api/p/m sin cookie: 200 y luego 403, cada uno con su usuario', async () => {
		const con = await issue(TEC_CON, 'equipo-publico-con');
		const sin = await issue(TEC_SIN, 'equipo-publico-sin');
		const first = await hop(con, { realm: 'public' });
		const second = await hop(sin, { realm: 'public' });
		expect_allowed(first, TEC_CON, 'public');
		expect_denied(second, TEC_SIN, 'public');
	});

	test('realm público sin cookie, al revés: 403 y luego 200', async () => {
		const sin = await issue(TEC_SIN, 'equipo-publico-sin-primero');
		const con = await issue(TEC_CON, 'equipo-publico-con-despues');
		const first = await hop(sin, { realm: 'public' });
		const second = await hop(con, { realm: 'public' });
		expect_denied(first, TEC_SIN, 'public');
		expect_allowed(second, TEC_CON, 'public');
	});
});
