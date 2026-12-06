import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { build_access } from './auth.ts';
import { assert_pedido_readable } from './crud.ts';
import type { ImperiumDoc } from './envelope.ts';
import {
	DOMAIN_VENDEDOR_PROPIOS,
	ensure_vendedores_pedidos_propios,
	plan_vendedores_menus,
} from './vendedores-pedidos-propios-seed.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]> = {}) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	const inserts: Array<{ resource: string; doc: Row }> = [];
	const updates: Array<{ resource: string; id: string; patch: Row }> = [];
	const matches = (row: Row, match: Record<string, unknown> | null | undefined) =>
		!match || Object.entries(match).every(([key, cond]) => row[key] === cond);
	const store = {
		data,
		inserts,
		updates,
		has(resource: string) {
			return Object.hasOwn(data, resource);
		},
		loc(resource: string) {
			return { resource };
		},
		is_model_installed() {
			return true;
		},
		available_mongoose_models() {
			return [];
		},
		resource_for_model(model: string) {
			return model === 'Pedidos' ? 'pedidos' : null;
		},
		async *scan(resource: string) {
			yield (data[resource] ?? []).map((row) => ({ ...row }));
		},
		async insert(resource: string, doc: Row) {
			const row = { ...doc, _id: doc._id ?? `id-${crypto.randomUUID()}` };
			data[resource] = data[resource] ?? [];
			data[resource].push(row);
			inserts.push({ resource, doc: row });
			return row;
		},
		async update(resource: string, id: string, patch: Row) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			rows[index] = { ...rows[index], ...patch, _id: id };
			updates.push({ resource, id, patch });
			return rows[index];
		},
		async find_many(resource: string, opts: { ids?: string[]; mongo_match?: Record<string, unknown> } = {}) {
			const rows = (data[resource] ?? []).filter(
				(row) => (!opts.ids || opts.ids.includes(String(row._id))) && matches(row, opts.mongo_match),
			);
			return { rows, total: rows.length };
		},
	};
	return store as unknown as ImperiumStore & {
		data: Record<string, Row[]>;
		inserts: Array<{ resource: string; doc: Row }>;
		updates: Array<{ resource: string; id: string; patch: Row }>;
	};
}

const menus = (): Row[] => [
	{ _id: 'm-tablero', _ref: 'tablero-de-pedidos-menu-0', path: '/pedidos/tablero-de-pedidos', is_active: true },
	{ _id: 'm-almacen', _ref: 'Pedido-menu-management-0', path: '/pedidos', is_active: true },
	{ _id: 'm-surtir', _ref: 'surtir-pedidos-menu-0', path: '/pedidos/surtir', is_active: true },
	{ _id: 'm-ventas', _ref: 'pedidos-ventas-menu-0', path: '/pedidos', is_active: true },
	{ _id: 'm-clientes', _ref: 'contacto-menu-0', path: '/contacto', is_active: true },
];

const grupos = (vendedores_menus: string[]): Row[] => [
	{ _id: 'g-vend', _ref: 'user-group-vendedores', name: 'Vendedores', user_ids: ['u-vend'], menus_ids: vendedores_menus },
	{ _id: 'g-almacen', _ref: 'user-group-almacen', name: 'Almacén', user_ids: ['u-alm'], menus_ids: ['m-almacen', 'm-surtir'] },
];

const derecho_pedidos_vendedores = (): Row => ({
	_id: 'ar-vend',
	_ref: 'pedidos-access-rights-vendedores',
	model_id: 'Pedidos',
	group_id: 'user-group-vendedores',
	allow_read: true,
	allow_create: true,
	allow_update: true,
	is_active: true,
});

