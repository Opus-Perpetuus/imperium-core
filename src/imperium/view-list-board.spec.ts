import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { board_keys_for, schema_validation_for } from './state-fields.ts';
import { board_entry_for, parse_board_parameter, VIEW_LIST_BOARD_REF } from './view-list-board.ts';

function store_with_parameter(value: unknown, extra: Record<string, unknown> = {}) {
	return {
		has: (resource: string) => resource === 'configuration',
		find_where: async (_resource: string, where: Record<string, unknown>) =>
			where._ref === VIEW_LIST_BOARD_REF ? { _ref: VIEW_LIST_BOARD_REF, value, ...extra } : null,
		scan: async function* () {},
		field_refs: () => ({}),
		catalog_columns: () => [],
	} as never;
}

describe('parámetro configuration-view-list-kanban', () => {
	test('JSON por colección: campo, orden/colores, tarjeta y vista inicial', () => {
		const map = parse_board_parameter(
			JSON.stringify({
				'planeacion-proyectos': {
					field: 'state',
					default_view: 'board',
					columns: [{ value: 'en_progreso', label: 'Haciendo', color: '#123abc' }, 'pendiente', { value: 'x', color: 'rojo' }],
					card_fields: ['priority', 'priority', 'end_date'],
					title_field: 'name',
				},
				tickets: {},
				'planeacion-mis-tareas': false,
				otra: { enabled: false },
			}),
		);
		expect(map['planeacion-proyectos']).toEqual({
			field: 'state',
			default_view: 'board',
			columns: [{ value: 'en_progreso', label: 'Haciendo', color: '#123abc' }, { value: 'pendiente' }, { value: 'x' }],
			card_fields: ['priority', 'end_date'],
			title_field: 'name',
		});
		expect(map.tickets).toEqual({ columns: [], card_fields: [], default_view: 'list' });
		expect(Object.keys(map).sort()).toEqual(['planeacion-proyectos', 'tickets']);
	});

	test('lista de nombres, texto vacío o JSON roto', () => {
		expect(Object.keys(parse_board_parameter(['tickets', 'proyectos']))).toEqual(['tickets', 'proyectos']);
		expect(parse_board_parameter('')).toEqual({});
		expect(parse_board_parameter('{no es json')).toEqual({});
	});

	test('la colección se encuentra por resource, alias Angular o model_id', () => {
		const keys = board_keys_for('planeacion-proyectos');
		expect(keys).toContain('proyectos');
		expect(keys).toContain('Proyectos');
		expect(board_entry_for(parse_board_parameter({ proyectos: {} }), keys)).not.toBeNull();
		expect(board_entry_for(parse_board_parameter({ PROYECTOS: {} }), keys)).not.toBeNull();
		expect(board_entry_for(parse_board_parameter({ tickets: {} }), keys)).toBeNull();
	});

	test('la semilla trae planeación (proyectos y tareas) en tablero', () => {
		const seeds = JSON.parse(readFileSync(join(import.meta.dir, 'configuration-parameter-seeds.json'), 'utf8')) as {
			_ref: string;
			value: string;
			type: string;
			description?: string;
		}[];
		const seed = seeds.find((row) => row._ref === VIEW_LIST_BOARD_REF);
		expect(seed?.type).toBe('textarea');
		const limits = JSON.parse(readFileSync(join(import.meta.dir, 'schema-string-limits.json'), 'utf8')) as {
			maxlength: Record<string, Record<string, { max: number }>>;
		};
		const max = limits.maxlength.configuration!.description!.max;
		// La siembra inserta con la validación real: una descripción larga no se crea nunca.
		expect(String(seed?.description ?? '').length).toBeLessThanOrEqual(max);
		const map = parse_board_parameter(seed?.value);
		for (const resource of ['planeacion-proyectos', 'planeacion-proyectos-task', 'planeacion-mis-tareas']) {
			expect(board_entry_for(map, board_keys_for(resource))?.default_view).toBe('board');
		}
	});

	test('schema_validation publica metadata.board solo para la colección habilitada', async () => {
		const store = store_with_parameter('{"planeacion-proyectos":{"card_fields":["priority"]}}');
		const on = await schema_validation_for(store, 'planeacion-proyectos').catch((err) => ({ err }));
		const off = await schema_validation_for(store, 'tickets').catch((err) => ({ err }));
		expect((on as { metadata?: { board?: unknown } }).metadata?.board).toEqual({
			columns: [],
			card_fields: ['priority'],
			default_view: 'list',
		});
		expect((off as { metadata?: { board?: unknown } }).metadata?.board).toBeUndefined();
	});

	test('parámetro inactivo apaga el kanban', async () => {
		const store = store_with_parameter('{"planeacion-proyectos":{}}', { is_active: false });
		const on = await schema_validation_for(store, 'planeacion-proyectos').catch((err) => ({ err }));
		expect((on as { metadata?: { board?: unknown } }).metadata?.board).toBeUndefined();
	});
});

describe('Proyectos trae la columna Estado (el kanban agrupa por ella)', () => {
	test('list_instance_type de planeación incluye su campo de estatus', async () => {
		const { list_instance_type } = await import('./list-projection.ts');
		expect(Object.keys(list_instance_type('planeacion-proyectos') ?? {})).toContain('state');
		expect(Object.keys(list_instance_type('planeacion-mis-tareas') ?? {})).toContain('state');
		expect(Object.keys(list_instance_type('planeacion-proyectos-task') ?? {})).toContain('status');
	});
});

describe('mover un proyecto de columna (PUT solo con el estatus)', () => {
	test('prepare_project_write no manda en blanco lo que no viene (name, is_active, descripción)', async () => {
		const { prepare_project_write } = await import('./planeacion-flow.ts');
		const previous = { _id: 'p1', name: 'Proyecto', description: 'Desc', state: 'pendiente', owner_user: 'u1', is_active: true };
		const out = prepare_project_write({ _id: 'p1', state: 'en_progreso' }, null, previous);
		expect(out.state).toBe('en_progreso');
		for (const key of ['name', 'description', 'is_active', 'progress_percentage']) expect(key in out).toBe(false);
		const merged = { ...previous, ...out };
		expect(merged.name).toBe('Proyecto');
		expect(merged.is_active).toBe(true);
		const cleared = prepare_project_write({ _id: 'p1', description: '' }, null, previous);
		expect(cleared.description).toBe('');
	});
});

describe('mover una tarea personal de columna', () => {
	test('el PUT con solo el estatus no borra el resto de la tarea (crud mezcla previous)', () => {
		const src = readFileSync(join(import.meta.dir, 'crud.ts'), 'utf8');
		expect(src).toContain('prepare_personal_task_write({ ...previous, ...b }, actor)');
	});
});
