import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { run_batch_import, variant_from_product_name } from './batch-import.ts';

const COLUMNS = ['codigo', 'familia', 'atributos_json', 'gtin', 'marca', 'peso_g', 'dimensiones_cm'];

function fake_store(opts: { columns?: string[]; existing?: Array<Record<string, unknown>> } = {}) {
	const columns = new Set(opts.columns ?? COLUMNS);
	const existing = opts.existing ?? [];
	return {
		field_refs: () => ({}),
		column_names: () => columns,
		find_id: async () => null,
		find_many: async (_r: string, o: { where: Record<string, unknown> }) => {
			const [[field, value]] = Object.entries(o.where);
			return { rows: existing.filter((row) => row[field] === value) };
		},
	};
}

async function run(
	rows: unknown[],
	opts: { resource?: string; derive?: boolean; columns?: string[]; existing?: Array<Record<string, unknown>> } = {},
) {
	const created: Array<Record<string, unknown>> = [];
	const updated: Array<[string, Record<string, unknown>]> = [];
	const result = (await run_batch_import({
		store: fake_store(opts) as never,
		resource: opts.resource ?? 'products',
		rows,
		match_field: null,
		derive_variant_from_name: opts.derive,
		persist_create: async (doc) => {
			created.push(doc);
			return { ...doc, _id: 'aaaaaaaaaaaaaaaaaaaaaaaa' };
		},
		persist_update: async (id, doc) => {
			updated.push([id, doc]);
			return { ...doc, _id: id };
		},
	})) as Record<string, any>;
	return { result, created, updated };
}

function products_columns(catalog_path: string) {
	const catalog = JSON.parse(readFileSync(catalog_path, 'utf8')) as {
		subjects: Array<{
			slug: string;
			modules: Array<{ resource: string; columns: Array<Record<string, string>> }>;
		}>;
	};
	const almacen = catalog.subjects.find((s) => s.slug === 'almacen');
	return almacen?.modules.find((m) => m.resource === 'products')?.columns ?? [];
}

describe('importación en lote: variante desde el nombre «<Grupo> talla <T>»', () => {
	test('variant_from_product_name separa familia y talla', () => {
		expect(variant_from_product_name('Sportoc Marino talla 16')).toEqual({ familia: 'Sportoc Marino', talla: '16' });
		expect(variant_from_product_name('Felpa Gris TALLA ch')).toEqual({ familia: 'Felpa Gris', talla: 'CH' });
		expect(variant_from_product_name('Pants Marino T. XG')).toEqual({ familia: 'Pants Marino', talla: 'XG' });
		expect(variant_from_product_name('Coca cola 600')).toBeNull();
		expect(variant_from_product_name('Felpa Gris 8')).toBeNull();
		expect(variant_from_product_name('talla 16')).toBeNull();
		expect(variant_from_product_name(null)).toBeNull();
	});

	test('una fila solo con nombre y código queda con familia y atributos_json.talla', async () => {
		const { created, result } = await run([{ codigo: 'SOM-16', name: 'Sportoc Marino talla 16' }]);
		expect(result.summary).toMatchObject({ created: 1, failed: 0 });
		expect(created[0]).toMatchObject({
			familia: 'Sportoc Marino',
			atributos_json: { talla: '16' },
		});
	});

	test('lo explícito gana y lo que ya trae atributos_json se conserva', async () => {
		const { created } = await run([
			{ codigo: 'FG-8', name: 'Felpa Gris talla 8', familia: 'Felpa Gris', atributos_json: { color: 'gris' } },
			{
				codigo: 'FG-M',
				name: 'Felpa Gris talla M',
				familia: 'Otra familia',
				atributos_json: { talla: 'CH', tela: 'felpa' },
			},
		]);
		expect(created[0]).toMatchObject({ familia: 'Felpa Gris', atributos_json: { color: 'gris', talla: '8' } });
		expect(created[1]).toMatchObject({
			familia: 'Otra familia',
			atributos_json: { talla: 'CH', tela: 'felpa' },
		});
	});

	test('atributos_json como texto JSON también recibe la talla derivada', async () => {
		const { created } = await run([{ codigo: 'FG-8', name: 'Felpa Gris talla 8', atributos_json: '{"color":"gris"}' }]);
		expect(created[0].atributos_json).toEqual({ color: 'gris', talla: '8' });
	});

	test('sin el patrón no se inventa familia ni talla', async () => {
		const { created } = await run([
			{ codigo: 'X-1', name: 'Coca cola 600' },
			{ codigo: 'X-2', name: 'Felpa Gris 8' },
		]);
		expect(created[0].familia).toBeUndefined();
		expect(created[0].atributos_json).toBeUndefined();
		expect(created[1].familia).toBeUndefined();
		expect(created[1].atributos_json).toBeUndefined();
	});

	test('también aplica al actualizar por código', async () => {
		const existing = [{ _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', codigo: 'SOM-16', name: 'Sportoc Marino talla 16' }];
		const { updated, result } = await run([{ codigo: 'SOM-16', name: 'Sportoc Marino talla 16' }], { existing });
		expect(result.summary).toMatchObject({ updated: 1, created: 0 });
		expect(updated[0][1]).toMatchObject({ familia: 'Sportoc Marino', atributos_json: { talla: '16' } });
	});

	test('con derive_variant_from_name=false no deriva', async () => {
		const { created } = await run([{ codigo: 'SOM-16', name: 'Sportoc Marino talla 16' }], { derive: false });
		expect(created[0].familia).toBeUndefined();
		expect(created[0].atributos_json).toBeUndefined();
	});

	test('sin las columnas en el catálogo no deriva ni falla', async () => {
		const { created, result } = await run([{ codigo: 'SOM-16', name: 'Sportoc Marino talla 16' }], {
			columns: ['codigo'],
		});
		expect(result.summary).toMatchObject({ created: 1, failed: 0 });
		expect(created[0].familia).toBeUndefined();
		expect(created[0].atributos_json).toBeUndefined();
	});

	test('otros recursos no reciben la variante aunque el nombre coincida', async () => {
		const { created } = await run([{ name: 'Sportoc Marino talla 16' }], { resource: 'contacto' });
		expect(created[0].familia).toBeUndefined();
		expect(created[0].atributos_json).toBeUndefined();
	});

	test('el catálogo de Almacén declara las seis columnas opcionales en products', () => {
		for (const relative of ['../../catalog.json', '../../../catalog.json']) {
			const columns = products_columns(join(import.meta.dir, relative));
			const by_name = new Map(columns.map((c) => [c.name, c]));
			expect(by_name.get('familia')).toMatchObject({ pg: 'text', crud: 'string' });
			expect(by_name.get('atributos_json')).toMatchObject({ pg: 'json', crud: 'json' });
			expect(by_name.get('gtin')).toMatchObject({ pg: 'text', crud: 'string' });
			expect(by_name.get('marca')).toMatchObject({ pg: 'text', crud: 'string' });
			expect(by_name.get('peso_g')).toMatchObject({ pg: 'real', crud: 'number' });
			expect(by_name.get('dimensiones_cm')).toMatchObject({ pg: 'json', crud: 'json' });
			for (const name of COLUMNS.slice(1)) expect(by_name.get(name)?.required).toBeUndefined();
		}
	});
});
