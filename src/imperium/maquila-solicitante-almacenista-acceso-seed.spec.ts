import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import {
	ensure_maquila_almacenista_access,
	ensure_maquila_solicitante_access,
	GROUP_REF_ALMACENISTA,
	GROUP_REF_SOLICITANTE,
	ALMACENISTA_ACCESS_RIGHTS,
	SOLICITANTE_ACCESS_RIGHTS,
} from './maquila-solicitante-almacenista-acceso-seed.ts';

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

const MENU = [{ _id: 'm-maq', _ref: 'maquila-root', name: 'Maquila' }];

describe('permisos Solicitante y Almacenista', () => {
	test('siembran ambos grupos', async () => {
		const store = memory_store({ 'user-group': [], 'access-rights': [], 'menu-management': MENU });
		const sol = await ensure_maquila_solicitante_access(store);
		const alm = await ensure_maquila_almacenista_access(store);
		expect(sol.group).toEqual([GROUP_REF_SOLICITANTE]);
		expect(alm.group).toEqual([GROUP_REF_ALMACENISTA]);
		expect(sol.rights).toHaveLength(SOLICITANTE_ACCESS_RIGHTS.length);
		expect(alm.rights).toHaveLength(ALMACENISTA_ACCESS_RIGHTS.length);
		const mov = store.data['access-rights'].find((row) => row._ref === 'maquila-almacenista-access-rights-inventory-movement');
		expect(mov).toMatchObject({ allow_create: true, group_id: GROUP_REF_ALMACENISTA });
	});

	test('son idempotentes', async () => {
		const store = memory_store({ 'user-group': [], 'access-rights': [], 'menu-management': [] });
		await ensure_maquila_solicitante_access(store);
		await ensure_maquila_almacenista_access(store);
		expect((await ensure_maquila_solicitante_access(store)).rights).toEqual([]);
		expect((await ensure_maquila_almacenista_access(store)).rights).toEqual([]);
	});
});