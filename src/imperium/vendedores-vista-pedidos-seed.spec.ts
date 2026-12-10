import { describe, expect, test } from 'bun:test';
import { build_access } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import {
	DERECHO_VISTA_VENDEDORES_REF,
	PEDIDOS_TABLE_KEY,
	PEDIDOS_VENDEDORES_COLUMNAS,
	VISTA_PEDIDOS_VENDEDORES_REF,
	ensure_vista_pedidos_vendedores,
	plan_vista_pedidos_vendedores,
} from './vendedores-vista-pedidos-seed.ts';

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]> = {}, installed = true) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	const inserts: Array<{ resource: string; doc: Row }> = [];
	const store = {
		data,
		inserts,
		has: (resource: string) => Object.hasOwn(data, resource),
		is_resource_installed: () => installed,
		is_model_installed: () => installed,
		available_mongoose_models: () => [],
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
	};
	return store as unknown as ImperiumStore & {
		data: Record<string, Row[]>;
		inserts: Array<{ resource: string; doc: Row }>;
	};
}

const grupos = (): Row[] => [
	{ _id: 'g-vend', _ref: 'user-group-vendedores', name: 'Vendedores', user_ids: ['u-vend'] },
	{ _id: 'g-alm', _ref: 'user-group-almacen', name: 'Almacén', user_ids: ['u-alm'] },
];

const base = () => ({
	'user-group': grupos(),
	'view-config-preset': [] as Row[],
	'access-rights': [] as Row[],
});

describe('vista por defecto de Pedidos para vendedores (#409)', () => {
	test('crea la configuración compartida del grupo Vendedores con el folio interno primero', async () => {
		const store = memory_store(base());
		const out = await ensure_vista_pedidos_vendedores(store);
		expect(out).toEqual({
			presets: [VISTA_PEDIDOS_VENDEDORES_REF],
			rights: [DERECHO_VISTA_VENDEDORES_REF],
		});
		const preset = store.data['view-config-preset']![0]!;
		expect(preset.scope).toBe('shared');
		expect(preset.assigned_user_group_ids).toEqual(['g-vend']);
		const cfg = (preset.table_configs as Record<string, { visible: string[]; use_default_visibility: boolean }>)[
			PEDIDOS_TABLE_KEY
		]!;
		expect(cfg.visible[0]).toBe('folio_interno');
		expect(cfg.visible).toEqual([...PEDIDOS_VENDEDORES_COLUMNAS]);
		expect(cfg.use_default_visibility).toBe(false);
	});

	test('el vendedor puede leer la configuración (models de su acceso) y Almacén no', async () => {
		const store = memory_store(base());
		await ensure_vista_pedidos_vendedores(store);
		const vend = await build_access(store, { _id: 'u-vend' });
		const alm = await build_access(store, { _id: 'u-alm' });
		expect(vend.models).toContain('ViewConfigPreset');
		expect(vend.permissions_by_model['ViewConfigPreset']).toEqual({
			allow_read: true,
			allow_create: false,
			allow_update: false,
			allow_delete: false,
		});
		expect(alm.models).not.toContain('ViewConfigPreset');
	});

	test('es idempotente: la segunda corrida no inserta nada', async () => {
		const store = memory_store(base());
		await ensure_vista_pedidos_vendedores(store);
		const second = await ensure_vista_pedidos_vendedores(store);
		expect(second).toEqual({ presets: [], rights: [] });
		expect(store.inserts).toHaveLength(2);
	});

	test('no pisa lo del cliente: preset editado, apagado o con otra configuración asignada al grupo', () => {
		const grupos_ = grupos();
		const propio = plan_vista_pedidos_vendedores({
			groups: grupos_,
			presets: [{ _id: 'p1', _ref: VISTA_PEDIDOS_VENDEDORES_REF, is_active: false }],
			rights: [],
		});
		expect(propio.preset).toBeNull();
		const ajeno = plan_vista_pedidos_vendedores({
			groups: grupos_,
			presets: [{ _id: 'p2', _ref: 'otra', assigned_user_group_ids: ['g-vend'] }],
			rights: [{ _id: 'r1', model_id: 'ViewConfigPreset', group_id: 'g-vend' }],
		});
		expect(ajeno).toEqual({ preset: null, right: null });
		const de_otro_grupo = plan_vista_pedidos_vendedores({
			groups: grupos_,
			presets: [{ _id: 'p3', _ref: 'otra', assigned_user_group_ids: ['g-alm'] }],
			rights: [],
		});
		expect(de_otro_grupo.preset?._ref).toBe(VISTA_PEDIDOS_VENDEDORES_REF);
	});

	test('sin grupo Vendedores o con la app de configuraciones sin instalar no hace nada', async () => {
		const sin_grupo = memory_store({ ...base(), 'user-group': [grupos()[1]!] });
		expect(await ensure_vista_pedidos_vendedores(sin_grupo)).toEqual({ presets: [], rights: [] });
		const sin_app = memory_store(base(), false);
		expect(await ensure_vista_pedidos_vendedores(sin_app)).toEqual({ presets: [], rights: [] });
		expect(sin_app.inserts).toHaveLength(0);
	});

	test('solo columnas reales de la lista de pedidos', async () => {
		const { project_list_docs } = await import('./list-projection.ts');
		const fila = Object.fromEntries(PEDIDOS_VENDEDORES_COLUMNAS.map((c) => [c, 'x']));
		const proyectado = project_list_docs('pedidos', [fila as ImperiumDoc])[0]!;
		for (const col of PEDIDOS_VENDEDORES_COLUMNAS) expect(Object.hasOwn(proyectado, col)).toBe(true);
	});
});
