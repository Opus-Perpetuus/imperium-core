import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import argon2 from 'argon2';
import type { ImperiumStore } from './store.ts';
import { drop_rate_bucket, pin_rate_clock } from './rate-bucket.ts';
import { refuse_seed_admin_delete } from './group-access.ts';
import { SUPERADMIN_EMAIL } from './superadmin-seed.ts';
import {
	BOOTSTRAP_ADMIN_RATE,
	bootstrap_admin_rate_key,
	handle_bootstrap_admin,
} from './bootstrap-admin.ts';
import {
	PASSWORD_EMPTY_MESSAGE,
	PASSWORD_TOO_LONG_MESSAGE,
	PASSWORD_TRIVIAL_MESSAGE,
	PASSWORD_VARIETY_MESSAGE,
} from './password-policy.ts';

const VALIDA = 'aB3$';

type Row = Record<string, unknown>;

function memory_store() {
	const data: Record<string, Row[]> = { user: [], 'attachment-management': [] };
	let next = 1;
	const store = {
		data,
		has: (resource: string) => resource in data,
		qt: (resource: string) => `"${resource}"`,
		find_where: async (resource: string, where: Row) =>
			data[resource]!.find((row) =>
				Object.entries(where).every(([k, v]) => row[k] === v),
			) ?? null,
		insert: async (resource: string, doc: Row) => {
			const row = { _id: `id-${next++}`, ...doc };
			data[resource]!.push(row);
			return row;
		},
		update: async (resource: string, id: string, patch: Row) => {
			const row = data[resource]!.find((r) => r._id === id)!;
			Object.assign(row, patch);
			return row;
		},
	};
	return store as typeof store & ImperiumStore;
}

function sql_de(existe: () => boolean): Bun.SQL {
	return {
		unsafe: async () => (existe() ? [{ uno: 1 }] : []),
	} as unknown as Bun.SQL;
}

