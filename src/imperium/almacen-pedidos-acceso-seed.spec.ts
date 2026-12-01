import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
	DOMAIN_ALMACEN_HASTA_SURTIDO,
	DOMAIN_ALMACEN_POR_SURTIR,
	ensure_almacen_pedidos_access,
} from './almacen-pedidos-acceso-seed.ts';
import { assert_http_access, build_access } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import { record_rule_lookup_keys, record_rule_scope_from_access } from './record-rules.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc;

const MODEL_RESOURCES: Record<string, string> = {
	Pedidos: 'pedidos',
	PedidosSurtir: 'pedidos-surtir',
};

function memory_store(seed: Record<string, Row[]> = {}) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	const inserts: Array<{ resource: string; doc: Row }> = [];
	const updates: Array<{ resource: string; id: string; patch: Row }> = [];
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
			return MODEL_RESOURCES[model] ?? null;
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
	};
	return store as unknown as ImperiumStore & {
		data: Record<string, Row[]>;
		inserts: Array<{ resource: string; doc: Row }>;
		updates: Array<{ resource: string; id: string; patch: Row }>;
	};
}

const regla_pedidos_almacen = (domain: string): Row => ({
	_id: 'rr-almacen',
	_ref: 'pedidos-record-rule-almacen-tablero',
	model_id: 'Pedidos',
	group_id: 'user-group-almacen',
	domain,
	allow_read: true,
	is_active: true,
});

const regla_sin_ref = (domain: string): Row => {
	const row = regla_pedidos_almacen(domain);
	delete row._ref;
	return row;
};

const otras_reglas = (): Row[] => [
	{
		_id: 'rr-surtidores',
		_ref: 'pedidos-record-rule-surtidores-tablero',
		model_id: 'Pedidos',
		group_id: 'user-group-surtidores',
		domain: DOMAIN_ALMACEN_POR_SURTIR,
		allow_read: true,
		is_active: true,
	},
	{
		_id: 'rr-logistica',
		_ref: 'pedidos-record-rule-logistica-empaque',
		model_id: 'Pedidos',
		group_id: 'user-group-logistica',
		domain: JSON.stringify({ estado: 'surtido' }),
		allow_read: true,
		is_active: true,
	},
];

const derecho_pedidos_almacen = (): Row => ({
	_id: 'ar-pedidos-almacen',
	_ref: 'pedidos-access-rights-almacen',
	model_id: 'Pedidos',
	group_id: 'user-group-almacen',
	allow_read: true,
	allow_update: true,
	is_active: true,
});

