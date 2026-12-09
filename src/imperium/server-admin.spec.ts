import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	ADMIN_GROUP_REF,
	ServerAdminError,
	can_server_admin,
	cpu_usage_between,
	disk_usage,
	file_for_download,
	is_secret_name,
	list_dir,
	resolve_in_root,
	save_upload,
	server_file_roots,
	server_snapshot,
	server_stats,
	type FileRoot,
} from './server-admin.ts';
import { SERVER_ADMIN_MENU_REF, SETTINGS_ROOT_MENU_REF, plan_server_admin_group_menu, plan_server_admin_menu } from './server-admin-menu-seed.ts';
import { SEED_ADMIN_REF } from './group-access.ts';

let base = '';
let outside = '';
let roots: FileRoot[] = [];

beforeAll(() => {
	base = mkdtempSync(join(tmpdir(), 'srv-admin-'));
	outside = mkdtempSync(join(tmpdir(), 'srv-outside-'));
	mkdirSync(join(base, 'docs'));
	writeFileSync(join(base, 'docs', 'a.txt'), 'hola');
	writeFileSync(join(base, '.env'), 'SECRET=1');
	writeFileSync(join(base, 'server.key'), 'llave');
	writeFileSync(join(outside, 'fuera.txt'), 'fuera');
	symlinkSync(outside, join(base, 'escape'));
	roots = [{ id: 'archivos', label: 'Archivos', path: base }];
});

