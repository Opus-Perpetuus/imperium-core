import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { audit_menu_visibility, group_menu_access } from './menu-audit.ts';
import { overlay_snapshot_menus } from './snapshot-menu-overlay.ts';
import {
	subject_info_from_catalog,
	type CatalogSubject,
	type ImperiumDoc,
	type ImperiumStore,
} from './store.ts';

/** #403: chequeo de menús (código vs. árbol/buscador por grupo). */
const view = {
	subjects: [
		{ slug: 'ventas', name: 'Ventas', path: '/ventas', menu_ref: 'pedidos_menu_root', technical_id: 'subject-ventas', image: '',
			modules: [{ resource: 'pedidos', path: '/pedidos', menu_ref: 'pedidos-ventas-menu-0', name: 'Pedidos' }] },
		{ slug: 'logistica', name: 'Logística', path: '/logistica', menu_ref: 'logistics_menu_root', technical_id: 'subject-logistica', image: '',
			modules: [{ resource: 'pedidos', path: '/pedidos', menu_ref: 'logistics-pedidos-empaque-menu-0', name: 'Pedidos por empacar' }] },
	],
} as unknown as Pick<ImperiumStore, 'subjects'>;

const rows = (): ImperiumDoc[] => [
	{ _id: 'root-v', name: 'Ventas', path: '', parent_id: null, _ref: 'pedidos_menu_root', is_active: true },
	{ _id: 'ped', name: 'Pedidos', path: '/pedidos', parent_id: 'root-v', _ref: 'pedidos-ventas-menu-0', is_active: true, model: 'Pedidos' },
	{ _id: 'root-l', name: 'Logística', path: '', parent_id: null, _ref: 'logistics_menu_root', is_active: true },
	{ _id: 'emp', name: 'Pedidos por empacar', path: '/pedidos', parent_id: 'root-l', _ref: 'logistics-pedidos-empaque-menu-0', is_active: true, model: 'Pedidos' },
];

const logistica = { _id: 'g-log', _ref: 'user-group-logistica', name: 'Logística', menus_ids: ['root-l', 'emp'], access_rights_ids: ['ar-1'] };
const ventas = { _id: 'g-ven', _ref: 'user-group-ventas', name: 'Ventas', menus_ids: ['root-v', 'ped'], access_rights_ids: ['ar-1'] };
const rights = [{ _id: 'ar-1', model_id: 'Pedidos', allow_read: true, is_active: true }];

describe('audit_menu_visibility (#403)', () => {
	test('con Ventas y Logística, cada grupo ve sus menús en el árbol (no solo al buscar)', () => {
		const report = audit_menu_visibility({
			view,
			rows: rows(),
			groups: [
				{ name: 'Admin', access: { has_full_access: true } },
				{ name: 'Logística', access: group_menu_access(logistica, rights) },
				{ name: 'Ventas', access: group_menu_access(ventas, rights) },
			],
		});
		expect(report.missing).toEqual([]);
		expect(report.inactive).toEqual([]);
		for (const g of report.groups) expect(g.hidden_in_tree).toEqual([]);
		expect(report.groups.find((g) => g.group === 'Logística')).toMatchObject({ searchable: 1, in_tree: 1 });
		expect(report.ok).toBe(true);
	});

	test('reporta un menú declarado que falta, uno apagado y uno escondido en el árbol', () => {
		const broken = rows().filter((r) => r._id !== 'ped');
		broken.find((r) => r._id === 'emp')!.is_active = false;
		broken.push({ _id: 'x1', name: 'Repetido', path: '/logistica/x', parent_id: 'root-l', _ref: 'a', is_active: true });
		broken.push({ _id: 'x2', name: 'Repetido', path: '/logistica/x', parent_id: 'root-l', _ref: 'b', is_active: true });
		const report = audit_menu_visibility({
			view,
			rows: broken,
			groups: [{ name: 'Admin', access: { has_full_access: true } }],
		});
		expect(report.missing.map((m) => m.ref)).toEqual(['pedidos-ventas-menu-0']);
		expect(report.inactive.map((m) => m._ref)).toEqual(['logistics-pedidos-empaque-menu-0']);
		expect(report.groups[0].hidden_in_tree.map((m) => m._id)).toEqual(['x2']);
		expect(report.ok).toBe(false);
	});

	test('el acceso del grupo sale de sus menús y permisos de lectura', () => {
		expect(group_menu_access(logistica, rights)).toMatchObject({
			has_user_groups: true,
			menu_ids: ['root-l', 'emp'],
			models: ['Pedidos'],
		});
		expect(group_menu_access(logistica, [{ ...rights[0], allow_read: false }]).models).toEqual([]);
	});
});

describe('G85 real: «Pedidos por empacar» en el árbol (#403)', () => {
	type Fixture = {
		installed_technical_ids: string[];
		menus: ImperiumDoc[];
		snapshots: Array<Record<string, unknown> & { slug: string }>;
	};
	const fixture: Fixture = JSON.parse(
		readFileSync(join(import.meta.dir, 'fixtures/g85-menu-snapshot.json'), 'utf8'),
	);
	const catalog = JSON.parse(
		readFileSync(join(import.meta.dir, '../../catalog.json'), 'utf8'),
	) as { subjects: CatalogSubject[] };
	const installed = new Set(fixture.installed_technical_ids);
	const subjects = overlay_snapshot_menus(
		catalog.subjects.map(subject_info_from_catalog).filter((s) => installed.has(s.technical_id)),
		fixture.snapshots.map((manifest) => ({
			slug: manifest.slug,
			manifest_hash: `fixture-${manifest.slug}`,
			manifest,
		})) as never,
	);

	test('el superadministrador ve los tres menús de /pedidos sin buscarlos', () => {
		const report = audit_menu_visibility({
			view: { subjects } as never,
			rows: fixture.menus,
			groups: [{ name: 'Admin', access: { has_full_access: true } }],
		});
		const hidden = report.groups[0].hidden_in_tree.map((m) => m._ref);
		expect(hidden).not.toContain('logistics-pedidos-empaque-menu-0');
		expect(hidden).not.toContain('pedidos-ventas-menu-0');
		expect(hidden).not.toContain('Pedido-menu-management-0');
	});
});
