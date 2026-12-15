import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { assert_http_access, build_access, HttpAccessDeniedError } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import { filter_menus_for_access } from './group-access.ts';
import type { ImperiumStore } from './store.ts';
import {
	GROUP_REF_TURNOS,
	PRIORITY_MENU_REF,
	ensure_turnos_lectura_access,
} from './turnos-lectura-acceso-seed.ts';

const MODELOS = ['NewsBannerControl', 'TicketingSystemTurnYoutube', 'TicketingSystemPriority'] as const;
const RECURSOS = ['news-banner-control', 'ticketing-system-turn-youtube', 'ticketing-system-priority'] as const;

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]>, instalada = true) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) {
		data[key] = rows.map((row) => ({ ...row }));
	}
	const inserts: Array<{ resource: string; doc: Row }> = [];
	const store = {
		data,
		inserts,
		has(resource: string) {
			return Object.hasOwn(data, resource);
		},
		is_model_installed() {
			return true;
		},
		is_resource_installed(resource: string) {
			return resource === 'ticketing-system-priority' ? instalada : true;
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
			return rows[index];
		},
	};
	return store as unknown as ImperiumStore & {
		data: Record<string, Row[]>;
		inserts: Array<{ resource: string; doc: Row }>;
	};
}

function globales(): Row[] {
	return [
		{
			_id: 'g-news',
			_ref: 'news-banner-control-access-rights-0',
			model_id: 'NewsBannerControl',
			allow_read: true,
			allow_create: true,
			allow_update: true,
			allow_delete: true,
			is_active: true,
		},
		{
			_id: 'g-video',
			_ref: 'ticketing-system-turn-youtube-access-rights-0',
			model_id: 'TicketingSystemTurnYoutube',
			allow_read: true,
			allow_create: true,
			allow_update: true,
			allow_delete: true,
			is_active: true,
		},
		{
			_id: 'g-prio',
			_ref: 'ticketing-system-priority-access-rights-0',
			model_id: 'TicketingSystemPriority',
			allow_read: true,
			allow_create: true,
			allow_update: true,
			allow_delete: true,
			is_active: true,
		},
	];
}

function menus(): Row[] {
	return [
		{ _id: 'menu-prio', _ref: PRIORITY_MENU_REF, name: 'Prioridades', model: 'TicketingSystemPriority', path: '/ticketing-system-priority' },
		{ _id: 'menu-video', _ref: 'ticketing-system-turn-youtube-menu-management-0', name: 'Videos', model: 'TicketingSystemTurnYoutube' },
		{ _id: 'menu-banner', _ref: 'news-banner-control-menu-management-0', name: 'Banner', model: 'NewsBannerControl' },
		{ _id: 'menu-caja', _ref: 'ticketing-system-turn-menu-management-1', name: 'Turnos de caja', model: 'TicketingSystemTurn' },
	];
}

const operador: Row = { _id: 'op', name: 'Operador Turnos', email: 'turnos@local' };

