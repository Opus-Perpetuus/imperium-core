import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { GENERIC_CREDENTIALS_MESSAGE } from '@opus-perpetuus/imperium-core-kit';
import { handle_auth, user_for_session_id } from './auth.ts';
import {
	BADGE_PIN_MAX_FAILURES,
	BADGE_RESOURCE,
	BADGE_SESSION,
	issue_badge,
	reset_badge_pin,
	revoke_badge,
} from './badge.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc & { _id: string };

afterEach(() => setSystemTime());

function fixture() {
	const data: Record<string, Row[]> = {
		user: [
			{
				_id: 'u-1',
				_ref: 'user-menu-management-0',
				email: 'admin@local',
				type: 'internal',
				is_active: true,
				employee: 'e-1',
			},
		],
		[BADGE_RESOURCE]: [],
	};
	let seq = 1;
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
			const row = { ...doc, _id: `${resource}-${seq++}` } as Row;
			rows(resource).push(row);
			return row;
		},
		async update(resource: string, id: string, patch: Record<string, unknown>) {
			const row = rows(resource).find((r) => r._id === id);
			if (!row) return null;
			Object.assign(row, patch);
			return row;
		},
		async *scan(resource: string, opts: { mongo_match?: Record<string, unknown> }) {
			yield rows(resource).filter((row) => matches(row, opts.mongo_match ?? {}));
		},
	};
	const sessions = new Map<string, { payload: ImperiumDoc; exp: number }>();
	const flags = new Map<string, { minutes?: number }>();
	const attempts: unknown[][] = [];
	const params_seen: unknown[][] = [];
	const sql = {
		async unsafe(q: string, params: unknown[] = []) {
			params_seen.push(params);
			if (q.includes('INSERT INTO public.imperium_sessions')) {
				sessions.set(String(params[0]), {
					payload: JSON.parse(String(params[1])) as ImperiumDoc,
					exp: Number(params[2]),
				});
				return [];
			}
			if (q.includes('DELETE FROM public.imperium_sessions WHERE payload')) {
				const out = [...sessions]
					.filter(
						([, s]) =>
							s.payload._id === params[0] &&
							(params.length < 2 || s.payload.badge_id === params[1]),
					)
					.map(([id]) => ({ id }));
				for (const { id } of out) sessions.delete(id);
				return out;
			}
			if (q.includes('DELETE FROM public.imperium_sessions WHERE id')) {
				sessions.delete(String(params[0]));
				return [];
			}
			if (q.includes('SELECT payload')) {
				const s = sessions.get(String(params[0]));
				return s ? [{ payload: s.payload, exp: s.exp }] : [];
			}
			if (q.includes('UPDATE public.imperium_sessions')) {
				const s = sessions.get(String(params[0]));
				if (s) s.payload.last_seen = params[1];
				return [];
			}
			if (q.includes('INSERT INTO public.imperium_auth_attempts')) {
				attempts.push(params);
				return [];
			}
			if (q.includes('badge_idle_minutes')) {
				const row = flags.get('badge_idle_minutes');
				return row ? [{ minutes: row.minutes }] : [];
			}
			return [];
		},
	};
	return {
		data,
		store: store as unknown as ImperiumStore,
		sql: sql as unknown as Bun.SQL,
		sessions,
		attempts,
		params_seen,
		flags,
	};
}

type Fixture = ReturnType<typeof fixture>;

