import { describe, expect, test } from 'bun:test';
import { run_batch_import } from './batch-import.ts';

const CONTACTO = 'dddddddddddddddddddddddd';
const BOOLS = [
	'esCliente',
	'esProveedor',
	'facturacion_dividida_habilitada',
	'facturacion_requiere_autorizacion_cobranza',
];

const contactos = [{ _id: CONTACTO, name: 'Cliente Uno' }];

function store(resource_bools: string[] = BOOLS) {
	return {
		field_refs: () => ({}),
		column_names: () => new Set(['name', ...resource_bools]),
		bool_cols: () => new Set(resource_bools),
		has: () => true,
		is_resource_installed: () => true,
		resource_for_model: () => null,
		find_id: async (_resource: string, id: string) => contactos.find((row) => row._id === id) ?? null,
		find_many: async (resource: string, opts: { where?: Record<string, unknown> }) => {
			if (resource !== 'contacto') return { rows: [] };
			const where = opts.where ?? {};
			const rows = contactos.filter((row) =>
				Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value),
			);
			return { rows };
		},
	};
}

async function import_rows(
	rows: Record<string, unknown>[],
	opts: { dry_run?: boolean; resource?: string; bools?: string[] } = {},
) {
	const created: Record<string, unknown>[] = [];
	const updated: Record<string, unknown>[] = [];
	const result = (await run_batch_import({
		store: store(opts.bools) as never,
		resource: opts.resource ?? 'contacto',
		rows,
		match_field: null,
		dry_run: opts.dry_run,
		persist_create: async (doc) => {
			created.push(doc);
			return { ...doc, _id: 'eeeeeeeeeeeeeeeeeeeeeeee' };
		},
		persist_update: async (id, doc) => {
			updated.push(doc);
			return { ...doc, _id: id };
		},
	})) as Record<string, any>;
	return { result, created, updated };
}

describe('importación: booleanos del catálogo', () => {
	test('alta y actualización de contacto aceptan VERDADERO, FALSO, true, 1 y sí', async () => {
		const { updated, created, result } = await import_rows([
			{
				name: 'Cliente Uno',
				esCliente: 'VERDADERO',
				esProveedor: 'FALSO',
				facturacion_dividida_habilitada: 'sí',
			},
			{
				name: 'Cliente Nuevo',
				esCliente: true,
				esProveedor: 1,
				facturacion_requiere_autorizacion_cobranza: 'SI',
			},
		]);
		expect(result.errors).toEqual([]);
		expect(result.summary).toMatchObject({ created: 1, updated: 1, failed: 0 });
		expect(updated[0]).toMatchObject({
			esCliente: true,
			esProveedor: false,
			facturacion_dividida_habilitada: true,
		});
		expect(created[0]).toMatchObject({
			esCliente: true,
			esProveedor: true,
			facturacion_requiere_autorizacion_cobranza: true,
		});
	});

	test('una celda vacía no escribe el booleano', async () => {
		const { updated } = await import_rows([
			{ name: 'Cliente Uno', esCliente: '', esProveedor: '   ' },
		]);
		expect(updated[0]!.esCliente).toBeUndefined();
		expect(updated[0]!.esProveedor).toBeUndefined();
	});

	test('un valor que no es booleano sale en la simulación y no se guarda', async () => {
		const { result, created, updated } = await import_rows(
			[
				{ name: 'Cliente Uno', esCliente: 'VERDADERO' },
				{ name: 'Cliente Nuevo', esCliente: 'quizá' },
			],
			{ dry_run: true },
		);
		expect(created).toEqual([]);
		expect(updated).toEqual([]);
		expect(result.success.map((row: { operation: string }) => row.operation)).toEqual(['update']);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0].row).toBe(2);
		expect(result.errors[0].errors[0]).toContain('esCliente');
		expect(result.errors[0].errors[0]).toContain('quizá');
		expect(result.summary).toMatchObject({ updated: 1, created: 0, failed: 1 });
		expect(result.message).toContain('actualizan');
	});

	test('cualquier columna pg boolean del recurso se convierte, no solo contacto', async () => {
		const { created } = await import_rows(
			[{ name: 'Ubicación', permite_entrada: 'VERDADERO' }],
			{ resource: 'inventory-internal-location', bools: ['permite_entrada'] },
		);
		expect(created[0]!.permite_entrada).toBe(true);
	});
});
