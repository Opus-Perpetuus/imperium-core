import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import {
	ensure_maquila_maquilador_access,
	GROUP_REF_MAQUILADOR,
	MAQUILADOR_ACCESS_RIGHTS,
} from './maquila-maquilador-acceso-seed.ts';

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

describe('permisos del grupo Maquilador', () => {
	test('siembra grupo y derechos', async () => {
		const store = memory_store({
			'user-group': [],
			'access-rights': [],
			'menu-management': [{ _id: 'm-maq', _ref: 'maquila-root', name: 'Maquila' }],
		});
		const result = await ensure_maquila_maquilador_access(store);
		expect(result.group).toEqual([GROUP_REF_MAQUILADOR]);
		expect(result.rights).toEqual(MAQUILADOR_ACCESS_RIGHTS.map((row) => row._ref));
		const abono = store.data['access-rights'].find((row) => row._ref === 'maquilador-access-rights-maquila-abono');
		expect(abono).toMatchObject({
			group_id: GROUP_REF_MAQUILADOR,
			model_id: 'MaquilaAbono',
			allow_create: true,
			allow_update: true,
		});
	});

	test('es idempotente', async () => {
		const store = memory_store({ 'user-group': [], 'access-rights': [], 'menu-management': [] });
		await ensure_maquila_maquilador_access(store);
		const second = await ensure_maquila_maquilador_access(store);
		expect(second.group).toEqual([]);
		expect(second.rights).toEqual([]);
	});
});