import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import {
	GLOBAL_SEARCH_DEADLINE_MS,
	global_search_resource,
	record_label,
	record_snippet,
	run_global_search,
} from './global-search.ts';

const H = (n: number) => n.toString(16).padStart(24, '0');

const RESOURCES: Record<string, string> = {
	Contacto: 'contacto',
	Pedidos: 'pedidos',
	Products: 'products',
	Messages: 'messages',
	DocumentChangeHistory: 'document-change-history',
};

const DATA: Record<string, ImperiumDoc[]> = {
	contacto: [
		{ _id: H(1), name: 'Ferretería Zapotlanejo', search_field: 'ferreteria zapotlanejo jalisco', vendedor: 'v1' },
		{ _id: H(2), name: 'Abarrotes Zapotlanejo', search_field: 'abarrotes zapotlanejo', vendedor: 'v2' },
	],
	pedidos: [{ _id: H(3), folio: 'P-0042', search_field: 'P-0042 Ferretería Zapotlanejo' }],
	products: [{ _id: H(4), name: 'Tornillo', search_field: 'tornillo' }],
	messages: [{ _id: H(5), name: 'Zapotlanejo privado', search_field: 'zapotlanejo' }],
};

function fake_store(opts: { delay_ms?: Record<string, number> } = {}) {
	const calls: Array<{ resource: string; take?: number; mongo_match?: unknown }> = [];
	const store = {
		has: (resource: string) => resource in DATA || resource === 'document-change-history',
		resource_for_model: (model: string) => RESOURCES[model] ?? null,
		is_resource_installed: () => true,
		available_mongoose_models: () => Object.keys(RESOURCES).map((model_name) => ({ model_name, collection: '' })),
		find_many: async (
			resource: string,
			o: { q?: string; take?: number; mongo_match?: Record<string, unknown> | null } = {},
		) => {
			calls.push({ resource, take: o.take, mongo_match: o.mongo_match });
			const wait = opts.delay_ms?.[resource] ?? 0;
			if (wait) await new Promise((r) => setTimeout(r, wait));
			const q = String(o.q ?? '').toLowerCase();
			let rows = (DATA[resource] ?? []).filter((doc) => String(doc.search_field).toLowerCase().includes(q));
			const vendedor = (o.mongo_match as { vendedor?: string } | null)?.vendedor;
			if (vendedor) rows = rows.filter((doc) => doc.vendedor === vendedor);
			return { rows: rows.slice(0, o.take ?? 100), total: rows.length };
		},
	};
	return { store, calls };
}

const all_access = { can_read: async () => true, scope: async () => null };

describe('buscador global del menú (#395)', () => {
	test('agrupa por modelo en el orden del menú y regresa id, nombre y fragmento', async () => {
		const { store } = fake_store();
		const res = await run_global_search(store as never, { q: 'zapotlanejo', models: 'Pedidos,Contacto,Products' }, all_access);
		expect(res.grupos.map((g) => g.model)).toEqual(['Pedidos', 'Contacto']);
		expect(res.grupos[0]!.items[0]).toEqual({
			id: H(3),
			name: 'P-0042',
			snippet: 'P-0042 Ferretería Zapotlanejo',
		});
		expect(res.grupos[1]!.items).toHaveLength(2);
		expect(res.parcial).toBe(false);
	});

	test('sin permiso de lectura el modelo no se consulta y sus registros no aparecen', async () => {
		const { store, calls } = fake_store();
		const res = await run_global_search(
			store as never,
			{ q: 'zapotlanejo', models: 'Pedidos,Contacto' },
			{ can_read: async (resource) => resource !== 'contacto', scope: async () => null },
		);
		expect(res.grupos.map((g) => g.resource)).toEqual(['pedidos']);
		expect(res.omitidos_sin_permiso).toBe(1);
		expect(calls.some((c) => c.resource === 'contacto')).toBe(false);
	});

	test('aplica las reglas de registro del usuario (el vendedor solo ve sus clientes)', async () => {
		const { store, calls } = fake_store();
		const res = await run_global_search(
			store as never,
			{ q: 'zapotlanejo', models: 'Contacto' },
			{ can_read: async () => true, scope: async (r) => (r === 'contacto' ? { vendedor: 'v2' } : null) },
		);
		expect(res.grupos[0]!.items.map((i) => i.id)).toEqual([H(2)]);
		expect(calls[0]!.mongo_match).toEqual({ vendedor: 'v2' });
	});

	test('nunca busca en el chat ni en bitácoras técnicas, aunque se pidan', async () => {
		const { store, calls } = fake_store();
		const res = await run_global_search(store as never, { q: 'zapotlanejo' }, all_access);
		expect(res.grupos.some((g) => g.resource === 'messages')).toBe(false);
		expect(calls.some((c) => c.resource === 'messages' || c.resource === 'document-change-history')).toBe(false);
		expect(global_search_resource(store as never, 'Messages')).toBeNull();
	});

	test('límite por modelo (máx. 20) y término mínimo de 2 letras', async () => {
		const { store, calls } = fake_store();
		await run_global_search(store as never, { q: 'zapotlanejo', models: 'Contacto', limite: '999' }, all_access);
		expect(calls[0]!.take).toBe(20);
		const corto = await run_global_search(store as never, { q: 'z', models: 'Contacto' }, all_access);
		expect(corto.grupos).toEqual([]);
		expect(calls).toHaveLength(1);
	});

	test('plazo total: un modelo lento no detiene la respuesta y se marca parcial', async () => {
		const { store } = fake_store({ delay_ms: { contacto: GLOBAL_SEARCH_DEADLINE_MS + 1500 } });
		const t0 = Date.now();
		const res = await run_global_search(store as never, { q: 'zapotlanejo', models: 'Contacto,Pedidos' }, all_access);
		expect(Date.now() - t0).toBeLessThan(GLOBAL_SEARCH_DEADLINE_MS + 1000);
		expect(res.parcial).toBe(true);
		expect(res.grupos.map((g) => g.resource)).toEqual(['pedidos']);
	});

	test('etiqueta y fragmento genéricos', () => {
		expect(record_label({ _id: H(9), payload: { folio: 'F-1' } })).toBe('F-1');
		expect(record_label({ _id: H(9) })).toBe(H(9));
		expect(record_snippet({ search_field: 'cliente MARÍA de Zapotlanejo Jalisco' }, 'maria')).toContain('MARÍA');
		expect(record_snippet({ search_field: 'nada' }, 'otro')).toBe('');
	});
});