function peticion(method: string, body?: unknown): Request {
	return new Request('http://core/api/auth/setup-admin', {
		method,
		headers: body === undefined ? undefined : { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

describe('handle_bootstrap_admin', () => {
	beforeEach(() => {
		drop_rate_bucket(bootstrap_admin_rate_key(peticion('GET')));
	});

	afterEach(() => {
		pin_rate_clock(null);
		drop_rate_bucket(bootstrap_admin_rate_key(peticion('GET')));
	});

	test('GET dice si el administrador existe', async () => {
		const store = memory_store();
		const vacio = await handle_bootstrap_admin(store, sql_de(() => false), peticion('GET'));
		expect(vacio.status).toBe(200);
		expect(await vacio.json()).toEqual({ superadmin_exists: false });
		const ocupado = await handle_bootstrap_admin(store, sql_de(() => true), peticion('GET'));
		expect(await ocupado.json()).toEqual({ superadmin_exists: true });
	});

	test('la política llega al cliente y no inserta', async () => {
		const store = memory_store();
		const casos: Array<[string, string]> = [
			['abcdefgh', PASSWORD_VARIETY_MESSAGE],
			['password', PASSWORD_TRIVIAL_MESSAGE],
			['123456', PASSWORD_TRIVIAL_MESSAGE],
			['b'.repeat(1025), PASSWORD_TOO_LONG_MESSAGE],
		];
		for (const [clave, mensaje] of casos) {
			const res = await handle_bootstrap_admin(
				store,
				sql_de(() => false),
				peticion('POST', { password: clave, password_confirm: clave }),
			);
			expect(res.status).toBe(400);
			expect((await res.json()).message).toBe(mensaje);
		}
		expect(store.data.user).toHaveLength(0);
	});

	test('aB3$ crea la cuenta y la segunda alta responde 409', async () => {
		const store = memory_store();
		const clave = VALIDA;
		const sql = sql_de(() => false);
		const alta = await handle_bootstrap_admin(
			store,
			sql,
			peticion('POST', { password: clave, password_confirm: clave }),
		);
		expect(alta.status).toBe(200);
		const body = await alta.json();
		expect(body.ok).toBe(true);
		expect(body.email).toBe(SUPERADMIN_EMAIL);
		expect(body.password).toBeUndefined();
		expect(store.data.user).toHaveLength(1);
		expect(await argon2.verify(String(store.data.user![0]!.password), clave)).toBe(true);
		const otra = await handle_bootstrap_admin(
			store,
			sql,
			peticion('POST', { password: 'dD4$', password_confirm: 'dD4$' }),
		);
		expect(otra.status).toBe(409);
		expect((await otra.json()).code).toBe('superadmin_exists');
		expect(store.data.user).toHaveLength(1);
		expect(await argon2.verify(String(store.data.user![0]!.password), clave)).toBe(true);
	});

	test('sin la fila semilla y con otro usuario el POST no crea nada', async () => {
		const store = memory_store();
		store.data.user.push({
			_id: 'otro',
			_ref: 'user-otro',
			email: 'otro@correo.com',
		});
		const sql = {
			unsafe: async (query: string) => {
				const text = String(query);
				if (text.includes('LIMIT 1') && !text.includes('WHERE')) {
					return store.data.user.length > 0 ? [{ uno: 1 }] : [];
				}
				return [];
			},
		} as unknown as Bun.SQL;
		const res = await handle_bootstrap_admin(
			store,
			sql,
			peticion('POST', { password: VALIDA, password_confirm: VALIDA }),
		);
		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe('superadmin_exists');
		expect(store.data.user).toHaveLength(1);
		expect(store.data.user[0]!._ref).toBe('user-otro');
	});

	test('el CRUD no borra al administrador de la instalación', () => {
		expect(() =>
			refuse_seed_admin_delete({ _ref: 'user-menu-management-0' }),
		).toThrow('No se puede eliminar el administrador de la instalación.');
		expect(() => refuse_seed_admin_delete({ ref: 'user-menu-management-0' })).toThrow(
			'No se puede eliminar el administrador de la instalación.',
		);
		expect(() => refuse_seed_admin_delete({ _ref: 'user-otro' })).not.toThrow();
		expect(() => refuse_seed_admin_delete(null)).not.toThrow();
	});

	test('si la consulta ya ve al administrador, no inserta', async () => {
		const store = memory_store();
		const res = await handle_bootstrap_admin(
			store,
			sql_de(() => true),
			peticion('POST', { password: 'e'.repeat(12), password_confirm: 'e'.repeat(12) }),
		);
		expect(res.status).toBe(409);
		expect(store.data.user).toHaveLength(0);
	});

	test('la confirmación distinta no crea la cuenta', async () => {
		const store = memory_store();
		const res = await handle_bootstrap_admin(
			store,
			sql_de(() => false),
			peticion('POST', { password: 'f'.repeat(12), password_confirm: 'g'.repeat(12) }),
		);
		expect(res.status).toBe(400);
		expect((await res.json()).message).toBe('Las contraseñas no coinciden.');
		expect(store.data.user).toHaveLength(0);
	});

	test('lo que no es string cuenta como vacío', async () => {
		const store = memory_store();
		const res = await handle_bootstrap_admin(
			store,
			sql_de(() => false),
			peticion('POST', { password: 12, password_confirm: 'h'.repeat(12) }),
		);
		expect(res.status).toBe(400);
		expect((await res.json()).message).toBe(PASSWORD_EMPTY_MESSAGE);
		expect(store.data.user).toHaveLength(0);
	});

	test('el límite de tasa responde 429 sin crear', async () => {
		pin_rate_clock(1_700_000_000_000);
		const store = memory_store();
		const sql = sql_de(() => true);
		const cuerpo = { password: 'i'.repeat(12), password_confirm: 'i'.repeat(12) };
		for (let i = 0; i < BOOTSTRAP_ADMIN_RATE.capacity; i++) {
			const res = await handle_bootstrap_admin(store, sql, peticion('POST', cuerpo));
			expect(res.status).toBe(409);
		}
		const limitado = await handle_bootstrap_admin(store, sql, peticion('POST', cuerpo));
		expect(limitado.status).toBe(429);
		expect(store.data.user).toHaveLength(0);
	});

	test('el router deja el alta fuera de la sesión', () => {
		const src = readFileSync(new URL('./router.ts', import.meta.url), 'utf8');
		expect(src).toContain('is_bootstrap_admin_request(req)');
		expect(src).toContain('handle_bootstrap_admin');
	});

	test('sin terminal el arranque señala la pantalla y no exige la clave', () => {
		const sh = readFileSync(
			new URL('../../../scripts/install-schemas-post.sh', import.meta.url),
			'utf8',
		);
		expect(sh).toContain('https://127.0.0.1:4213');
		expect(sh).not.toContain('Hace falta IMPERIUM_BOOTSTRAP_PASSWORD');
		const local = readFileSync(
			new URL('../../../scripts/subject-dev-local.ts', import.meta.url),
			'utf8',
		);
		expect(local).toContain('https://127.0.0.1:4213');
		expect(local).not.toContain('Hace falta IMPERIUM_BOOTSTRAP_PASSWORD');
	});
});
