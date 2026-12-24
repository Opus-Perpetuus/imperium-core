import { describe, expect, test } from 'bun:test';
import { run_batch_import } from './batch-import.ts';

const ANA = 'a2b87e140bc946fc8ebf19e1';
const LUIS = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const RUTA = 'cccccccccccccccccccccccc';
const CONTACTO = 'dddddddddddddddddddddddd';

const users = [
	{ _id: ANA, name: 'Ana López' },
	{ _id: LUIS, name: 'Luis Pérez' },
];
const routes = [{ _id: RUTA, name: 'Centro' }];
const contactos = [{ _id: CONTACTO, name: 'Cliente Uno' }];

function tables_for(extra_users: Array<{ _id: string; name: string }> = users) {
	return {
		user: extra_users,
		'delivery-route': routes,
		contacto: contactos,
	} as Record<string, Array<{ _id: string; name: string }>>;
}

function store(extra_users?: Array<{ _id: string; name: string }>) {
	const tables = tables_for(extra_users);
	return {
		field_refs: () => ({ listaDePrecios: 'ListaDePrecios' }),
		column_names: () => new Set(['name', 'usuariosAsignados', 'rutas', 'codigo']),
		has: (resource: string) => resource in tables,
		is_resource_installed: () => true,
		resource_for_model: (model: string) =>
			model === 'User' ? 'user' : model === 'DeliveryRoute' ? 'delivery-route' : null,
		find_id: async (resource: string, id: string) =>
			tables[resource]?.find((row) => row._id === id) ?? null,
		find_many: async (resource: string, opts: { where?: Record<string, unknown> }) => {
			const where = opts.where ?? {};
			const rows = (tables[resource] ?? []).filter((row) =>
				Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value),
			);
			return { rows: rows.slice(0, 2) };
		},
	};
}

async function import_rows(
	rows: Record<string, unknown>[],
	opts: { dry_run?: boolean; users?: Array<{ _id: string; name: string }>; resource?: string } = {},
) {
	const created: Record<string, unknown>[] = [];
	const updated: Record<string, unknown>[] = [];
	const result = (await run_batch_import({
		store: store(opts.users) as never,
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

describe('importación de listas de ids en contacto', () => {
	test('un id suelto, una lista JSON y una lista separada por comas quedan como JSON', async () => {
		const { updated, created } = await import_rows([
			{ name: 'Cliente Uno', usuariosAsignados: ANA },
			{ name: 'Nuevo JSON', usuariosAsignados: `["${ANA}"]` },
			{ name: 'Nuevo comas', usuariosAsignados: `${ANA}, ${LUIS}` },
		]);
		expect(updated[0]!.usuariosAsignados).toBe(`["${ANA}"]`);
		expect(created.map((doc) => doc.usuariosAsignados)).toEqual([
			`["${ANA}"]`,
			`["${ANA}","${LUIS}"]`,
		]);
	});

	test('un nombre de usuario y la columna *_name* se resuelven al id', async () => {
		const { created, result } = await import_rows([
			{ name: 'Por nombre', usuariosAsignados: 'Ana López, Luis Pérez' },
			{ name: 'Por helper', usuariosAsignados: ANA, 'usuariosAsignados_name*': 'Luis Pérez' },
		]);
		expect(created[0]!.usuariosAsignados).toBe(`["${ANA}","${LUIS}"]`);
		expect(created[1]!.usuariosAsignados).toBe(`["${LUIS}"]`);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0].row).toBe(2);
		expect(result.warnings[0].warnings[0]).toContain('usuariosAsignados_name*');
		expect(result.summary).toMatchObject({ created: 2, failed: 0 });
	});

	test('un usuario que no existe sale en la simulación y no se guarda', async () => {
		const { result, created, updated } = await import_rows(
			[
				{ name: 'Cliente Uno', usuariosAsignados: 'Nadie' },
				{ name: 'Otro', usuariosAsignados: 'ffffffffffffffffffffffff' },
			],
			{ dry_run: true },
		);
		expect(created).toEqual([]);
		expect(updated).toEqual([]);
		expect(result.success).toEqual([]);
		expect(result.errors.map((row: { errors: string[] }) => row.errors[0])).toEqual([
			expect.stringContaining("nombre 'Nadie'"),
			expect.stringContaining("ID 'ffffffffffffffffffffffff'"),
		]);
		expect(result.summary).toMatchObject({ failed: 2, created: 0, updated: 0 });
		expect(result.message).toContain('con errores');
	});

	test('dos usuarios con el mismo nombre y un nombre con otra capitalización son error', async () => {
		const { result } = await import_rows(
			[{ name: 'Doble', usuariosAsignados: 'Ana López' }, { name: 'Caso', usuariosAsignados: 'ana lópez' }],
			{
				dry_run: true,
				users: [
					{ _id: ANA, name: 'Ana López' },
					{ _id: LUIS, name: 'Ana López' },
				],
			},
		);
		expect(result.errors[0].errors[0]).toContain('múltiples registros');
		expect(result.errors[1].errors[0]).toContain('ana lópez');
	});

	test('una celda vacía con la columna presente limpia; si la columna no viene, no se toca', async () => {
		const { updated } = await import_rows([
			{ name: 'Cliente Uno', usuariosAsignados: '' },
			{ name: 'Cliente Uno', usuariosAsignados: null },
			{ name: 'Cliente Uno', usuariosAsignados: '   ' },
			{ name: 'Cliente Uno', codigo: 'C-1' },
			{ name: 'Cliente Uno', usuariosAsignados: ANA, 'usuariosAsignados_name*': '' },
		]);
		expect(updated.slice(0, 3).map((doc) => doc.usuariosAsignados)).toEqual(['[]', '[]', '[]']);
		expect(updated[3]!.usuariosAsignados).toBeUndefined();
		expect(updated[4]!.usuariosAsignados).toBe(`["${ANA}"]`);
	});

	test('rutas acepta id o nombre de delivery-route; un nombre desconocido es error', async () => {
		const { created, result } = await import_rows([
			{ name: 'Con ruta', rutas: 'Centro' },
			{ name: 'Con id', rutas: RUTA },
			{ name: 'Mala', rutas: 'Sin zona' },
		]);
		expect(created.map((doc) => doc.rutas)).toEqual([`["${RUTA}"]`, `["${RUTA}"]`]);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0].errors[0]).toContain('Sin zona');
		expect(result.summary).toMatchObject({ created: 2, failed: 1 });
	});

	test('una celda vacía de rutas limpia solo esa lista', async () => {
		const { updated } = await import_rows([{ name: 'Cliente Uno', rutas: '' }]);
		expect(updated[0]!.rutas).toBe('[]');
		expect(updated[0]!.usuariosAsignados).toBeUndefined();
	});

	test('otro recurso deja la celda como llegó', async () => {
		const { created } = await import_rows([{ name: 'Producto', usuariosAsignados: ANA }], {
			resource: 'products',
		});
		expect(created[0]!.usuariosAsignados).toBe(ANA);
	});
});
