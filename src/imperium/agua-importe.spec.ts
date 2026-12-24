import { expect, test } from 'bun:test';
import {
	after_lectura_create,
	after_lectura_update,
	calcular_importe,
	prepare_lectura_write,
} from './agua-importe.ts';
import type { ImperiumStore } from './store.ts';

function mock_store(opts: {
	tarifas?: Record<string, unknown>[];
	contratos?: Record<string, unknown>[];
}): ImperiumStore {
	const tarifas = opts.tarifas ?? [];
	const contratos = opts.contratos ?? [];
	return {
		has(resource: string) {
			return resource === 'tarifa' || resource === 'contrato';
		},
		async *scan(resource: string, opts?: { where?: Record<string, unknown> }) {
			if (resource !== 'tarifa') {
				yield [];
				return;
			}
			const id = opts?.where?.id_tarifa;
			yield tarifas.filter((row) => !id || row.id_tarifa === id);
		},
		async find_where(resource: string, where: Record<string, unknown>) {
			if (resource !== 'contrato') return null;
			return (
				contratos.find((row) =>
					Object.entries(where).every(([key, value]) => row[key] === value),
				) ?? null
			);
		},
		async update(_resource: string, id: string, patch: Record<string, unknown>) {
			const row = contratos.find((c) => String(c._id) === String(id));
			if (!row) return null;
			Object.assign(row, patch);
			return row;
		},
	} as unknown as ImperiumStore;
}

test('calcular_importe uses the matching tariff bracket', async () => {
	const store = mock_store({
		tarifas: [
			{
				id_tarifa: 'T-DOM',
				consumo_minimo: 0,
				consumo_maximo: 20,
				cuota_minima: 85.5,
				costo_mt3_excedente: 12.3,
			},
		],
	});
	expect(await calcular_importe(store, 135, 120, 'T-DOM')).toEqual({
		consumo_mts3: 15,
		importe: 270,
	});
});

test('prepare_lectura_write overwrites client consumo and importe', async () => {
	const store = mock_store({
		tarifas: [
			{
				id_tarifa: 'T-DOM',
				consumo_minimo: 0,
				consumo_maximo: 20,
				cuota_minima: 85.5,
				costo_mt3_excedente: 12.3,
			},
		],
	});
	const prepared = await prepare_lectura_write(store, {
		contrato: 'A-1001',
		lectura_anterior: 120,
		lectura_actual: 135,
		id_tarifa: 'T-DOM',
		consumo_mts3: 0,
		importe: 0,
	});
	expect(prepared.consumo_mts3).toBe(15);
	expect(prepared.importe).toBe(270);
	expect(prepared.mts3_cobrados).toBe(15);
});

test('prepare_lectura_write clears LECTURA_MENOR_A_ANTERIOR and bills m3 once the reading catches up', async () => {
	const store = mock_store({
		tarifas: [
			{
				id_tarifa: 'T-487',
				consumo_minimo: 0,
				consumo_maximo: 50,
				cuota_minima: 0,
				costo_mt3_excedente: 10,
			},
		],
	});
	const prepared = await prepare_lectura_write(store, {
		contrato: 'P487-001',
		lectura_anterior: 100,
		lectura_actual: 125,
		id_tarifa: 'T-487',
		consumo_mts3: 0,
		mts3_cobrados: 0,
		importe: 100,
		estado: 'LECTURA_MENOR_A_ANTERIOR',
	});
	expect(prepared).toMatchObject({
		consumo_mts3: 25,
		mts3_cobrados: 25,
		importe: 250,
		estado: '',
	});
});

test('prepare_lectura_write keeps LECTURA_MENOR_A_ANTERIOR and zero billed m3', async () => {
	const store = mock_store({ tarifas: [] });
	const prepared = await prepare_lectura_write(store, {
		lectura_anterior: 100,
		lectura_actual: 80,
		estado: 'tomada',
		mts3_cobrados: 12,
	});
	expect(prepared).toMatchObject({
		consumo_mts3: 0,
		mts3_cobrados: 0,
		importe: 0,
		estado: 'LECTURA_MENOR_A_ANTERIOR',
	});
});

test('after_lectura_create marks the contract taken and adds adeudo', async () => {
	const contratos = [
		{
			_id: 'c1',
			contrato: 'A-1001',
			tomada: false,
			sincronizada: false,
			adeudo: 10,
		},
	];
	const store = mock_store({ contratos });
	await after_lectura_create(store, {
		contrato: 'A-1001',
		importe: 85.5,
	});
	expect(contratos[0]).toMatchObject({
		tomada: true,
		sincronizada: true,
		adeudo: 95.5,
	});
});

test('a $250 reading adds $250 of adeudo exactly once', async () => {
	const contratos = [
		{
			_id: 'c487',
			contrato: 'P487-001',
			tomada: false,
			sincronizada: false,
			adeudo: 0,
		},
	];
	const store = mock_store({
		contratos,
		tarifas: [
			{
				id_tarifa: 'T-487',
				consumo_minimo: 0,
				consumo_maximo: 50,
				cuota_minima: 0,
				costo_mt3_excedente: 10,
			},
		],
	});
	const prepared = await prepare_lectura_write(store, {
		contrato: 'P487-001',
		lectura_anterior: 100,
		lectura_actual: 125,
		id_tarifa: 'T-487',
		importe: 250,
	});
	await after_lectura_create(store, prepared);
	expect(prepared.importe).toBe(250);
	expect(contratos[0]).toMatchObject({
		tomada: true,
		adeudo: 250,
	});
});

test('after_lectura_update mueve el adeudo con la diferencia de importe', async () => {
	const contratos = [{ _id: 'c1', contrato: 'A-1001', adeudo: 95.5 }];
	const store = mock_store({ contratos });
	await after_lectura_update(
		store,
		{ contrato: 'A-1001', importe: 85.5 },
		{ contrato: 'A-1001', importe: 100 },
	);
	expect(contratos[0].adeudo).toBe(110);
});