describe('Vendedores sin Tablero de pedidos (#412)', () => {
	test('quita los menús del tablero solo al grupo Vendedores y le deja Pedidos de Ventas', async () => {
		const store = memory_store({
			'menu-management': menus(),
			'user-group': grupos(['m-tablero', 'm-almacen', 'm-surtir', 'm-clientes']),
			'record-rules': [],
		});
		const first = await ensure_vendedores_pedidos_propios(store);
		expect(first.groups).toEqual(['g-vend']);
		const vend = store.data['user-group']!.find((row) => row._id === 'g-vend')!;
		const alm = store.data['user-group']!.find((row) => row._id === 'g-almacen')!;
		expect(vend.menus_ids).toEqual(['m-clientes', 'm-ventas']);
		expect(alm.menus_ids).toEqual(['m-almacen', 'm-surtir']);
		const access = await build_access(store, { _id: 'u-vend' });
		expect(access.menu_ids).not.toContain('m-tablero');
		expect(access.menu_ids).not.toContain('m-almacen');
		expect(access.menu_ids).toContain('m-ventas');
	});

	test('la segunda corrida no cambia nada', async () => {
		const store = memory_store({
			'menu-management': menus(),
			'user-group': grupos(['m-tablero']),
			'record-rules': [],
		});
		await ensure_vendedores_pedidos_propios(store);
		store.inserts.length = 0;
		store.updates.length = 0;
		expect(await ensure_vendedores_pedidos_propios(store)).toEqual({ rules: [], reactivated: [], groups: [] });
		expect(store.inserts).toHaveLength(0);
		expect(store.updates).toHaveLength(0);
	});

	test('sin menús del tablero no toca el grupo; sin _ref reconoce la ruta', () => {
		expect(plan_vendedores_menus(menus(), grupos(['m-ventas', 'm-clientes']))).toBeNull();
		expect(
			plan_vendedores_menus(
				[{ _id: 'm-x', path: '/pedidos/tablero-de-pedidos' }, { _id: 'm-y', path: '/pedidos' }],
				[{ _id: 'g-vend', _ref: 'user-group-vendedores', menus_ids: ['m-x', 'm-y'] }],
			),
		).toEqual({ id: 'g-vend', menus_ids: ['m-y'] });
	});

	test('crea la regla «sólo los míos» si falta y reactiva la de fábrica apagada', async () => {
		const sin_regla = memory_store({ 'record-rules': [] });
		expect((await ensure_vendedores_pedidos_propios(sin_regla)).rules).toEqual([
			'pedidos-record-rule-vendedores-propios',
		]);
		expect(sin_regla.data['record-rules']![0]).toMatchObject({
			model_id: 'Pedidos',
			group_id: 'user-group-vendedores',
			domain: DOMAIN_VENDEDOR_PROPIOS,
			allow_read: true,
			allow_update: true,
			is_active: true,
		});
		const apagada = memory_store({
			'record-rules': [
				{ _id: 'rr-v', _ref: 'pedidos-record-rule-vendedores-propios', model_id: 'Pedidos', group_id: 'user-group-vendedores', domain: DOMAIN_VENDEDOR_PROPIOS, allow_read: true, allow_update: true, is_active: false },
			],
		});
		expect((await ensure_vendedores_pedidos_propios(apagada)).reactivated).toEqual(['rr-v']);
		expect(apagada.data['record-rules']![0]!.is_active).toBe(true);
	});

	test('no pisa un dominio personalizado', async () => {
		const personalizado = JSON.stringify({ ruta: 'r-1' });
		const store = memory_store({
			'record-rules': [
				{ _id: 'rr-v', _ref: 'pedidos-record-rule-vendedores-propios', model_id: 'Pedidos', group_id: 'user-group-vendedores', domain: personalizado, allow_read: true, is_active: false },
			],
		});
		expect(await ensure_vendedores_pedidos_propios(store)).toEqual({ rules: [], reactivated: [], groups: [] });
		expect(store.data['record-rules']![0]!.domain).toBe(personalizado);
	});

	test('tras la siembra el vendedor abre su pedido y el ajeno da 403', async () => {
		const store = memory_store({
			'user-group': grupos([]),
			'access-rights': [derecho_pedidos_vendedores()],
			'record-rules': [],
			pedidos: [
				{ _id: 'p-mio', usuario: 'u-vend', estado: 'borrador' },
				{ _id: 'p-ajeno', usuario: 'u-otro', estado: 'por_surtir' },
			],
		});
		const vend = { _id: 'u-vend' };
		const fila = (id: string) => store.data.pedidos!.find((row) => row._id === id)!;
		await assert_pedido_readable(store, vend, 'p-ajeno', fila('p-ajeno'));
		await ensure_vendedores_pedidos_propios(store);
		await assert_pedido_readable(store, vend, 'p-mio', fila('p-mio'));
		await expect(assert_pedido_readable(store, vend, 'p-ajeno', fila('p-ajeno'))).rejects.toMatchObject({ status: 403 });
	});

	test('configuration-seed-sync llama esta siembra sin tumbar el resto', () => {
		const src = readFileSync(new URL('./configuration-seed-sync.ts', import.meta.url), 'utf8');
		const almacen = src.indexOf('await ensure_almacen_pedidos_access(store)');
		const vend = src.indexOf('await ensure_vendedores_pedidos_propios(store)');
		const subjects = src.indexOf('await ensure_installed_subject_menus(');
		expect(vend).toBeGreaterThan(almacen);
		expect(subjects).toBeGreaterThan(vend);
		expect(src.slice(vend - 40, vend)).toContain('try {');
		expect(src).toContain('No se pudieron sembrar los permisos de pedidos de Vendedores');
	});
});
