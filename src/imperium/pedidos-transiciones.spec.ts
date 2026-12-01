import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { after_delivery_package_mutate } from './delivery-package-flow.ts';
import type { ImperiumDoc } from './envelope.ts';
import { assert_state_transition_allowed } from './group-access.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc;

const PEDIDO = '507f1f77bcf86cd799439011';
const BULTO = '507f1f77bcf86cd799439012';

const GRUPOS = {
	Vendedores: 'user-group-vendedores',
	Ventas: 'user-group-ventas',
	Almacén: 'user-group-almacen',
	Surtidores: 'user-group-surtidores',
	Logística: 'user-group-logistica',
	Choferes: 'user-group-choferes',
} as const;

type Actor = keyof typeof GRUPOS | 'sin grupos' | 'admin semilla';

const ACTORES: Actor[] = [...(Object.keys(GRUPOS) as Actor[]), 'sin grupos', 'admin semilla'];

function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	const matches = (row: Row, where?: Record<string, unknown>) =>
		!where || Object.entries(where).every(([key, value]) => row[key] === value);
	const store = {
		data,
		has(resource: string) {
			return Object.hasOwn(data, resource);
		},
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_many(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			const rows = (data[resource] ?? []).filter((row) => matches(row, opts.where));
			return { rows, total: rows.length };
		},
		async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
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

function store_con_grupos() {
	return memory_store({
		'user-group': Object.entries(GRUPOS).map(([nombre, ref]) => ({
			_id: `g-${ref}`,
			_ref: ref,
			name: nombre,
			user_ids: [`u-${ref}`],
		})),
	});
}

function actor_de(actor: Actor): Row {
	if (actor === 'admin semilla') return { _id: 'u-admin', _ref: 'user-menu-management-0' };
	if (actor === 'sin grupos') return { _id: 'u-sin-grupos' };
	return { _id: `u-${GRUPOS[actor]}` };
}

const MATRIZ: Array<{ transicion: string; permitidos: Actor[] }> = [
	{ transicion: 'confirmado->por_surtir', permitidos: ['Ventas', 'admin semilla'] },
	{ transicion: 'por_surtir->surtiendo', permitidos: ['Almacén', 'Surtidores', 'admin semilla'] },
	{ transicion: 'surtiendo->surtido', permitidos: ['Almacén', 'Surtidores', 'admin semilla'] },
	{ transicion: 'por_surtir->surtido', permitidos: ['Almacén', 'Surtidores', 'admin semilla'] },
	{ transicion: 'surtido->enviado', permitidos: ['Almacén', 'Logística', 'admin semilla'] },
	{ transicion: 'surtido->cancelado', permitidos: ACTORES },
	{ transicion: 'enviado->surtido', permitidos: ACTORES },
	{ transicion: 'borrador->confirmado', permitidos: ACTORES },
];

describe('matriz de transiciones de pedido por grupo', () => {
	for (const { transicion, permitidos } of MATRIZ) {
		const [previo, siguiente] = transicion.split('->');
		for (const actor of ACTORES) {
			const permitido = permitidos.includes(actor);
			test(`${transicion}: ${actor} ${permitido ? 'puede' : 'no puede'}`, async () => {
				const intento = assert_state_transition_allowed(
					store_con_grupos(),
					actor_de(actor),
					previo,
					siguiente,
				);
				if (permitido) await expect(intento).resolves.toBeUndefined();
				else await expect(intento).rejects.toThrow(`de "${previo}" a "${siguiente}"`);
			});
		}
	}
});

describe('cambios de estado que no pasan por la matriz', () => {
	test('los bultos entregados pasan el pedido a enviado sin sesión ni grupo', async () => {
		const store = memory_store({
			pedidos: [{ _id: PEDIDO, estado: 'surtido', articulos: [] }],
			'delivery-package': [
				{ _id: BULTO, pedido: PEDIDO, estado: 'entregado', pedido_total_bultos: 1 },
			],
		});
		await expect(
			assert_state_transition_allowed(store, null, 'surtido', 'enviado'),
		).rejects.toThrow();
		await after_delivery_package_mutate(store, PEDIDO);
		expect(store.data.pedidos[0]?.estado).toBe('enviado');
	});

	test('sync_order_state_from_packages escribe el estado con store.update, sin el hook', () => {
		const src = readFileSync(new URL('./delivery-package-flow.ts', import.meta.url), 'utf8');
		const start = src.indexOf('async function sync_order_state_from_packages(');
		const end = src.indexOf('\n}\n', start);
		const body = src.slice(start, end);
		expect(start).toBeGreaterThan(-1);
		expect(body).toContain("store.update('pedidos', pedido_id, { estado: next_state })");
		expect(body).not.toContain('assert_state_transition_allowed');
		expect(body).not.toContain('prepare_pedido_update');
	});

	test('PUT /batch actualiza con store.update, sin prepare_pedido_update', () => {
		const src = readFileSync(new URL('./crud.ts', import.meta.url), 'utf8');
		const start = src.indexOf("if (method === 'PUT' && segs[0] === 'batch' && segs.length === 1)");
		const end = src.indexOf("\n\tif (method === 'GET'", start);
		const body = src.slice(start, end);
		expect(start).toBeGreaterThan(-1);
		expect(body).toContain('persist_update: async (id, doc) =>');
		expect(body).toContain('store.update(');
		expect(body).not.toContain('prepare_pedido_update');
		expect(body).not.toContain('assert_state_transition_allowed');
	});
});
