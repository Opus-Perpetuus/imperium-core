import { describe, expect, test } from 'bun:test';
import { handle_action } from './actions.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const PEDIDO = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const PRODUCTO = 'eeeeeeeeeeeeeeeeeeeeeeee';
const ACTOR = 'cccccccccccccccccccccccc';
const EMPLEADO = 'bbbbbbbbbbbbbbbbbbbbbbbb';

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]>): ImperiumStore {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) {
		data[key] = rows.map((row) => ({ ...row }));
	}
	return {
		data,
		has(resource: string) {
			return Object.hasOwn(data, resource);
		},
		async *scan(resource: string) {
			yield data[resource] ?? [];
		},
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(resource: string, where: Record<string, unknown>) {
			const rows = data[resource] ?? [];
			return (
				rows.find((row) => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null
			);
		},
		async update(resource: string, id: string, patch: Row) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			rows[index] = { ...rows[index], ...patch };
			return rows[index];
		},
	} as unknown as ImperiumStore;
}

function store_for(existencia: number) {
	return memory_store({
		pedidos: [
			{
				_id: PEDIDO,
				estado: 'por_surtir',
				is_active: true,
				articulos: [{ product: PRODUCTO, cantidad: 2 }],
			},
		],
		products: [
			{
				_id: PRODUCTO,
				name: 'Hilo demo',
				existencia,
				existenciaApartada: 0,
				is_active: true,
			},
		],
		'user-group': [
			{
				_id: 'ffffffffffffffffffffffff',
				_ref: 'user-group-surtidores',
				user_ids: [ACTOR],
			},
		],
		configuration: [
			{
				_id: '111111111111111111111111',
				_ref: 'configuration-inventory-allow-negative-stock',
				value: false,
			},
		],
	});
}

function post(store: ImperiumStore) {
	const req = new Request(`http://local/api/pedidos/${PEDIDO}/reclamar-surtir`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({}),
	});
	return handle_action(
		store,
		null as never,
		req,
		new URL(req.url),
		'pedidos',
		'reclamar_surtir',
		{ id: PEDIDO },
		{ _id: ACTOR, name: 'Prueba Surtidor', employee: EMPLEADO },
	);
}

describe('reclamar_surtir con existencia insuficiente', () => {
	test('sin existencia deja el pedido en surtiendo y no aparta nada', async () => {
		const store = store_for(0);
		const res = await post(store);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data[0].estado).toBe('surtiendo');
		expect(body.data[0].assigned_employee).toBe(EMPLEADO);
		const saved = await store.find_id('pedidos', PEDIDO);
		expect(saved?.estado).toBe('surtiendo');
		expect(String(saved?.assigned_employee)).toBe(EMPLEADO);
		const product = await store.find_id('products', PRODUCTO);
		expect(product?.existenciaApartada).toBe(0);
		expect(product?.existencia).toBe(0);
	});

	test('con existencia parcial aparta solo lo disponible', async () => {
		const store = store_for(1);
		const res = await post(store);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data[0].estado).toBe('surtiendo');
		const saved = await store.find_id('pedidos', PEDIDO);
		expect(saved?.estado).toBe('surtiendo');
		const product = await store.find_id('products', PRODUCTO);
		expect(product?.existenciaApartada).toBe(1);
		expect(product?.existencia).toBe(1);
	});
});
