/**
 * Superadministrador de la semilla (`user-menu-management-0`).
 *
 * Una base nueva no trae usuarios. La contraseña la elige quien instala
 * (`install-schemas`); aquí solo se guarda el hash de `prepare_user_write`.
 * Si el usuario ya existe no se reescriben correo ni contraseña: un servidor
 * ya instalado y «Sembrar opciones por defecto» no restauran ninguna clave.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { print_console_log } from './debug-request-log.ts';
import { SEED_ADMIN_REF } from './group-access.ts';
import { hash_reset_token } from './password-reset.ts';
import type { ImperiumStore } from './store.ts';

export const SUPERADMIN_EMAIL = 'admin@admin.com';
export const CODICE_LOGO_REF = 'attachment-management-codice-progressio-logo';
const CODICE_LOGO_PATH = join(import.meta.dir, 'assets', 'codice-progressio-logo.png');
const MISSING_BOOTSTRAP_PASSWORD = 'Falta definir la contraseña de arranque';

/**
 * El cuerpo gana sobre el entorno del núcleo. Un campo presente y vacío no
 * cae a la variable: es una clave que no cumple el mínimo.
 */
export function bootstrap_password_of(
	body: unknown,
	env_value: string | undefined,
): string | undefined {
	const from_env =
		typeof env_value === 'string' && env_value.length > 0 ? env_value : undefined;
	if (!body || typeof body !== 'object' || Array.isArray(body)) return from_env;
	if (!Object.prototype.hasOwnProperty.call(body, 'bootstrap_password')) return from_env;
	const raw = (body as { bootstrap_password?: unknown }).bootstrap_password;
	return typeof raw === 'string' ? raw : '';
}

/**
 * `img` de un usuario es el id de un adjunto. Los bytes van en el propio
 * registro (`/api/media` los sirve desde `base64`): no dependen de que el
 * volumen de uploads exista o se pueda escribir.
 */
async function ensure_codice_logo(store: ImperiumStore): Promise<string> {
	const existing = await store.find_where('attachment-management', {
		_ref: CODICE_LOGO_REF,
	});
	if (existing?._id) return String(existing._id);
	const bytes = readFileSync(CODICE_LOGO_PATH);
	const created = await store.insert('attachment-management', {
		_ref: CODICE_LOGO_REF,
		name: 'Codice Progressio',
		name_stored: 'codice-progressio-logo.png',
		description: 'Logo del superadministrador',
		mimetype: 'image/png',
		file_ext: 'png',
		size_in_kb: String(Math.ceil(bytes.length / 1024)),
		related_model: 'User',
		field: 'img',
		base64: bytes.toString('base64'),
	});
	return String(created._id);
}

export async function seed_superadmin_with_password(
	store: ImperiumStore,
	plain: string,
): Promise<number> {
	if (!store.has('user') || !store.has('attachment-management')) {
		throw new Error(MISSING_BOOTSTRAP_PASSWORD);
	}
	const { prepare_user_write } = await import('./crud.ts');
	const prepared = await prepare_user_write('user', { password: plain }, true);
	const current = await store.find_where('user', { _ref: SEED_ADMIN_REF });
	if (current?._id) return 0;
	const had_logo = Boolean(
		await store.find_where('attachment-management', { _ref: CODICE_LOGO_REF }),
	);
	let img = '';
	try {
		img = await ensure_codice_logo(store);
	} catch (err) {
		print_console_log(
			'warning',
			`No se pudo sembrar el logo del superadministrador: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	await store.insert('user', {
		_ref: SEED_ADMIN_REF,
		name: 'admin',
		email: SUPERADMIN_EMAIL,
		password: prepared.password,
		img,
		is_active: true,
		enabled_dashboard_components: [],
	});
	return had_logo || !img ? 1 : 2;
}

/**
 * «Sembrar opciones por defecto» con el administrador ya creado: completa el
 * logo si no tiene imagen. No escribe correo, contraseña ni `is_active`.
 * Sin ese usuario no inventa la clave de prueba.
 */
export async function ensure_seed_admin_logo(store: ImperiumStore): Promise<number> {
	if (!store.has('user')) throw new Error(MISSING_BOOTSTRAP_PASSWORD);
	const current = await store.find_where('user', { _ref: SEED_ADMIN_REF });
	if (!current?._id) throw new Error(MISSING_BOOTSTRAP_PASSWORD);
	const img_actual = typeof current.img === 'string' ? current.img.trim() : '';
	if (img_actual || !store.has('attachment-management')) return 0;
	const had_logo = Boolean(
		await store.find_where('attachment-management', { _ref: CODICE_LOGO_REF }),
	);
	let img = '';
	try {
		img = await ensure_codice_logo(store);
	} catch (err) {
		print_console_log(
			'warning',
			`No se pudo sembrar el logo del superadministrador: ${err instanceof Error ? err.message : String(err)}`,
		);
		return 0;
	}
	if (!img) return 0;
	await store.update('user', String(current._id), { img });
	return had_logo ? 0 : 1;
}

/**
 * `SELECT 1` y no `find_where`: se consulta justo después de crear las tablas
 * y antes de que `ensure_defaults` les añada las columnas del catálogo. Un
 * `SELECT *` preparado aquí quedaba muerto tras ese DDL («cached plan must
 * not change result type») y tumbaba la siembra.
 */
export async function superadmin_exists(
	store: ImperiumStore,
	sql: Bun.SQL,
): Promise<boolean> {
	if (!store.has('user')) return false;
	const rows = await sql.unsafe(
		`SELECT 1 FROM ${store.qt('user')} WHERE ref = $1 LIMIT 1`,
		[SEED_ADMIN_REF],
	);
	return rows.length > 0;
}

export async function any_user_exists(store: ImperiumStore, sql: Bun.SQL): Promise<boolean> {
	if (!store.has('user')) return false;
	const rows = await sql.unsafe(`SELECT 1 FROM ${store.qt('user')} LIMIT 1`);
	return rows.length > 0;
}
