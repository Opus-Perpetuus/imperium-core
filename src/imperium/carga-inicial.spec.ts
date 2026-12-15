import { describe, expect, test } from 'bun:test';
import { run_batch_import } from './batch-import.ts';
import { importar_carga_inicial } from './carga-inicial.ts';
import {
	hojas_carga_inicial,
	parsear_carga_inicial,
	serializar_carga_inicial,
} from './carga-inicial-plantilla.ts';
import type { ImperiumDoc } from './envelope.ts';

describe('carga inicial (A6)', () => {
	test('familia y atributos solo si el esquema ya tiene la columna', () => {
		const sin = hojas_carga_inicial();
		expect(sin[0]?.columnas).toEqual(['codigo', 'name', 'descripcion', 'unidad']);
		expect(sin[0]?.filas[0]).not.toHaveProperty('familia');
		const con = hojas_carga_inicial({
			products: new Set(['familia', 'atributos_json', 'codigo']),
		});
		expect(con[0]?.columnas).toEqual([
			'codigo',
			'name',
			'descripcion',
			'unidad',
			'familia',
			'atributos_json',
		]);
		expect(con[0]?.filas[0]).toMatchObject({ familia: 'Demo', atributos_json: 'talla=M' });
		expect(con[1]?.filas[0]).toMatchObject({ codigo: 'DEMO-BOD', sucursal: 'Centro', tipo: 'almacen' });
		expect(con[2]?.filas.map((fila) => fila.ubicacion_codigo)).toEqual([
			'DEMO-BOD',
			'DEMO-PISO',
			'DEMO-BOD',
		]);
		expect(con[3]?.filas[0]).toMatchObject({
			producto_codigo: 'DEMO-F1-CAM',
			almacen_codigo: 'DEMO-BOD',
			minimo: 2,
			maximo: 20,
		});
	});

	test('el archivo de ejemplo, importado dos veces, no duplica', async () => {
		const hojas = parsear_carga_inicial(serializar_carga_inicial(hojas_carga_inicial({
			products: new Set(['familia', 'atributos_json']),
		})));
		expect(hojas[0]?.filas[0]).toMatchObject({ familia: 'Demo', atributos_json: 'talla=M' });
		expect(hojas[1]?.filas[0]?.permite_almacenaje).toBe(true);

		const tablas = new Map<string, ImperiumDoc[]>();
		let seq = 0;
		const store = {
			field_refs: () => ({}),
			column_names: (resource: string) =>
				new Set(hojas.find((hoja) => hoja.recurso === resource)?.columnas ?? []),
			find_id: async (resource: string, id: string) =>
				(tablas.get(resource) ?? []).find((row) => row._id === id) ?? null,
			find_many: async (resource: string, opts: { where?: Record<string, unknown>; take?: number }) => {
				const where = opts.where ?? {};
				const rows = (tablas.get(resource) ?? []).filter((row) =>
					Object.entries(where).every(([campo, valor]) => row[campo] === valor),
				);
				return { rows: rows.slice(0, opts.take ?? rows.length) };
			},
		};
		const persist_create = async (resource: string, doc: ImperiumDoc) => {
			seq += 1;
			const row = { ...doc, _id: seq.toString(16).padStart(24, '0') };
			const tabla = tablas.get(resource) ?? [];
			tabla.push(row);
			tablas.set(resource, tabla);
			return row;
		};
		const persist_update = async (resource: string, id: string, doc: ImperiumDoc) => {
			const row = (tablas.get(resource) ?? []).find((item) => item._id === id);
			if (!row) return null;
			Object.assign(row, doc, { _id: id });
			return row;
		};

		const primera = await importar_carga_inicial({
			store: store as never,
			hojas,
			persist_create,
			persist_update,
		});
		const conteos = () =>
			Object.fromEntries([...tablas.entries()].map(([recurso, filas]) => [recurso, filas.length]));
		const tras_primera = conteos();
		for (const hoja of primera.hojas) {
			expect(hoja.summary.failed).toBe(0);
			expect(hoja.summary.created).toBe(hojas.find((item) => item.recurso === hoja.recurso)?.filas.length);
			expect(hoja.summary.updated).toBe(0);
		}
		expect(tras_primera).toEqual({
			products: 2,
			'inventory-internal-location': 2,
			'inventory-stock-quant': 3,
			'inventory-stock-level': 3,
		});
		expect(tablas.get('products')?.[0]).toMatchObject({ codigo: 'DEMO-F1-CAM', familia: 'Demo' });
		expect(tablas.get('inventory-internal-location')?.[0]).toMatchObject({
			codigo: 'DEMO-BOD',
			sucursal: 'Centro',
			permite_almacenaje: true,
		});

		const previa = await importar_carga_inicial({
			store: store as never,
			hojas,
			dry_run: true,
			persist_create,
			persist_update,
		});
		expect(conteos()).toEqual(tras_primera);
		for (const hoja of previa.hojas) {
			expect(hoja.summary).toMatchObject({ created: 0, failed: 0 });
			expect(hoja.summary.updated).toBe(hojas.find((item) => item.recurso === hoja.recurso)?.filas.length);
		}

		const segunda = await importar_carga_inicial({
			store: store as never,
			hojas,
			persist_create,
			persist_update,
		});
		expect(conteos()).toEqual(tras_primera);
		for (const hoja of segunda.hojas) {
			expect(hoja.summary).toMatchObject({ created: 0, failed: 0 });
			expect(hoja.summary.updated).toBe(hojas.find((item) => item.recurso === hoja.recurso)?.filas.length);
		}
		const camisas = (tablas.get('inventory-stock-quant') ?? []).filter(
			(row) => row.producto_codigo === 'DEMO-F1-CAM',
		);
		expect(camisas).toHaveLength(2);
		expect(camisas.map((row) => Number(row.cantidad)).sort((a, b) => a - b)).toEqual([4, 12]);
	});

	test('un almacén con SI en permite_almacenaje actualiza por código y guarda el booleano', async () => {
		const existing = [
			{
				_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
				codigo: 'DEMO-BOD',
				name: 'Bodega demo',
				permite_almacenaje: false,
			},
		];
		const store = {
			field_refs: () => ({}),
			column_names: () => new Set(['codigo', 'name', 'tipo', 'sucursal', 'permite_almacenaje']),
			find_id: async () => null,
			find_many: async (_resource: string, opts: { where: Record<string, unknown> }) => ({
				rows: existing.filter((row) =>
					Object.entries(opts.where).every(
						([campo, valor]) => (row as Record<string, unknown>)[campo] === valor,
					),
				),
			}),
		};
		const updated: ImperiumDoc[] = [];
		const result = (await run_batch_import({
			store: store as never,
			resource: 'inventory-internal-location',
			rows: [{ codigo: 'DEMO-BOD', name: 'Bodega demo', sucursal: 'Centro', permite_almacenaje: 'SI' }],
			match_field: null,
			persist_create: async (doc) => ({ ...doc, _id: 'nuevo' }),
			persist_update: async (id, doc) => {
				updated.push({ ...doc, _id: id });
				return { ...doc, _id: id };
			},
		})) as { summary: { created: number; updated: number } };
		expect(result.summary).toMatchObject({ created: 0, updated: 1 });
		expect(updated[0]).toMatchObject({
			_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
			sucursal: 'Centro',
			permite_almacenaje: true,
		});
	});
});
