import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import argon2 from 'argon2';
import type { ImperiumStore } from './store.ts';
import {
	CODICE_LOGO_REF,
	SUPERADMIN_EMAIL,
	bootstrap_password_of,
	ensure_seed_admin_logo,
	seed_superadmin_with_password,
} from './superadmin-seed.ts';

const CLAVE = 'Una frase larga y facil 1';
const OTRA = 'Otra frase distinta y larga 2';
const CLAVE_DE_PRUEBA = 'clave-distinta-9X';

type Row = Record<string, unknown>;

function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = { user: [], 'attachment-management': [], ...seed };
	let next = 1;
	const store = {
		data,
		has: (resource: string) => resource in data,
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

describe('bootstrap_password_of', () => {
	test('el cuerpo gana y un campo vacío no cae al entorno', () => {
		expect(bootstrap_password_of({ bootstrap_password: CLAVE }, 'desde-el-entorno-larga')).toBe(CLAVE);
		expect(bootstrap_password_of({ bootstrap_password: '' }, 'desde-el-entorno-larga')).toBe('');
		expect(bootstrap_password_of({}, 'desde-el-entorno-larga')).toBe('desde-el-entorno-larga');
		expect(bootstrap_password_of(undefined, '')).toBeUndefined();
	});
});

describe('seed_superadmin_with_password', () => {
	test('base nueva: guarda el hash de la clave del instalador y no el de prueba', async () => {
		const store = memory_store({});
		expect(await seed_superadmin_with_password(store, CLAVE)).toBe(2);
		const [logo] = store.data['attachment-management']!;
		const [admin] = store.data.user!;
		expect(logo!._ref).toBe(CODICE_LOGO_REF);
		expect(String(logo!.base64).length).toBeGreaterThan(1000);
		expect(admin!._ref).toBe('user-menu-management-0');
		expect(admin!.name).toBe('admin');
		expect(admin!.email).toBe(SUPERADMIN_EMAIL);
		expect(admin!.img).toBe(logo!._id);
		expect(admin!.is_active).toBe(true);
		expect(await argon2.verify(String(admin!.password), CLAVE)).toBe(true);
		expect(await argon2.verify(String(admin!.password), CLAVE_DE_PRUEBA)).toBe(false);
		expect(store.data.user).toHaveLength(1);
	});

	test('una sola clase no inserta y usa el mensaje de prepare_user_write', async () => {
		const store = memory_store({});
		await expect(seed_superadmin_with_password(store, 'abcdefgh')).rejects.toThrow(
			'La contraseña debe combinar al menos 3 de estas 4: minúsculas, mayúsculas, números y símbolos.',
		);
		expect(store.data.user).toHaveLength(0);
	});

	test('ya existe: la segunda pasada no pisa correo ni contraseña', async () => {
		const store = memory_store({});
		await seed_superadmin_with_password(store, CLAVE);
		const antes = store.data.user![0]!.password;
		store.data.user![0]!.email = 'otro@correo.com';
		store.data.user![0]!.name = 'Yael';
		expect(await seed_superadmin_with_password(store, OTRA)).toBe(0);
		const [admin] = store.data.user!;
		expect(store.data.user).toHaveLength(1);
		expect(store.data['attachment-management']).toHaveLength(1);
		expect(admin!.name).toBe('Yael');
		expect(admin!.email).toBe('otro@correo.com');
		expect(admin!.password).toBe(antes);
		expect(await argon2.verify(String(admin!.password), CLAVE)).toBe(true);
		expect(await argon2.verify(String(admin!.password), OTRA)).toBe(false);
	});

	test('el alta ya no trae el hash fijo de la semilla', () => {
		const src = readFileSync(new URL('./superadmin-seed.ts', import.meta.url), 'utf8');
		expect(src).not.toContain('SUPERADMIN_PASSWORD_HASH');
		expect(src).not.toContain('$argon2id$v=19$m=65536,t=3,p=1$xEdCf');
	});
});

describe('ensure_seed_admin_logo', () => {
	test('sin usuario: no inserta el hash conocido', async () => {
		const store = memory_store({});
		await expect(ensure_seed_admin_logo(store)).rejects.toThrow(
			'Falta definir la contraseña de arranque',
		);
		expect(store.data.user).toHaveLength(0);
		expect(store.data['attachment-management']).toHaveLength(0);
	});

	test('ya existe: no toca correo, contraseña ni is_active, y completa el logo si falta', async () => {
		const store = memory_store({
			user: [
				{
					_id: 'admin',
					_ref: 'user-menu-management-0',
					name: 'Yael',
					email: 'otro@correo.com',
					password: 'hash-propio',
					img: '',
					is_active: false,
				},
			],
		});
		expect(await ensure_seed_admin_logo(store)).toBe(1);
		const [admin] = store.data.user!;
		expect(admin!.email).toBe('otro@correo.com');
		expect(admin!.password).toBe('hash-propio');
		expect(admin!.is_active).toBe(false);
		expect(admin!.name).toBe('Yael');
		expect(admin!.img).toBe(store.data['attachment-management']![0]!._id);
		expect(await ensure_seed_admin_logo(store)).toBe(0);
		expect(admin!.password).toBe('hash-propio');
		expect(store.data['attachment-management']).toHaveLength(1);
	});
});
