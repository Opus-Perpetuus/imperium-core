import { describe, expect, test } from 'bun:test';
import extra_routes from './extra-routes.json';
import type { ImperiumDoc } from './envelope.ts';
import { build_stock_matrix, stock_matrix } from './inventory-stock-matrix.ts';
import type { ImperiumStore } from './store.ts';

const GEN = 'gen00000000000000000001';
const CEN = 'cen00000000000000000001';
const CEN_A1 = 'cen00000000000000000002';
const CEN_A2 = 'cen00000000000000000003';
const CEN_TRA = 'cen00000000000000000004';
const RUTA = 'rut00000000000000000001';
const NORTE = 'nor00000000000000000001';
const ENCAMINO = 'tra00000000000000000001';
const P1 = 'p1000000000000000000001';
const P2 = 'p2000000000000000000001';
const P3 = 'p3000000000000000000001';

const locations = new Map<string, ImperiumDoc>(
	[
		{ _id: GEN, _ref: 'inventory-internal-location-warehouse', codigo: 'GEN', name: 'Almacén general', tipo: 'almacen' },
		{ _id: CEN, codigo: 'CEN', name: 'Almacén Centro', tipo: 'almacen', sucursal: 'suc-1' },
		{ _id: CEN_A1, codigo: 'CEN-A1', name: 'Anaquel 1', tipo: 'almacen', parent: CEN },
		{ _id: CEN_A2, codigo: 'CEN-A2', name: 'Anaquel 2', tipo: 'ubicacion', parent: CEN_A1 },
		{ _id: CEN_TRA, codigo: 'CEN-TRA', name: 'Tránsito Centro', tipo: 'transito', parent: CEN },
		{ _id: RUTA, codigo: 'RUT', name: 'Camioneta ruta 1', tipo: 'almacen' },
		{ _id: NORTE, codigo: 'NOR', name: 'Almacén Norte', tipo: 'almacen', sucursal: 'suc-2' },
		{ _id: ENCAMINO, codigo: 'EN-CAMINO', name: 'En camino', tipo: 'transito' },
	].map((row) => [String(row._id), row]),
);

const products = new Map<string, ImperiumDoc>(
	[
		{ _id: P1, name: 'Tornillo', codigo: 'T-1' },
		{ _id: P2, name: 'Cable', codigo: 'C-1', familia: 'Eléctricos' },
		{ _id: P3, name: 'Foco', codigo: 'F-1' },
	].map((row) => [String(row._id), row]),
);

const quants: ImperiumDoc[] = [
	{ producto: P1, ubicacion: CEN_A1, cantidad: 10, cantidad_apartada: 2, cantidad_disponible: 8 },
	{ producto: { _id: P1 }, ubicacion: CEN_A2, cantidad: 5, cantidad_apartada: 0 },
	{ producto: P1, ubicacion: CEN_TRA, cantidad: 3, cantidad_apartada: 0, cantidad_disponible: 3 },
	{ producto: P1, ubicacion: GEN, cantidad: 7, cantidad_apartada: 1, cantidad_disponible: 6 },
	{ producto: P2, ubicacion: RUTA, cantidad: 4, cantidad_apartada: 1, cantidad_disponible: 3 },
	{ producto: P2, ubicacion: ENCAMINO, cantidad: 6, cantidad_apartada: 0, cantidad_disponible: 6 },
	{ producto: P3, ubicacion: CEN_A1, cantidad: 99, cantidad_apartada: 0, is_active: false },
	{ producto: P3, ubicacion: NORTE, cantidad: 2, cantidad_apartada: 0, cantidad_disponible: 2 },
];

const vendedores = new Set([RUTA]);
const build = (filters = {}) => build_stock_matrix(quants, products, locations, filters, vendedores);

describe('matriz de existencias por almacén', () => {
	test('agrupa sububicaciones bajo su almacén y suma disponible, apartado y tránsito', () => {
		const m = build();
		const por_clave = new Map(m.filas.map((r) => [`${r.producto_codigo}@${r.almacen_codigo}`, r]));
		expect(por_clave.get('T-1@CEN')).toMatchObject({ cantidad: 18, disponible: 16, apartado: 2, en_transito: 3 });
		expect(por_clave.get('T-1@GEN')).toMatchObject({ cantidad: 7, disponible: 6, apartado: 1, en_transito: 0 });
		expect(por_clave.get('C-1@RUT')).toMatchObject({ cantidad: 4, disponible: 3, apartado: 1, en_transito: 0 });
		expect(por_clave.get('C-1@EN-CAMINO')).toMatchObject({ cantidad: 6, disponible: 6, apartado: 0, en_transito: 6 });
		expect(por_clave.get('F-1@NOR')).toMatchObject({ cantidad: 2, disponible: 2, apartado: 0 });
		expect(m.productos).toBe(3);
		expect(m.almacenes_total).toBe(5);
		expect(m.almacenes.map((a) => a.almacen_codigo)).toEqual(['CEN', 'EN-CAMINO', 'GEN', 'NOR', 'RUT']);
		expect(m.totales).toEqual({ cantidad: 37, disponible: 33, apartado: 4, en_transito: 9 });
	});

	test('coincide con la suma de existencias por ubicación (quants activos)', () => {
		const m = build();
		const suma_quants = quants
			.filter((q) => q.is_active !== false)
			.reduce((s, q) => s + Number(q.cantidad ?? 0), 0);
		expect(m.totales.cantidad).toBe(suma_quants);
		expect(m.filas.every((r) => r.en_almacen_canal === null && r.publicado_por_cuenta === null)).toBe(true);
	});

	test('filtra por producto (id, código o nombre), familia si el producto la trae y almacén', () => {
		expect(build({ producto: P1 }).filas.map((r) => r.almacen_codigo)).toEqual(['CEN', 'GEN']);
		expect(build({ producto: 't-1' }).productos).toBe(1);
		expect(build({ producto: 'tornillo' }).productos).toBe(1);
		expect(build({ producto: 'nada-que-ver' }).filas).toEqual([]);
		expect(build({ familia: 'eléctricos' }).filas.map((r) => r.producto_codigo)).toEqual(['C-1', 'C-1']);
		expect(build({ familia: 'Eléctricos' }).filas[0]).toMatchObject({ familia: 'Eléctricos' });
		expect(build({ familia: 'inexistente' }).filas).toEqual([]);
		expect(build({ almacen: CEN }).filas).toHaveLength(1);
		expect(build({ almacen: CEN }).filas[0]).toMatchObject({ producto_codigo: 'T-1', cantidad: 18 });
	});

	test('lee quants, productos, ubicaciones y almacenes de vendedor; la ruta GET está declarada', async () => {
		const store = {
			has: () => true,
			async *scan(resource: string) {
				if (resource === 'products') yield [...products.values()];
				else if (resource === 'inventory-internal-location') yield [...locations.values()];
				else if (resource === 'user') yield [{ almacen: RUTA }];
				else yield quants;
			},
		} as unknown as ImperiumStore;
		const m = await stock_matrix(store);
		expect(m.totales.cantidad).toBe(37);
		expect(m.filas.find((r) => r.almacen_codigo === 'RUT')).toMatchObject({ cantidad: 4 });
		expect(
			(extra_routes as Array<Record<string, string>>).some(
				(e) =>
					e.resource === 'inventory-stock-quant' &&
					e.method === 'get' &&
					e.path === '/matriz-almacenes' &&
					e.action === 'read_stock_matrix',
			),
		).toBe(true);
	});
});