async function login(f: Fixture, body: Record<string, unknown>) {
	const req = new Request('http://core/auth/badge/login', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	const res = await handle_auth(f.store, f.sql, req, new URL(req.url));
	const cookie = res?.headers.get('set-cookie') ?? '';
	const sid = decodeURIComponent(cookie.match(/connect\.sid=([^;]*)/)?.[1] ?? '');
	return {
		status: res?.status ?? 0,
		body: (await res?.json()) as Record<string, unknown>,
		sid,
		cookie,
	};
}

async function expect_generic_401(f: Fixture, body: Record<string, unknown>) {
	const res = await login(f, body);
	expect(res.status).toBe(401);
	expect(res.body.message).toBe(GENERIC_CREDENTIALS_MESSAGE);
	expect(res.body.pin_required).toBeUndefined();
	expect(res.sid).toBe('');
}

describe('POST /auth/badge/login', () => {
	test('token válido entra; la sesión dura 12 h y cierra por inactividad de no registrado', async () => {
		const f = fixture();
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		expect(badge.token).toMatch(/^igb1_[A-Za-z0-9_-]{43}$/);

		const sin_pin = await login(f, { token: badge.token });
		expect(sin_pin.status).toBe(401);
		expect(sin_pin.body.pin_required).toBe(true);

		const start = Date.now();
		const ok = await login(f, { token: badge.token, pin: '1234' });
		expect(ok.status).toBe(200);
		expect(ok.cookie).toContain(`Max-Age=${BADGE_SESSION.ttl_ms / 1000}`);
		const row = f.sessions.get(ok.sid);
		expect(row?.payload).toMatchObject({
			_id: 'u-1',
			auth_method: 'badge',
			badge_id: badge.id,
			badge_serie: 1,
			idle_ms: BADGE_SESSION.idle_unregistered_ms,
		});
		expect(row!.exp - start).toBeGreaterThanOrEqual(BADGE_SESSION.ttl_ms - 1000);
		expect(row!.exp - start).toBeLessThanOrEqual(BADGE_SESSION.ttl_ms + 1000);
		expect((await user_for_session_id(f.sql, ok.sid))?._id).toBe('u-1');

		expect((await login(f, { token: badge.token, pin: '1234' })).status).toBe(200);
	});

	test('revocado, reemplazado, reasignado o usuario inactivo dan el 401 genérico', async () => {
		const f = fixture();
		const first = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		await reset_badge_pin(f.store, first.id, '4321');
		const second = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		expect(second.serie).toBe(2);
		await expect_generic_401(f, { token: first.token, pin: '4321' });

		await revoke_badge(f.store, f.sql, 'u-1', second.id, 'perdido');
		await expect_generic_401(f, { token: second.token, pin: '4321' });

		const third = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		await reset_badge_pin(f.store, third.id, '4321');
		expect((await login(f, { token: third.token, pin: '4321' })).status).toBe(200);
		const user = f.data.user![0]!;
		user.employee = 'e-9';
		await expect_generic_401(f, { token: third.token, pin: '4321' });
		user.employee = 'e-1';
		user.is_active = false;
		await expect_generic_401(f, { token: third.token, pin: '4321' });

		await expect_generic_401(f, { token: 'igb1_corto', pin: '4321' });
		await expect_generic_401(f, { token: `igb1_${'A'.repeat(43)}`, pin: '4321' });
	});

	test('5 fallos de PIN bloquean el gafete hasta que se reinicia', async () => {
		const f = fixture();
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		await reset_badge_pin(f.store, badge.id, '4321');
		for (let i = 0; i < BADGE_PIN_MAX_FAILURES; i++) {
			await expect_generic_401(f, { token: badge.token, pin: '0000' });
		}
		expect(f.data[BADGE_RESOURCE]![0]!.estado).toBe('bloqueado');
		await expect_generic_401(f, { token: badge.token, pin: '4321' });

		await reset_badge_pin(f.store, badge.id, '5678');
		expect((await login(f, { token: badge.token, pin: '5678' })).status).toBe(200);
	});

	test('revocar cierra la sesión en memoria y en la tabla', async () => {
		const f = fixture();
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		const { sid } = await login(f, { token: badge.token, pin: '1234' });
		expect(await user_for_session_id(f.sql, sid)).not.toBeNull();

		await revoke_badge(f.store, f.sql, 'u-1', badge.id, 'perdido');
		expect(f.sessions.has(sid)).toBe(false);
		expect(await user_for_session_id(f.sql, sid)).toBeNull();
	});

	test('la sesión de gafete se revalida contra la tabla cada 60 s', async () => {
		const f = fixture();
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		const { sid } = await login(f, { token: badge.token, pin: '1234' });
		f.sessions.delete(sid);
		expect(await user_for_session_id(f.sql, sid)).not.toBeNull();
		setSystemTime(new Date(Date.now() + 61_000));
		expect(await user_for_session_id(f.sql, sid)).toBeNull();
	});

	test('sin permiso no emite y con permiso sí', async () => {
		const f = fixture();
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		const entered = await login(f, { token: badge.token, pin: '1234' });
		const denied = await handle_auth(
			f.store,
			f.sql,
			new Request('http://core/auth/badge/issue', {
				method: 'POST',
				headers: { cookie: `connect.sid=${entered.sid}`, 'content-type': 'application/json' },
				body: '{}',
			}),
			new URL('http://core/auth/badge/issue'),
		);
		expect(denied?.status).toBe(403);
		f.data.user[0]!.badge_can_issue = true;
		const allowed = await handle_auth(
			f.store,
			f.sql,
			new Request('http://core/auth/badge/issue', {
				method: 'POST',
				headers: { cookie: `connect.sid=${entered.sid}`, 'content-type': 'application/json' },
				body: '{}',
			}),
			new URL('http://core/auth/badge/issue'),
		);
		expect(allowed?.status).toBe(200);
	});

	test('el idle del usuario gana al global y 0 no cierra', async () => {
		const f = fixture();
		f.flags.set('badge_idle_minutes', { minutes: 15 });
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		f.data.user[0]!.badge_idle_minutes = 0;
		const quieto = await login(f, { token: badge.token, pin: '1234' });
		setSystemTime(new Date(Date.now() + 120 * 60 * 1000));
		expect(await user_for_session_id(f.sql, quieto.sid)).not.toBeNull();

		f.data.user[0]!.badge_idle_minutes = 60;
		f.data.user[0]!.badge_entry_mode = 'kiosk';
		const propio = await login(f, { token: badge.token, pin: '1234' });
		setSystemTime(new Date(Date.now() + 30 * 60 * 1000 + 1000));
		expect(await user_for_session_id(f.sql, propio.sid)).not.toBeNull();
		setSystemTime(new Date(Date.now() + 60 * 60 * 1000 + 1000));
		expect(await user_for_session_id(f.sql, propio.sid)).toBeNull();
	});

	test('el idle del gafete respeta 15 y 30 minutos', async () => {
		const f = fixture();
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		const corto = await login(f, { token: badge.token, pin: '1234' });
		const t0 = Date.now();
		setSystemTime(new Date(t0 + 15 * 60 * 1000 + 1000));
		expect(await user_for_session_id(f.sql, corto.sid)).toBeNull();

		f.flags.set('badge_idle_minutes', { minutes: 30 });
		const largo = await login(f, { token: badge.token, pin: '1234' });
		const t1 = Date.now();
		setSystemTime(new Date(t1 + 15 * 60 * 1000 + 1000));
		expect(await user_for_session_id(f.sql, largo.sid)).not.toBeNull();
		const visto = Date.now();
		setSystemTime(new Date(visto + 30 * 60 * 1000 + 1000));
		expect(await user_for_session_id(f.sql, largo.sid)).toBeNull();

		f.flags.set('badge_idle_minutes', { minutes: 200 });
		const fuera = await login(f, { token: badge.token, pin: '1234' });
		expect(fuera.body && (fuera.body.user as { idle_ms?: number }).idle_ms).toBe(
			15 * 60 * 1000,
		);
	});

	test('la sesión de gafete cierra tras la inactividad', async () => {
		const f = fixture();
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		const { sid } = await login(f, { token: badge.token, pin: '1234' });
		setSystemTime(new Date(Date.now() + BADGE_SESSION.idle_unregistered_ms + 61_000));
		expect(await user_for_session_id(f.sql, sid)).toBeNull();
		expect(f.sessions.has(sid)).toBe(false);
	});

	test('el token no aparece en logs, bitácora ni en lo que va a la base', async () => {
		const f = fixture();
		const logged: unknown[] = [];
		const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
			spyOn(console, level).mockImplementation((...args: unknown[]) => {
				logged.push(...args);
			}),
		);
		try {
			const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
			await login(f, { token: badge.token });
			await login(f, { token: badge.token, pin: '1234' });
			await login(f, { token: badge.token, pin: '9999' });
			await revoke_badge(f.store, f.sql, 'u-1', badge.id, 'perdido');
			await login(f, { token: badge.token, pin: '1234' });

			const secret = badge.token.slice(12);
			expect(f.attempts.length).toBe(4);
			expect(f.attempts.every((row) => row.includes(badge.token_prefix))).toBe(true);
			expect(JSON.stringify(f.attempts)).not.toContain(secret);
			expect(JSON.stringify(f.params_seen)).not.toContain(secret);
			expect(JSON.stringify(logged)).not.toContain(secret);
			expect(JSON.stringify(f.data)).not.toContain(secret);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});
});

async function post_pin(f: Fixture, sid: string, body: unknown) {
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (sid) headers.cookie = `connect.sid=${sid}`;
	const res = await handle_auth(
		f.store,
		f.sql,
		new Request('http://core/auth/badge/pin', {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
		}),
		new URL('http://core/auth/badge/pin'),
	);
	return {
		status: res?.status ?? 0,
		body: (await res?.json()) as Record<string, unknown>,
	};
}

function plant_session(f: Fixture, sid: string, user_id: string) {
	f.sessions.set(sid, {
		payload: { _id: user_id, type: 'internal', is_active: true },
		exp: Date.now() + 3_600_000,
	});
}

describe('POST /auth/badge/pin', () => {
	test('la sesión fija el PIN de su gafete activo y no el de otro', async () => {
		const f = fixture();
		const badge = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		plant_session(f, 'sesion-u1', 'u-1');

		expect((await post_pin(f, '', { pin: '4321' })).status).toBe(401);
		expect((await post_pin(f, 'sesion-u1', { pin: '432' })).status).toBe(400);
		expect((await post_pin(f, 'sesion-u1', { pin: null })).status).toBe(400);
		expect((await post_pin(f, 'sesion-u1', { pin: '54321' })).status).toBe(400);
		expect((await f.store.find_id(BADGE_RESOURCE, badge.id))?.pin_hash ?? null).toBeNull();

		const ok = await post_pin(f, 'sesion-u1', { pin: '4321', badge_id: 'ajeno' });
		expect(ok.status).toBe(200);
		expect(ok.body).toEqual({ ok: true });
		expect(JSON.stringify(ok.body)).not.toContain('pin_hash');
		expect((await login(f, { token: badge.token, pin: '4321' })).status).toBe(200);
		expect((await login(f, { token: badge.token, pin: '0000' })).status).toBe(401);

		f.data.user.push({
			_id: 'u-2',
			email: 'otro@local',
			type: 'internal',
			is_active: true,
			employee: 'e-2',
		});
		const other = await issue_badge(f.store, f.sql, 'u-2', 'u-2');
		await reset_badge_pin(f.store, other.id, '1111');
		plant_session(f, 'sesion-u2', 'u-2');
		const crossed = await post_pin(f, 'sesion-u2', { pin: '2222', badge_id: badge.id });
		expect(crossed.status).toBe(200);
		expect((await login(f, { token: badge.token, pin: '4321' })).status).toBe(200);
		expect((await login(f, { token: other.token, pin: '2222' })).status).toBe(200);
		expect((await login(f, { token: other.token, pin: '1111' })).status).toBe(401);

		const hash = String((await f.store.find_id(BADGE_RESOURCE, badge.id))?.pin_hash ?? '');
		await f.store.update(BADGE_RESOURCE, badge.id, { estado: 'bloqueado' });
		expect((await post_pin(f, 'sesion-u1', { pin: '9999' })).status).toBe(404);
		expect(String((await f.store.find_id(BADGE_RESOURCE, badge.id))?.pin_hash ?? '')).toBe(hash);

		await revoke_badge(f.store, f.sql, 'u-1', badge.id, 'perdido');
		const fresh = await issue_badge(f.store, f.sql, 'u-1', 'u-1');
		await revoke_badge(f.store, f.sql, 'u-1', fresh.id, 'perdido');
		expect((await post_pin(f, 'sesion-u1', { pin: '1212' })).status).toBe(404);
	});
});
