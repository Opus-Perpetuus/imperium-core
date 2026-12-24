import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { register_manual_movement } from './inventory-manual-movement.ts';
import { ensure_system_locations, SYSTEM_LOCATION_REFS, system_location } from './system-locations.ts';

const PRODUCTO = '507f1f77bcf86cd799439013';

function memory_store(locations: ImperiumDoc[] = []) {
	const data: Record<string, ImperiumDoc[]> = {
		products: [{ _id: PRODUCTO, name: 'PRUEBA-MAPA-P1', codigo: 'P1', existencia: 0 }],
		'inventory-movement': [],
		'inventory-stock-quant': [],
		'inventory-internal-location': [...locations],
		configuration: [],
	};
	let seq = 100;
	const matches = (row: ImperiumDoc, where: Record<string, unknown>) =>
		Object.entries(where).every(([k, v]) => row[k] === v);
	const store = {
		data,
		has: (r: string) => Object.hasOwn(data, r),
		async find_id(r: string, id: string) {
			return (data[r] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(r: string, where: Record<string, unknown>) {
			return (data[r] ?? []).find((row) => matches(row, where)) ?? null;
		},
		async find_many(r: string, opts: { where?: Record<string, unknown>; take?: number }) {
			const rows = (data[r] ?? []).filter((row) => matches(row, opts.where ?? {}));
			return { rows: rows.slice(0, opts.take ?? rows.length), total: rows.length };
		},
		async *scan(r: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[r] ?? []).filter((row) => matches(row, opts.where ?? {}));
		},
		async insert(r: string, doc: ImperiumDoc) {
			const row = { ...doc, _id: String(++seq) };
			data[r].push(row);
			return row;
		},
		async update(r: string, id: string, patch: ImperiumDoc) {
			const row = (data[r] ?? []).find((x) => String(x._id) === String(id));
			if (row) Object.assign(row, patch);
			return row ?? null;
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, ImperiumDoc[]> };
}

describe('ubicaciones del sistema (#385)', () => {
	test('sin ubicaciones, la entrada manual crea el almacén general y llega ahí', async () => {
		const store = memory_store();
		const mov = await register_manual_movement(store, { tipo: 'entrada_manual', producto: PRODUCTO, cantidad: 10 });
		const almacen = store.data['inventory-internal-location'].find((l) => l._ref === SYSTEM_LOCATION_REFS.warehouse);
		expect(almacen).toMatchObject({ codigo: 'ALMACEN', tipo: 'almacen', is_system: true });
		expect(mov.ubicacion_destino).toBe(String(almacen?._id));
		expect(mov.ubicacion_destino_nombre).toBe('Almacén general');
		expect(store.data['inventory-stock-quant']).toHaveLength(1);
		expect(store.data['inventory-stock-quant'][0]).toMatchObject({ ubicacion: String(almacen?._id), cantidad: 10 });
	});

	test('usa la existente por _ref y no duplica', async () => {
		const store = memory_store([{ _id: 'w1', _ref: SYSTEM_LOCATION_REFS.warehouse, name: 'Bodega', codigo: 'ALMACEN', tipo: 'almacen' }]);
		const loc = await system_location(store, SYSTEM_LOCATION_REFS.warehouse);
		expect(loc?._id).toBe('w1');
		expect(store.data['inventory-internal-location']).toHaveLength(1);
	});

	test('adopta una ubicación dada de alta a mano con el mismo código', async () => {
		const store = memory_store([{ _id: 'c1', name: 'Clientes', codigo: 'CLIENTE', tipo: 'cliente' }]);
		const loc = await system_location(store, SYSTEM_LOCATION_REFS.customer);
		expect(loc?._id).toBe('c1');
		expect(store.data['inventory-internal-location']).toHaveLength(1);
	});

	test('ensure_system_locations siembra las 7 una sola vez', async () => {
		const store = memory_store();
		expect(await ensure_system_locations(store)).toHaveLength(7);
		expect(await ensure_system_locations(store)).toHaveLength(0);
		const cliente = store.data['inventory-internal-location'].find((l) => l._ref === SYSTEM_LOCATION_REFS.customer);
		expect(cliente).toMatchObject({ codigo: 'CLIENTE', tipo: 'cliente', is_system: true });
		const transito_maq = store.data['inventory-internal-location'].find(
			(l) => l._ref === SYSTEM_LOCATION_REFS.maquila_in_transit,
		);
		expect(transito_maq).toMatchObject({ codigo: 'TRANSITO-MAQ', permite_almacenaje: true, is_system: true });
	});
});
