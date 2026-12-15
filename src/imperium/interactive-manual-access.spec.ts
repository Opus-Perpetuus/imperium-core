import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { assert_http_access, HttpAccessDeniedError } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const cajero = { _id: 'u-caja', email: 'caja@empresa.com' };
const externo = { _id: 'u-ext', email: 'visita@empresa.com', type: 'external' };

function guia(partial: ImperiumDoc): ImperiumDoc {
	return { is_active: true, is_default_for_module: true, ...partial };
}

function store_de(guias: ImperiumDoc[], extra: Record<string, ImperiumDoc[]> = {}) {
	const data: Record<string, ImperiumDoc[]> = {
		'interactive-manual': guias,
		'user-group': [
			{
				_id: 'g-caja',
				_ref: 'user-group-cajero',
				name: 'Caja',
				user_ids: ['u-caja'],
				access_rights_ids: ['ar-pos'],
			},
		],
		'access-rights': [
			{
				_id: 'ar-pos',
				model_id: 'PosSession',
				group_id: 'g-caja',
				allow_read: true,
			},
		],
		...extra,
	};
	return {
		has: (resource: string) => Object.hasOwn(data, resource),
		loc: (resource: string) => ({ resource }),
		is_model_installed: () => true,
		available_mongoose_models: () => [],
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === id) ?? null;
		},
		async *scan(resource: string) {
			yield data[resource] ?? [];
		},
	} as unknown as ImperiumStore;
}

const guias = [
	guia({ _id: 'm-pos', name: 'Venta de mostrador', module_model_id: 'PosSession' }),
	guia({ _id: 'm-nom', name: 'Periodos de nómina', module_model_id: 'PayrollPeriod' }),
	guia({ _id: 'm-login', name: 'Iniciar sesión' }),
	guia({
		_id: 'm-off',
		name: 'Venta archivada',
		module_model_id: 'PosSession',
		is_active: false,
	}),
	guia({
		_id: 'm-mia',
		name: 'Asignada a caja',
		is_default_for_module: false,
		module_model_id: 'PayrollPeriod',
		assigned_user_ids: ['u-caja'],
	}),
	guia({
		_id: 'm-grupo',
		name: 'Asignada al grupo',
		is_default_for_module: false,
		module_model_id: 'PayrollPeriod',
		assigned_group_ids: ['g-caja'],
	}),
	guia({
		_id: 'm-ajena',
		name: 'De otro usuario',
		is_default_for_module: false,
		assigned_user_ids: ['u-otro'],
	}),
];

describe('lectura de una guía interactiva (#496)', () => {
	test('quien lee el módulo de la guía la abre, sin el permiso del catálogo', async () => {
		const store = store_de(guias);
		await assert_http_access(store, cajero, 'interactive-manual', 'GET', { rest: '/m-pos' });
		await assert_http_access(store, cajero, 'interactive-manual', 'GET', { rest: '/m-login' });
		await assert_http_access(store, cajero, 'interactive-manual', 'GET', { rest: '/m-mia' });
		await assert_http_access(store, cajero, 'interactive-manual', 'GET', { rest: '/m-grupo' });
	});

	test('no abre la guía de un módulo que no lee, ni una inactiva, ni una ajena', async () => {
		const store = store_de(guias);
		for (const id of ['m-nom', 'm-off', 'm-ajena', 'no-existe']) {
			await expect(
				assert_http_access(store, cajero, 'interactive-manual', 'GET', { rest: `/${id}` }),
			).rejects.toBeInstanceOf(HttpAccessDeniedError);
		}
	});

	test('listar, exportar y escribir el catálogo siguen pidiendo el permiso del recurso', async () => {
		const store = store_de(guias);
		for (const rest of ['/', '/statistics', '/export.csv']) {
			await expect(
				assert_http_access(store, cajero, 'interactive-manual', 'GET', { rest }),
			).rejects.toBeInstanceOf(HttpAccessDeniedError);
		}
		await expect(
			assert_http_access(store, cajero, 'interactive-manual', 'POST', { rest: '/' }),
		).rejects.toBeInstanceOf(HttpAccessDeniedError);
		await expect(
			assert_http_access(store, cajero, 'interactive-manual', 'PUT', { rest: '/m-pos' }),
		).rejects.toBeInstanceOf(HttpAccessDeniedError);
	});

	test('sin sesión o siendo usuario externo no se lee', async () => {
		const store = store_de(guias);
		await expect(
			assert_http_access(store, null, 'interactive-manual', 'GET', { rest: '/m-pos' }),
		).rejects.toThrow(/autenticado/);
		await expect(
			assert_http_access(store, externo, 'interactive-manual', 'GET', { rest: '/m-pos' }),
		).rejects.toThrow(/internos/);
	});

	test('quien ya tiene el permiso del recurso no consulta la guía para autorizar', async () => {
		const store = store_de(guias, {
			'user-group': [
				{
					_id: 'g-autor',
					name: 'Autores',
					user_ids: ['u-autor'],
					access_rights_ids: ['ar-manual'],
				},
			],
			'access-rights': [
				{
					_id: 'ar-manual',
					model_id: 'InteractiveManual',
					group_id: 'g-autor',
					allow_read: true,
					allow_create: true,
					allow_update: true,
				},
			],
		});
		const autor = { _id: 'u-autor', email: 'autor@empresa.com' };
		const original = store.find_id.bind(store);
		store.find_id = () => {
			throw new Error('consultó la guía');
		};
		await assert_http_access(store, autor, 'interactive-manual', 'GET', { rest: '/m-nom' });
		await assert_http_access(store, autor, 'interactive-manual', 'GET', { rest: '/' });
		store.find_id = original;
	});

	test('el tablero filtra con la misma regla que el GET', () => {
		const actions = readFileSync(new URL('./actions.ts', import.meta.url), 'utf8');
		const body = actions.slice(
			actions.indexOf('async function interactive_manual_board'),
			actions.indexOf('async function view_available'),
		);
		expect(body).toContain('interactive_manual_readable(');
		expect(body).toContain('ctx.store.interactive_manual_cards(');
	});
});
