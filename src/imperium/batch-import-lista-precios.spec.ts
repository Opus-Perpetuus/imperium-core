import { describe, expect, test } from 'bun:test';
import { run_batch_import } from './batch-import.ts';

const A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const C = 'cccccccccccccccccccccccc';
const INACT = 'dddddddddddddddddddddddd';
const TWIN = 'ffffffffffffffffffffffff';
const LIST = '111111111111111111111111';

type Product = { _id: string; codigo: string; is_active?: boolean; name?: string };
type Line = { product: string; precio: number; nota?: string };
type Lista = {
	_id: string;
	name: string;
	iva: number;
	description: string;
	product: Line[] | string;
};

type Seed = { lista: Lista; products: Product[]; fail_code?: string };

function memory(seed: Seed) {
	const lista = structuredClone(seed.lista);
	const products = structuredClone(seed.products);
	const writes: Array<Record<string, unknown>> = [];
	const store = {
		field_refs: () => ({}),
		column_names: () => new Set(['codigo', 'name', 'email', 'product', 'iva']),
		find_id: async (resource: string, id: string) => {
			if (resource === 'lista-de-precios') return lista._id === id ? lista : null;
			return products.find((row) => row._id === id) ?? null;
		},
		find_many: async (
			resource: string,
			opts: {
				where?: Record<string, unknown>;
				mongo_match?: { codigo?: { $regex: string; $options?: string } };
				include_inactive?: boolean;
				take?: number;
			},
		) => {
			if (resource !== 'products') return { rows: [], total: 0 };
			if (seed.fail_code !== undefined && JSON.stringify(opts).includes(seed.fail_code)) {
				throw new Error('se cayó la consulta');
			}
			const loose = opts.mongo_match?.codigo;
			const pattern = loose ? new RegExp(loose.$regex, loose.$options) : null;
			let rows = products.filter((row) => (pattern ? pattern.test(row.codigo) : row.codigo === opts.where?.codigo));
			if (!opts.include_inactive) rows = rows.filter((row) => row.is_active !== false);
			if (opts.take) rows = rows.slice(0, opts.take);
			return { rows, total: rows.length };
		},
	};
	return {
		lista,
		products,
		writes,
		store,
		persist_update: async (id: string, doc: Record<string, unknown>) => {
			writes.push(structuredClone(doc));
			if (lista._id !== id) return null;
			Object.assign(lista, doc);
			return lista;
		},
		persist_create: async (doc: Record<string, unknown>) => {
			writes.push({ create: doc });
			return { ...doc, _id: 'nuevoooooooooooooooooo' };
		},
	};
}

const base_lista = (): Lista => ({
	_id: LIST,
	name: 'LOCAL',
	iva: 16,
	description: 'no tocar',
	product: [
		{ product: A, precio: 10, nota: 'queda' },
		{ product: B, precio: 20 },
	],
});

const base_products = (): Product[] => [
	{ _id: A, codigo: '100', is_active: true, name: 'Activo' },
	{ _id: TWIN, codigo: '100', is_active: false, name: 'Gemelo' },
	{ _id: B, codigo: '200', is_active: true },
	{ _id: C, codigo: '300', is_active: true },
	{ _id: INACT, codigo: '400', is_active: false },
	{ _id: '222222222222222222222222', codigo: '1262', is_active: true },
];

async function run(
	rows: unknown[],
	opts: {
		dry_run?: boolean;
		lista_id?: string | null;
		resource?: string;
		seed?: Seed;
		row_numbers?: unknown[];
	} = {},
) {
	const mem = memory(opts.seed ?? { lista: base_lista(), products: base_products() });
	const result = (await run_batch_import({
		store: mem.store as never,
		resource: opts.resource ?? 'lista-de-precios',
		rows,
		match_field: null,
		lista_id: opts.lista_id === undefined ? LIST : opts.lista_id,
		dry_run: opts.dry_run,
		row_numbers: opts.row_numbers,
		persist_create: mem.persist_create,
		persist_update: mem.persist_update,
	})) as Record<string, any>;
	return { result, mem };
}

function reasons(result: Record<string, any>) {
	return result.errors.map((row: any) => [row.row, row.errors[0]]);
}

