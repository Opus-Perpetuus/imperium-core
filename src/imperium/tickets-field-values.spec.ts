import { describe, expect, test } from 'bun:test';
import type { ImperiumStore } from './store.ts';
import { ticket_filterable_fields, tickets_field_values } from './tickets-flow.ts';

// #475: toda columna filtrable de la lista de tickets tiene catálogo; antes
// `sourceType` respondía 400 «El campo solicitado no soporta catálogos dinámicos».
function fake_store(distinct_calls: string[]): ImperiumStore {
	return {
		has: () => false,
		distinct: async (_resource: string, field: string) => {
			distinct_calls.push(field);
			return ['Ana', '', null, 'Beto'];
		},
	} as unknown as ImperiumStore;
}

function ctx(field_name: string, termino = '', calls: string[] = []) {
	const url = new URL(`http://x.test/api/tickets/field-values/${field_name}?termino=${termino}`);
	return {
		store: fake_store(calls),
		req: new Request(url),
		url,
		params: { field_name },
		actor: { _id: 'u1' },
		body: {},
	};
}

describe('tickets field-values (#475)', () => {
	test('sourceType devuelve los orígenes con etiqueta', async () => {
		const res = await tickets_field_values(ctx('sourceType'));
		const values = (res.data as Array<{ value: string; label: string }>).map((o) => o.value);
		expect(values).toEqual(['public', 'internal', 'interinstance', 'error', 'log']);
	});

	test('sourceType filtra por término en valor o etiqueta', async () => {
		const res = await tickets_field_values(ctx('sourceType', 'públ'));
		expect((res.data as Array<{ value: string }>).map((o) => o.value)).toEqual(['public']);
	});

	test('cada columna filtrable de la lista responde sin error', async () => {
		for (const field of ticket_filterable_fields()) {
			const res = await tickets_field_values(ctx(field));
			expect(Array.isArray(res.data)).toBe(true);
		}
	});

	test('reporter_name lee reporter.name y descarta vacíos', async () => {
		const calls: string[] = [];
		const res = await tickets_field_values(ctx('reporter_name', '', calls));
		expect(calls).toEqual(['reporter.name']);
		expect((res.data as Array<{ value: string }>).map((o) => o.value)).toEqual(['Ana', 'Beto']);
	});

	test('un campo que no es columna de la lista sigue rechazado', async () => {
		await expect(tickets_field_values(ctx('payload'))).rejects.toThrow('no soporta catálogos dinámicos');
	});
});
