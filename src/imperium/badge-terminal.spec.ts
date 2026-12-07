import { describe, expect, test } from 'bun:test';
import {
	ADMIN_USER_GROUP_REF,
	SEED_ADMIN_REF,
	is_badge_exempt_admin,
	TERMINAL_COOKIE,
	password_login_block,
	read_terminal_token,
	terminal_set_cookie,
} from './badge-terminal.ts';

const staff = { _id: 'u1', email: 'a@b.mx' };
const terminal = { id: 't1', name: 'Caja 1', badge_only: true };

describe('#343 bloqueo del login con contraseña', () => {
	test('terminal normal y usuario normal: entra', () => {
		expect(password_login_block(staff, null, false)).toBeNull();
		expect(password_login_block(staff, { ...terminal, badge_only: false }, false)).toBeNull();
	});

	test('terminal «solo gafete»: 403 para personal', () => {
		expect(password_login_block(staff, terminal, false)).toMatchObject({
			status: 403,
			error: 'badge_only_terminal',
		});
	});

	test('usuario «solo gafete»: 403 en cualquier terminal', () => {
		expect(password_login_block({ ...staff, login_mode: 'badge_only' }, null, false)).toMatchObject({
			status: 403,
			error: 'badge_only_user',
		});
		expect(password_login_block({ ...staff, login_mode: 'password' }, null, false)).toBeNull();
	});

	test('el administrador siempre entra (rescate)', () => {
		expect(password_login_block({ ...staff, login_mode: 'badge_only' }, terminal, true)).toBeNull();
	});

	test('administrador = semilla o grupo Administrador; is_admin del documento no', async () => {
		const group = { _ref: ADMIN_USER_GROUP_REF, user_ids: ['u9'] };
		const store = {
			has: (r: string) => r === 'user-group',
			find_where: async (_r: string, q: Record<string, unknown>) =>
				q._ref === ADMIN_USER_GROUP_REF ? group : null,
		} as never;
		expect(await is_badge_exempt_admin(store, { _id: 'x', _ref: SEED_ADMIN_REF })).toBe(true);
		expect(await is_badge_exempt_admin(store, { _id: 'u9' })).toBe(true);
		expect(await is_badge_exempt_admin(store, { _id: 'u1', is_admin: true })).toBe(false);
		expect(await is_badge_exempt_admin(store, null)).toBe(false);
	});
});

describe('#343 cookie de terminal', () => {
	test('lee el token de la cookie', () => {
		const req = new Request('http://x/', {
			headers: { cookie: `imperium_sid=abc; ${TERMINAL_COOKIE}=igt1_xyz; otra=1` },
		});
		expect(read_terminal_token(req)).toBe('igt1_xyz');
		expect(read_terminal_token(new Request('http://x/'))).toBe('');
	});

	test('cookie HttpOnly de larga duración y borrado', () => {
		const set = terminal_set_cookie('igt1_abc', { https: true });
		expect(set).toContain('HttpOnly');
		expect(set).toContain('Secure');
		expect(set).toMatch(/Max-Age=\d{7,}/);
		expect(terminal_set_cookie('', { https: false, clear: true })).toContain('Max-Age=0');
	});
});