describe('permisos de pedidos del grupo Almacén', () => {
	test('inserta lo que falta y amplía el domain viejo a surtido', async () => {
		const store = memory_store({
			'access-rights': [],
			'record-rules': [regla_pedidos_almacen(DOMAIN_ALMACEN_POR_SURTIR)],
		});
		const result = await ensure_almacen_pedidos_access(store);
		expect(result).toEqual({
			rights: ['pedidos-surtir-access-rights-almacen'],
			rules: ['pedidos-surtir-record-rule-almacen-tablero'],
			patched: ['pedidos-record-rule-almacen-tablero'],
		});
		expect(store.data['access-rights'][0]).toMatchObject({
			model_id: 'PedidosSurtir',
			group_id: 'user-group-almacen',
			allow_read: true,
			allow_create: false,
			allow_update: false,
			allow_delete: false,
		});
		const surtir = store.data['record-rules'].find(
			(row) => row._ref === 'pedidos-surtir-record-rule-almacen-tablero',
		);
		expect(surtir).toMatchObject({
			model_id: 'PedidosSurtir',
			group_id: 'user-group-almacen',
			domain: DOMAIN_ALMACEN_POR_SURTIR,
			allow_read: true,
			allow_update: false,
		});
		const pedidos = store.data['record-rules'].find((row) => row._id === 'rr-almacen');
		expect(pedidos?.domain).toBe(DOMAIN_ALMACEN_HASTA_SURTIDO);
		expect(String(pedidos?.domain)).not.toContain('enviado');
	});

	test('la segunda corrida no cambia nada', async () => {
		const store = memory_store({
			'access-rights': [],
			'record-rules': [regla_pedidos_almacen(DOMAIN_ALMACEN_POR_SURTIR)],
		});
		await ensure_almacen_pedidos_access(store);
		store.inserts.length = 0;
		store.updates.length = 0;
		const second = await ensure_almacen_pedidos_access(store);
		expect(second).toEqual({ rights: [], rules: [], patched: [] });
		expect(store.inserts).toHaveLength(0);
		expect(store.updates).toHaveLength(0);
	});

	test('no pisa un domain personalizado', async () => {
		const personalizado = JSON.stringify({ estado: { $in: ['por_surtir'] } });
		const store = memory_store({
			'access-rights': [],
			'record-rules': [regla_pedidos_almacen(personalizado)],
		});
		const result = await ensure_almacen_pedidos_access(store);
		expect(result.patched).toEqual([]);
		expect(store.data['record-rules'][0]?.domain).toBe(personalizado);
	});

	test('no inserta la regla de Pedidos si no existe', async () => {
		const store = memory_store({ 'access-rights': [], 'record-rules': [] });
		const result = await ensure_almacen_pedidos_access(store);
		expect(result.patched).toEqual([]);
		expect(
			store.data['record-rules'].some((row) => row._ref === 'pedidos-record-rule-almacen-tablero'),
		).toBe(false);
	});

	test('no toca ningún otro grupo', async () => {
		const store = memory_store({
			'access-rights': [],
			'record-rules': [regla_pedidos_almacen(DOMAIN_ALMACEN_POR_SURTIR), ...otras_reglas()],
		});
		await ensure_almacen_pedidos_access(store);
		for (const { doc } of store.inserts) expect(doc.group_id).toBe('user-group-almacen');
		expect(store.updates.map((row) => row.id)).toEqual(['rr-almacen']);
		const ajenas = store.data['record-rules'].filter((row) =>
			['rr-surtidores', 'rr-logistica'].includes(String(row._id)),
		);
		expect(ajenas).toEqual(otras_reglas());
	});

	test('reconoce la regla de Pedidos sin _ref por modelo, grupo y domain default', async () => {
		const sin_ref = regla_sin_ref(DOMAIN_ALMACEN_POR_SURTIR);
		const store = memory_store({ 'access-rights': [], 'record-rules': [sin_ref] });
		const result = await ensure_almacen_pedidos_access(store);
		expect(result.patched).toEqual(['pedidos-record-rule-almacen-tablero']);
		expect(store.updates.map((row) => row.id)).toEqual(['rr-almacen']);
		expect(store.data['record-rules'].find((row) => row._id === 'rr-almacen')?.domain).toBe(
			DOMAIN_ALMACEN_HASTA_SURTIDO,
		);
	});

	test('sin _ref no toca la misma forma de otro grupo', async () => {
		const sin_ref = regla_sin_ref(DOMAIN_ALMACEN_POR_SURTIR);
		const ajena = { ...sin_ref, group_id: 'user-group-surtidores' };
		const store = memory_store({ 'access-rights': [], 'record-rules': [ajena] });
		const result = await ensure_almacen_pedidos_access(store);
		expect(result.patched).toEqual([]);
		expect(store.updates).toHaveLength(0);
		expect(store.data['record-rules'][0]).toEqual(ajena);
	});

	test('sin _ref no pisa un domain personalizado', async () => {
		const personalizado = JSON.stringify({ estado: { $in: ['por_surtir'] } });
		const sin_ref = regla_sin_ref(personalizado);
		const store = memory_store({ 'access-rights': [], 'record-rules': [sin_ref] });
		const result = await ensure_almacen_pedidos_access(store);
		expect(result.patched).toEqual([]);
		expect(store.updates).toHaveLength(0);
		expect(store.data['record-rules'][0]?.domain).toBe(personalizado);
	});

	test('sin _ref la segunda corrida no cambia nada', async () => {
		const sin_ref = regla_sin_ref(DOMAIN_ALMACEN_POR_SURTIR);
		const store = memory_store({ 'access-rights': [], 'record-rules': [sin_ref] });
		await ensure_almacen_pedidos_access(store);
		store.inserts.length = 0;
		store.updates.length = 0;
		const second = await ensure_almacen_pedidos_access(store);
		expect(second).toEqual({ rights: [], rules: [], patched: [] });
		expect(store.inserts).toHaveLength(0);
		expect(store.updates).toHaveLength(0);
	});

	test('Almacén abre /pedidos-surtir acotado y lee pedidos surtidos', async () => {
		const almacen = { _id: 'u-almacen', _ref: 'user-almacen' };
		const store = memory_store({
			'user-group': [
				{ _id: 'g-almacen', _ref: 'user-group-almacen', name: 'Almacén', user_ids: ['u-almacen'] },
			],
			'access-rights': [derecho_pedidos_almacen()],
			'record-rules': [regla_pedidos_almacen(DOMAIN_ALMACEN_POR_SURTIR)],
		});
		await expect(assert_http_access(store, almacen, 'pedidos-surtir', 'GET')).rejects.toThrow(
			/ninguno de tus grupos \(Almacén\)/,
		);
		await ensure_almacen_pedidos_access(store);
		await assert_http_access(store, almacen, 'pedidos-surtir', 'GET');
		await expect(assert_http_access(store, almacen, 'pedidos-surtir', 'PUT')).rejects.toThrow();
		const access = await build_access(store, almacen);
		const scope = (resource: string) =>
			record_rule_scope_from_access(access, almacen, record_rule_lookup_keys(resource), 'allow_read').match;
		expect(scope('pedidos-surtir')).toEqual({ estado: { $in: ['por_surtir', 'surtiendo'] } });
		expect(scope('pedidos')).toEqual({ estado: { $in: ['por_surtir', 'surtiendo', 'surtido'] } });
	});

	test('configuration-seed-sync llama esta siembra sin tumbar el resto', () => {
		const src = readFileSync(new URL('./configuration-seed-sync.ts', import.meta.url), 'utf8');
		const traslado = src.indexOf('await ensure_almacen_traslado_access(store)');
		const pedidos = src.indexOf('await ensure_almacen_pedidos_access(store)');
		const subjects = src.indexOf('await ensure_installed_subject_menus(');
		expect(pedidos).toBeGreaterThan(traslado);
		expect(subjects).toBeGreaterThan(pedidos);
		expect(src.slice(pedidos - 80, subjects)).toContain('try {');
		expect(src).toContain('No se pudieron sembrar los permisos de pedidos de Almacén');
	});
});