describe('lectura de turnos para el grupo Turnos', () => {
	test('un operador del grupo no lee los globales y sí lee tras la siembra, sin escribir', async () => {
		const store = memory_store({
			'user-group': [
				{
					_id: 'g-turnos',
					_ref: GROUP_REF_TURNOS,
					name: 'Turnos',
					user_ids: [operador._id],
					menus_ids: ['menu-caja'],
					access_rights_ids: ['right-caja'],
					is_active: true,
				},
				{
					_id: 'g-almacen',
					_ref: 'user-group-almacen',
					name: 'Almacén',
					user_ids: ['u-almacen'],
					menus_ids: [],
					access_rights_ids: [],
					is_active: true,
				},
			],
			'access-rights': [
				...globales(),
				{
					_id: 'right-caja',
					_ref: 'turnos-access-rights-caja',
					model_id: 'TicketingSystemTurn',
					group_id: GROUP_REF_TURNOS,
					allow_read: true,
					allow_create: true,
					allow_update: true,
					allow_delete: false,
					is_active: true,
				},
			],
			'menu-management': menus(),
		});
		for (const resource of RECURSOS) {
			await expect(assert_http_access(store, operador, resource, 'GET')).rejects.toBeInstanceOf(
				HttpAccessDeniedError,
			);
		}
		const first = await ensure_turnos_lectura_access(store);
		expect(first).toEqual({ rights: 3 });
		for (const resource of RECURSOS) {
			await assert_http_access(store, operador, resource, 'GET');
			for (const method of ['POST', 'PUT', 'DELETE'] as const) {
				await expect(assert_http_access(store, operador, resource, method)).rejects.toBeInstanceOf(
					HttpAccessDeniedError,
				);
			}
		}
		const propios = store.data['access-rights'].filter((row) =>
			String(row._ref ?? '').startsWith('turnos-access-rights-') && row._ref !== 'turnos-access-rights-caja',
		);
		expect(propios).toHaveLength(3);
		for (const row of propios) {
			expect(row).toMatchObject({
				group_id: GROUP_REF_TURNOS,
				allow_read: true,
				allow_create: false,
				allow_update: false,
				allow_delete: false,
				is_active: true,
			});
		}
		expect(propios.map((row) => row.model_id).sort()).toEqual([...MODELOS].sort());
		const caja = store.data['access-rights'].find((row) => row._id === 'right-caja');
		expect(caja).toMatchObject({ allow_create: true, allow_update: true, allow_delete: false });
		const grupo = store.data['user-group'].find((row) => row._id === 'g-turnos');
		expect(grupo?.menus_ids).toEqual(['menu-caja', 'menu-prio']);
		expect(grupo?.access_rights_ids).toEqual(['right-caja', ...propios.map((row) => row._id)]);
		const almacen = store.data['user-group'].find((row) => row._id === 'g-almacen');
		expect(almacen?.access_rights_ids).toEqual([]);
		expect(almacen?.menus_ids).toEqual([]);
		const ajeno: Row = { _id: 'u-almacen', name: 'Almacén', email: 'almacen@local' };
		await expect(
			assert_http_access(store, ajeno, 'ticketing-system-priority', 'GET'),
		).rejects.toBeInstanceOf(HttpAccessDeniedError);
		const access = await build_access(store, operador);
		const visibles = filter_menus_for_access(store.data['menu-management'], access).map((row) => row._id);
		expect(visibles).toContain('menu-prio');
		expect(visibles).not.toContain('menu-video');
		expect(visibles).not.toContain('menu-banner');
		const second = await ensure_turnos_lectura_access(store);
		expect(second).toEqual({ rights: 0 });
		expect(store.data['access-rights'].filter((row) => String(row._ref ?? '').includes('-read'))).toHaveLength(3);
	});

	test('un grupo que ya se llama Turnos recibe la lectura y no se duplica el grupo', async () => {
		const store = memory_store({
			'user-group': [
				{
					_id: 'g-live',
					_ref: 'grupo-sala',
					name: 'Turnos',
					user_ids: [operador._id],
					menus_ids: ['menu-caja'],
					access_rights_ids: [],
					is_active: true,
				},
			],
			'access-rights': globales(),
			'menu-management': menus(),
		});
		const result = await ensure_turnos_lectura_access(store);
		expect(result).toEqual({ rights: 3 });
		expect(store.data['user-group']).toHaveLength(1);
		const derechos = store.data['access-rights'].filter((row) => String(row._ref ?? '').endsWith('-grupo-sala'));
		expect(derechos).toHaveLength(3);
		for (const row of derechos) expect(row.group_id).toBe('grupo-sala');
		for (const resource of RECURSOS) await assert_http_access(store, operador, resource, 'GET');
		expect(store.data['user-group'][0]?.menus_ids).toEqual(['menu-caja', 'menu-prio']);
	});

	test('sin grupo Turnos no crea nada', async () => {
		const store = memory_store({
			'user-group': [{ _id: 'g-otro', _ref: 'user-group-almacen', name: 'Almacén', menus_ids: [], access_rights_ids: [] }],
			'access-rights': [],
			'menu-management': menus(),
		});
		const antes = structuredClone(store.data);
		const result = await ensure_turnos_lectura_access(store);
		expect(result).toEqual({ rights: 0 });
		expect(store.inserts).toEqual([]);
		expect(store.data).toEqual(antes);
	});

	test('sin la app de turnos no escribe aunque el grupo exista', async () => {
		const store = memory_store(
			{
				'user-group': [
					{
						_id: 'g-turnos',
						_ref: GROUP_REF_TURNOS,
						name: 'Turnos',
						user_ids: [operador._id],
						menus_ids: ['menu-caja'],
						access_rights_ids: [],
						is_active: true,
					},
				],
				'access-rights': globales(),
				'menu-management': menus(),
			},
			false,
		);
		const antes = structuredClone(store.data);
		const result = await ensure_turnos_lectura_access(store);
		expect(result).toEqual({ rights: 0 });
		expect(store.inserts).toEqual([]);
		expect(store.data).toEqual(antes);
		await expect(
			assert_http_access(store, operador, 'ticketing-system-priority', 'GET'),
		).rejects.toBeInstanceOf(HttpAccessDeniedError);
	});

	test('configuration-seed-sync llama esta siembra después de los menús de apps', () => {
		const src = readFileSync(new URL('./configuration-seed-sync.ts', import.meta.url), 'utf8');
		const subjects = src.indexOf('await ensure_installed_subject_menus(');
		const turnos = src.indexOf('await ensure_turnos_lectura_access(store)');
		expect(subjects).toBeGreaterThan(-1);
		expect(turnos).toBeGreaterThan(subjects);
		expect(src.slice(turnos - 40, turnos)).toContain('try {');
		expect(src).toContain('No se pudieron sembrar las lecturas de Turnos');
	});
});
