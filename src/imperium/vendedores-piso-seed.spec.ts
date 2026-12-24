import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import {
	GROUP_REF_VENDEDORES_PISO,
	POS_MENU_REF,
	VENDEDORES_PISO_ACCESS_RIGHTS,
	ensure_vendedores_piso,
	plan_vendedores_piso_menu,
} from './vendedores-piso-seed.ts';

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]> = {}) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	const store = {
		data,
		has(resource: string) {
			return Object.hasOwn(data, resource);
		},
		async *scan(resource: string) {
			yield (data[resource] ?? []).map((row) => ({ ...row }));
		},
		async insert(resource: string, doc: Row) {
			const row = { ...doc, _id: doc._id ?? `id-${crypto.randomUUID()}` };
			data[resource] = data[resource] ?? [];
			data[resource].push(row);
			return row;
		},
		async update(resource: string, id: string, patch: Row) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			rows[index] = { ...rows[index], ...patch, _id: id };
			return rows[index];
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, Row[]> };
}

describe('Vendedores de piso', () => {
	test('el catálogo de semilla declara el grupo, el menú POS y crear pedidos', () => {
		const src = readFileSync(
			new URL('../../../seed-src/components/user-group/module.data.ts', import.meta.url),
			'utf8',
		);
		expect(src).toContain(`_ref: "${GROUP_REF_VENDEDORES_PISO}"`);
		expect(src).toContain('name: "Vendedores de piso"');
		expect(src).toContain(`menus_ids: ["${POS_MENU_REF}"]`);
		expect(src).toContain('_ref: "vendedores-piso-access-rights-pedidos"');
		expect(src).toContain('allow_create: true');
		expect(src).not.toContain('user_ids');
	});

	test('siembra el grupo sin usuarios y no lo repite', async () => {
		const store = memory_store({
			'user-group': [],
			'access-rights': [],
			'record-rules': [],
			'menu-management': [{ _id: 'menu-pos', _ref: POS_MENU_REF, name: 'Estación POS' }],
		});
		const first = await ensure_vendedores_piso(store);
		expect(first.group).toEqual([GROUP_REF_VENDEDORES_PISO]);
		expect(first.rights).toHaveLength(VENDEDORES_PISO_ACCESS_RIGHTS.length);
		expect(first.rules).toHaveLength(2);
		const grupo = store.data['user-group'][0];
		expect(grupo.name).toBe('Vendedores de piso');
		expect(grupo.user_ids).toEqual([]);
		expect(grupo.menus_ids).toEqual(['menu-pos']);
		const pedidos = store.data['access-rights'].find(
			(row) => row._ref === 'vendedores-piso-access-rights-pedidos',
		);
		expect(pedidos).toMatchObject({
			model_id: 'Pedidos',
			group_id: GROUP_REF_VENDEDORES_PISO,
			allow_read: true,
			allow_create: true,
			allow_delete: false,
		});
		const second = await ensure_vendedores_piso(store);
		expect(second).toEqual({ group: [], rights: [], rules: [], menus: [] });
		expect(store.data['user-group']).toHaveLength(1);
	});

	test('agrega el menú de la estación sin quitar los que ya tiene', () => {
		expect(
			plan_vendedores_piso_menu(
				[{ _id: 'menu-pos', _ref: POS_MENU_REF }],
				[{ _id: 'g-piso', _ref: GROUP_REF_VENDEDORES_PISO, menus_ids: ['otro'] }],
			),
		).toEqual({ id: 'g-piso', menus_ids: ['otro', 'menu-pos'] });
		expect(
			plan_vendedores_piso_menu(
				[{ _id: 'menu-pos', _ref: POS_MENU_REF }],
				[{ _id: 'g-piso', _ref: GROUP_REF_VENDEDORES_PISO, menus_ids: ['menu-pos'] }],
			),
		).toBeNull();
	});

	test('el arranque llama esta siembra', () => {
		const src = readFileSync(new URL('./configuration-seed-sync.ts', import.meta.url), 'utf8');
		const vend = src.indexOf('await ensure_vendedores_pedidos_propios(store)');
		const piso = src.indexOf('await ensure_vendedores_piso(store)');
		const subjects = src.indexOf('await ensure_installed_subject_menus(');
		expect(piso).toBeGreaterThan(vend);
		expect(subjects).toBeGreaterThan(piso);
	});
});
