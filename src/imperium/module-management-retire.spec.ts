import { describe, expect, test } from 'bun:test';
import type { ImperiumStore } from './store.ts';
import {
	flatten_legacy_row,
	legacy_module_id_map,
	retire_module_management_table,
} from './module-management-retire.ts';

/** Base falsa: una tabla `module_management` con una llave foránea que la apunta. */
function fake_sql() {
	const state = { exists: true, queries: [] as string[] };
	const sql = {
		async unsafe(query: string) {
			state.queries.push(query);
			if (query.includes('pg_constraint')) {
				return state.exists ? [{ schema: 'cfg', table: 'configuration', name: 'fk_module' }] : [];
			}
			if (query.includes("c.relname = 'module_management'")) return state.exists ? [{ schema: 'cfg' }] : [];
			if (query.includes('to_jsonb(t)')) {
				return [
					{ row: { id: 'mm1', payload: { model_id: 'Contacto', name: 'Contactos', is_enable: true } } },
					{ row: { id: 'mm2', payload: { model_id: '', name: 'Sin modelo' } } },
				];
			}
			if (query.startsWith('DROP TABLE')) state.exists = false;
			return [];
		},
	};
	return { sql: sql as unknown as Bun.SQL, state };
}

function fake_store() {
	const data: Record<string, Array<Record<string, unknown>>> = {
		configuration: [
			{ _id: 'c1', module_id: 'mm1' },
			{ _id: 'c2', module_id: 'Contacto' },
		],
		reports: [{ _id: 'r1', related_model: 'mm1' }],
	};
	const updates: Array<[string, string, Record<string, unknown>]> = [];
	const store = {
		subjects: [],
		has: () => true,
		is_resource_installed: () => true,
		async *scan(resource: string) {
			yield data[resource] ?? [];
		},
		async update(resource: string, id: string, patch: Record<string, unknown>) {
			updates.push([resource, id, patch]);
			const row = data[resource]?.find((doc) => doc._id === id);
			if (row) Object.assign(row, patch);
			return row;
		},
	};
	return { store: store as unknown as ImperiumStore, updates, data };
}

describe('retiro de module_management (PR #838)', () => {
	test('la fila vieja se aplana y solo los ids con model_id se reescriben', () => {
		const row = flatten_legacy_row({ id: 'mm1', ref: 'module-management-0', payload: { model_id: 'Contacto' } });
		expect(row).toMatchObject({ _id: 'mm1', _ref: 'module-management-0', model_id: 'Contacto' });
		expect([...legacy_module_id_map([row, { _id: 'mm2', model_id: '' }])]).toEqual([['mm1', 'Contacto']]);
	});

	test('reescribe referencias, quita la llave foránea y borra solo la tabla, sin CASCADE', async () => {
		const { sql, state } = fake_sql();
		const { store, updates, data } = fake_store();
		const result = await retire_module_management_table(store, sql);
		expect(result).toEqual({ dropped: ['cfg'], installs: 0, refs: 2 });
		expect(updates).toEqual([
			['configuration', 'c1', { module_id: 'Contacto' }],
			['reports', 'r1', { related_model: 'Contacto' }],
		]);
		expect(data.configuration?.[1]).toEqual({ _id: 'c2', module_id: 'Contacto' });
		expect(state.queries).toContain('ALTER TABLE "cfg"."configuration" DROP CONSTRAINT IF EXISTS "fk_module"');
		const drops = state.queries.filter((query) => query.startsWith('DROP TABLE'));
		expect(drops).toEqual(['DROP TABLE IF EXISTS "cfg".module_management']);
		expect(state.queries.some((query) => /CASCADE/i.test(query))).toBe(false);
		// El borrado va al final: las referencias ya se movieron.
		const last_read = state.queries.findLastIndex((query) => query.includes('to_jsonb(t)'));
		expect(state.queries.indexOf(drops[0]!)).toBeGreaterThan(last_read);
	});

	test('es idempotente: sin tabla no lee ni escribe nada', async () => {
		const { sql, state } = fake_sql();
		const { store, updates } = fake_store();
		await retire_module_management_table(store, sql);
		const before = updates.length;
		state.queries.length = 0;
		const again = await retire_module_management_table(store, sql);
		expect(again).toEqual({ dropped: [], installs: 0, refs: 0 });
		expect(updates.length).toBe(before);
		expect(state.queries.length).toBe(1);
	});

	test('si falla una reescritura no borra la tabla (el próximo arranque reintenta)', async () => {
		const { sql, state } = fake_sql();
		const { store } = fake_store();
		(store as unknown as { update: () => Promise<never> }).update = async () => {
			throw new Error('sin conexión');
		};
		await expect(retire_module_management_table(store, sql)).rejects.toThrow('sin conexión');
		expect(state.exists).toBe(true);
		expect(state.queries.some((query) => query.startsWith('DROP TABLE'))).toBe(false);
	});
});