afterAll(() => {
	rmSync(base, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
});

function status_of(fn: () => unknown): number | null {
	try {
		fn();
		return null;
	} catch (err) {
		return err instanceof ServerAdminError ? err.status : -1;
	}
}

describe('permiso', () => {
	test('solo el grupo Administrador o el superadmin', async () => {
		expect(await can_server_admin(null, async () => [ADMIN_GROUP_REF])).toBe(false);
		expect(await can_server_admin({ _ref: SEED_ADMIN_REF }, async () => [])).toBe(true);
		expect(await can_server_admin({ _id: 'x' }, async () => ['user-group-ventas', ADMIN_GROUP_REF])).toBe(true);
		expect(await can_server_admin({ _id: 'x' }, async () => ['user-group-ventas'])).toBe(false);
		expect(await can_server_admin({ _id: 'x' }, async () => { throw new Error('caído'); })).toBe(false);
	});
});

describe('rutas limitadas', () => {
	test('no sale de la raíz', () => {
		expect(status_of(() => resolve_in_root(roots, 'archivos', '../x'))).toBe(403);
		expect(status_of(() => resolve_in_root(roots, 'archivos', 'docs/../../x'))).toBe(403);
		expect(status_of(() => resolve_in_root(roots, 'otra', ''))).toBe(403);
		expect(status_of(() => resolve_in_root(roots, 'archivos', 'escape/fuera.txt'))).toBe(403);
		expect(resolve_in_root(roots, 'archivos', '/docs/a.txt').rel).toBe('docs/a.txt');
	});

	test('sin secretos', () => {
		for (const n of ['.env', '.env.local', 'id_rsa', 'id_ed25519.pub', 'cert.pem', 'server.key', '.ssh', '.git', 'secrets.json']) {
			expect(is_secret_name(n)).toBe(true);
		}
		expect(is_secret_name('reporte.pdf')).toBe(false);
		expect(status_of(() => resolve_in_root(roots, 'archivos', '.env'))).toBe(403);
		expect(status_of(() => file_for_download(roots, 'archivos', 'server.key'))).toBe(403);
	});

	test('la lista oculta secretos y enlaces', () => {
		const names = list_dir(roots, 'archivos', '').entries.map((e) => e.name);
		expect(names).toEqual(['docs']);
		const docs = list_dir(roots, 'archivos', 'docs');
		expect(docs.entries[0]).toMatchObject({ name: 'a.txt', path: 'docs/a.txt', type: 'archivo', size: 4 });
	});

	test('descarga solo archivos existentes', () => {
		expect(file_for_download(roots, 'archivos', 'docs/a.txt').size).toBe(4);
		expect(status_of(() => file_for_download(roots, 'archivos', 'docs'))).toBe(400);
		expect(status_of(() => file_for_download(roots, 'archivos', 'nada.txt'))).toBe(404);
	});

	test('subida: nombre limpio, sin pisar, sin secretos, con tope', () => {
		const content_base64 = Buffer.from('nuevo').toString('base64');
		expect(save_upload(roots, { root: 'archivos', path: 'docs', name: '../../b.txt', content_base64 })).toEqual({ path: 'docs/b.txt', size: 5 });
		expect(existsSync(join(base, 'docs', 'b.txt'))).toBe(true);
		expect(status_of(() => save_upload(roots, { root: 'archivos', path: 'docs', name: 'b.txt', content_base64 }))).toBe(409);
		expect(save_upload(roots, { root: 'archivos', path: 'docs', name: 'b.txt', content_base64, overwrite: true }).size).toBe(5);
		expect(status_of(() => save_upload(roots, { root: 'archivos', path: 'docs', name: '.env', content_base64 }))).toBe(403);
		expect(status_of(() => save_upload(roots, { root: 'archivos', path: '../', name: 'x.txt', content_base64 }))).toBe(403);
		const big = Buffer.alloc(25 * 1024 * 1024 + 1).toString('base64');
		expect(status_of(() => save_upload(roots, { root: 'archivos', path: '', name: 'big.bin', content_base64: big }))).toBe(413);
	});

	test('raíces extra por variable, solo absolutas', () => {
		const list = server_file_roots({ IMPERIUM_SERVER_FILES_ROOTS: 'logs=/var/log/imperium,mal=rel/x,../x=/tmp' });
		expect(list.map((r) => r.id)).toEqual(['archivos', 'logs']);
	});
});

describe('estadísticas', () => {
	test('uso de CPU entre lecturas', () => {
		expect(cpu_usage_between({ idle: 0, total: 0 }, { idle: 50, total: 100 })).toBe(50);
		expect(cpu_usage_between({ idle: 0, total: 0 }, { idle: 0, total: 0 })).toBe(0);
	});

	test('lectura real con forma de ficha de Dispositivos', async () => {
		const stats = await server_stats(10);
		expect(stats.cpu.cores).toBeGreaterThan(0);
		expect(stats.memory.total).toBeGreaterThan(0);
		expect(stats.uptime_s).toBeGreaterThan(0);
		expect(disk_usage(['/', '/']).length).toBe(1);
		const snap = server_snapshot(stats) as { memory: { total: number }; fsSize: unknown[]; cpu: { cores: number } };
		expect(snap.memory.total).toBe(stats.memory.total);
		expect(snap.cpu.cores).toBe(stats.cpu.cores);
		expect(Array.isArray(snap.fsSize)).toBe(true);
	});
});

describe('menú', () => {
	test('cuelga de Configuración y no se duplica', () => {
		const plan = plan_server_admin_menu([{ _id: 'cfg', _ref: SETTINGS_ROOT_MENU_REF }]);
		expect(plan.insert).toBe(true);
		if (plan.insert) {
			expect(plan.row).toMatchObject({ _ref: SERVER_ADMIN_MENU_REF, parent_id: 'cfg', path: '/configuration/server-admin', model: '' });
		}
		expect(plan_server_admin_menu([{ _id: 'x', _ref: SERVER_ADMIN_MENU_REF }]).insert).toBe(false);
	});

	test('el grupo Administrador lo recibe al crearse; otros grupos no', () => {
		const groups = [
			{ _id: 'g0', _ref: ADMIN_GROUP_REF, menus_ids: ['a'] },
			{ _id: 'g1', _ref: 'user-group-ventas', menus_ids: [] },
		];
		expect(plan_server_admin_group_menu('m1', groups)).toEqual({ id: 'g0', menus_ids: ['a', 'm1'] });
		expect(plan_server_admin_group_menu('a', groups)).toBeNull();
		expect(plan_server_admin_group_menu('m1', [{ _id: 'g1', _ref: 'user-group-ventas' }])).toBeNull();
	});
});