describe('importación de listas de precios desde Excel plano', () => {
	test('fusiona: actualiza, agrega y conserva; iva y name no cambian', async () => {
		const { result, mem } = await run([
			{ codigo: '100', precio: 15 },
			{ codigo: '300', precio: 8 },
			{ codigo: '999', precio: 1 },
		]);
		expect(result.summary).toMatchObject({ updated: 1, created: 1, skipped: 1, unchanged: 0 });
		expect(result.summary.updated + result.summary.created + result.summary.skipped + result.summary.unchanged).toBe(3);
		const lines = mem.lista.product as Line[];
		expect(lines.map((line) => [line.product, line.precio, line.nota])).toEqual([
			[A, 15, 'queda'],
			[B, 20, undefined],
			[C, 8, undefined],
		]);
		expect(mem.lista.iva).toBe(16);
		expect(mem.lista.name).toBe('LOCAL');
		expect(mem.lista.description).toBe('no tocar');
		expect(Object.keys(mem.writes[0] ?? {})).toEqual(['product']);
		expect(reasons(result)).toEqual([[4, 'código inexistente']]);
	});

	test('omite con motivo y el código repetido lo gana la última fila', async () => {
		const { result, mem } = await run([
			{ codigo: '100', precio: 11 },
			{ codigo: '', precio: 5 },
			{ precio: 5 },
			{ codigo: '100', precio: 0 },
			{ codigo: '200', precio: '' },
			{ codigo: '200', precio: -3 },
			{ codigo: '300', precio: 'abc' },
			{ codigo: '400', precio: 9 },
			{ codigo: '500', precio: 4 },
			{ codigo: '100', precio: 19 },
		]);
		expect(reasons(result)).toEqual([
			[2, 'código repetido'],
			[3, 'código vacío'],
			[4, 'código vacío'],
			[5, 'precio 0'],
			[6, 'precio vacío'],
			[7, 'precio negativo'],
			[8, 'precio no numérico'],
			[9, 'producto inactivo'],
			[10, 'código inexistente'],
		]);
		expect(result.summary).toMatchObject({ updated: 1, created: 0, skipped: 9, unchanged: 0 });
		expect(result.summary.updated + result.summary.created + result.summary.skipped + result.summary.unchanged).toBe(10);
		const lines = mem.lista.product as Line[];
		expect(lines.find((line) => line.product === A)?.precio).toBe(19);
		expect(lines.find((line) => line.product === B)?.precio).toBe(20);
		expect(result.success.find((row: any) => row.row === 11)?.operation).toBe('update');
	});

	test('si la última repetición es inválida, no aplica la anterior', async () => {
		const { result, mem } = await run([
			{ codigo: '100', precio: 15 },
			{ codigo: '100', precio: 0 },
		]);
		expect(reasons(result)).toEqual([
			[2, 'código repetido'],
			[3, 'precio 0'],
		]);
		expect((mem.lista.product as Line[])[0]?.precio).toBe(10);
		expect(mem.writes).toEqual([]);
	});

	test('prefiere el producto activo y normaliza 1,262', async () => {
		const { result, mem } = await run([
			{ codigo: '1,262', precio: 4 },
			{ codigo: 1262.0, precio: '1,262.50' },
			{ Codigo: '100', Precio: 12 },
		]);
		expect(reasons(result)).toEqual([[2, 'código repetido']]);
		expect(result.summary).toMatchObject({ updated: 1, created: 1, skipped: 1, unchanged: 0 });
		const lines = mem.lista.product as Line[];
		expect(lines.find((line) => line.product === '222222222222222222222222')?.precio).toBe(1262.5);
		expect(lines.find((line) => line.product === A)?.precio).toBe(12);
		expect(lines.some((line) => line.product === TWIN)).toBe(false);
	});

	test('dos activos con el mismo código se omiten', async () => {
		const { result } = await run([{ codigo: '100', precio: 3 }], {
			seed: {
				lista: base_lista(),
				products: [
					{ _id: A, codigo: '100', is_active: true },
					{ _id: C, codigo: '100', is_active: true },
				],
			},
		});
		expect(reasons(result)).toEqual([[2, 'varios productos activos con el mismo código']]);
	});

	test('el activo guardado con espacios o minúsculas gana al inactivo exacto', async () => {
		const J_OLD = '333333333333333333333333';
		const J_NEW = '444444444444444444444444';
		const K = '555555555555555555555555';
		const { result, mem } = await run(
			[
				{ codigo: 'J862', precio: 7 },
				{ codigo: ' k-1.5 ', precio: 3 },
			],
			{
				seed: {
					lista: base_lista(),
					products: [
						{ _id: J_OLD, codigo: 'J862', is_active: false },
						{ _id: J_NEW, codigo: 'j862 ', is_active: true },
						{ _id: K, codigo: 'K-1.5' },
					],
				},
			},
		);
		expect(result.errors).toEqual([]);
		const lines = mem.lista.product as Line[];
		expect(lines.find((line) => line.product === J_NEW)?.precio).toBe(7);
		expect(lines.find((line) => line.product === K)?.precio).toBe(3);
		expect(lines.some((line) => line.product === J_OLD)).toBe(false);
	});

	test('el código en minúsculas no casa con otro que solo se parece', async () => {
		const { result } = await run([{ codigo: '1.0x', precio: 2 }], {
			seed: { lista: base_lista(), products: [{ _id: C, codigo: '100x', is_active: true }] },
		});
		expect(reasons(result)).toEqual([[2, 'código inexistente']]);
	});

	test('una fila inactiva entre válidas se omite con fila, código y motivo; las demás se aplican', async () => {
		const { result, mem } = await run(
			[
				{ codigo: '100', precio: 15 },
				{ codigo: '400', precio: 9 },
				{ codigo: '300', precio: 8 },
			],
			{ row_numbers: [2, 4, 5] },
		);
		expect(result.errors).toEqual([
			{ row: 4, code: '400', data: { codigo: '400', precio: 9 }, errors: ['producto inactivo'] },
		]);
		expect(result.success.map((row: any) => [row.row, row.operation])).toEqual([
			[2, 'update'],
			[5, 'create'],
		]);
		expect(result.summary).toMatchObject({ updated: 1, created: 1, skipped: 1, successful: 2 });
		const lines = mem.lista.product as Line[];
		expect(lines.find((line) => line.product === A)?.precio).toBe(15);
		expect(lines.find((line) => line.product === C)?.precio).toBe(8);
		expect(mem.writes).toHaveLength(1);
	});

	test('fila de Excel: sin números del cliente, el primer dato es la fila 2; uno inválido cae al respaldo', async () => {
		const sin = await run([{ codigo: '999', precio: 1 }]);
		expect(reasons(sin.result)).toEqual([[2, 'código inexistente']]);
		const con = await run(
			[
				{ codigo: '999', precio: 1 },
				{ codigo: '998', precio: 1 },
			],
			{ row_numbers: [93, 'x'] },
		);
		expect(reasons(con.result)).toEqual([
			[93, 'código inexistente'],
			[3, 'código inexistente'],
		]);
	});

	test('una excepción en una fila se reporta en esa fila y no tumba el lote', async () => {
		const { result, mem } = await run(
			[
				{ codigo: '300', precio: 8 },
				{ codigo: 'ROTO', precio: 2 },
				{ codigo: '100', precio: 15 },
			],
			{ seed: { lista: base_lista(), products: base_products(), fail_code: 'ROTO' } },
		);
		expect(result.errors).toEqual([
			{
				row: 3,
				code: 'ROTO',
				data: { codigo: 'ROTO', precio: 2 },
				errors: ['error inesperado: se cayó la consulta'],
			},
		]);
		expect(result.summary).toMatchObject({ updated: 1, created: 1, skipped: 1 });
		expect(mem.writes).toHaveLength(1);
	});

	test('el mismo precio cuenta como sin cambio y no escribe', async () => {
		const { result, mem } = await run([{ codigo: '100', precio: 10 }]);
		expect(result.summary).toMatchObject({ updated: 0, created: 0, skipped: 0, unchanged: 1 });
		expect(mem.writes).toEqual([]);
		expect((mem.lista.product as Line[])[0]?.precio).toBe(10);
	});

	test('la simulación no escribe y da los mismos conteos que la real', async () => {
		const rows = [
			{ codigo: '100', precio: 15 },
			{ codigo: '300', precio: 8 },
			{ codigo: '200', precio: 20 },
			{ codigo: '400', precio: 1 },
			{ codigo: '1,262', precio: '32.87' },
		];
		const dry = await run(rows, { dry_run: true });
		const real = await run(rows);
		expect(dry.mem.writes).toEqual([]);
		expect(dry.mem.lista.product).toEqual(base_lista().product);
		expect(dry.mem.lista.iva).toBe(16);
		expect(dry.result.dry_run).toBe(true);
		expect(dry.result.price_list).toBe(true);
		expect(dry.result.summary).toEqual(real.result.summary);
		expect(dry.result.errors).toEqual(real.result.errors);
		expect(dry.result.success.map((row: any) => [row.row, row.operation])).toEqual(
			real.result.success.map((row: any) => [row.row, row.operation]),
		);
		expect(real.mem.writes).toHaveLength(1);
		expect(real.result.dry_run).toBeUndefined();
		const again = await run(rows, { seed: { lista: real.mem.lista, products: real.mem.products } });
		expect(again.result.summary.updated).toBe(0);
		expect(again.result.summary.created).toBe(0);
		expect(again.mem.writes).toEqual([]);
	});

	test('acepta el arreglo product serializado y no crea productos', async () => {
		const { result, mem } = await run([{ codigo: '300', precio: 7 }], {
			seed: {
				lista: { ...base_lista(), product: JSON.stringify(base_lista().product) },
				products: base_products(),
			},
		});
		expect(result.summary.created).toBe(1);
		expect(mem.products).toHaveLength(base_products().length);
		expect(Array.isArray(mem.lista.product)).toBe(true);
	});

	test('sin lista elegida no corre', async () => {
		await expect(run([{ codigo: '100', precio: 1 }], { lista_id: null })).rejects.toThrow(
			'Elige una lista de precios.',
		);
		await expect(run([{ codigo: '100', precio: 1 }], { lista_id: '000000000000000000000099' })).rejects.toThrow(
			'No se encontró la lista de precios.',
		);
	});

	test('otros recursos siguen una fila por registro', async () => {
		const { result, mem } = await run(
			[{ codigo: '1,262', precio: 10, name: 'Ana' }],
			{ resource: 'contacto', lista_id: LIST },
		);
		expect(result.price_list).toBeUndefined();
		expect(result.summary).toMatchObject({ created: 1, updated: 0 });
		expect(result.summary.skipped).toBeUndefined();
		expect(mem.lista.iva).toBe(16);
		expect(mem.lista.product).toEqual(base_lista().product);
		expect(mem.writes[0]).toMatchObject({ create: { name: 'Ana', codigo: '1262' } });
	});
});
