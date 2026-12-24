import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
	list_cobranza_payments,
	receipt_cobranza_payment,
} from './cobranza-payment-flow.ts';
import { local_range_bounds } from './day-bounds.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { push_where_clauses } from './store.ts';

const DAY = '2026-12-19';
const NOON = '2026-12-19T18:00:00.000Z';
const PREVIOUS_EVENING = '2026-12-19T05:00:00.000Z';
const NEXT_MORNING = '2026-12-20T06:00:00.000Z';

function memory_store() {
	const data: Record<string, ImperiumDoc[]> = {
		'cobranza-payment': [
			{
				_id: 'pay-agua',
				folio: 10,
				amount: 200,
				payment_date: NOON,
				status: 'APLICADO',
				method_id: 'met-1',
				cashier_id: 'user-1',
				charge_id: 'cargo-agua',
			},
			{
				_id: 'pay-inf',
				folio: 11,
				amount: 150,
				payment_date: NOON,
				status: 'APLICADO',
				method_id: 'met-1',
				cashier_id: 'user-1',
				charge_id: 'cargo-inf',
			},
			{
				_id: 'pay-ayer',
				folio: 12,
				amount: 80,
				payment_date: PREVIOUS_EVENING,
				status: 'APLICADO',
				method_id: 'met-1',
				charge_id: 'cargo-inf',
			},
			{
				_id: 'pay-manana',
				folio: 13,
				amount: 90,
				payment_date: NEXT_MORNING,
				status: 'APLICADO',
				method_id: 'met-1',
				charge_id: 'cargo-agua',
			},
		],
		cobranza: [
			{
				_id: 'cargo-agua',
				source_module: 'agua',
				source_id: 'contrato-1',
				reference: '12345678',
				concept: 'Agua del periodo',
			},
			{
				_id: 'cargo-inf',
				source_module: 'violation',
				source_id: 'vio-1',
				reference: '1',
				concept: 'Infracción folio 1',
			},
		],
		contrato: [{ _id: 'contrato-1', contribuyente: 'Juan Pérez' }],
		violation: [{ _id: 'vio-1', folio: '1', infractor_name: 'Ana López' }],
		'violation-payment-method': [{ _id: 'met-1', name: 'Efectivo' }],
		user: [{ _id: 'user-1', name: 'Caja 1' }],
	};
	const store = {
		has: (resource: string) => Object.hasOwn(data, resource),
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(resource: string, where: Record<string, unknown>) {
			if (resource === 'violation' && typeof where.folio === 'number') {
				throw new Error('operator does not exist: text = integer');
			}
			return (
				(data[resource] ?? []).find((row) =>
					Object.entries(where).every(([key, value]) => row[key] === value),
				) ?? null
			);
		},
		async *scan(resource: string) {
			yield data[resource] ?? [];
		},
	};
	return store as unknown as ImperiumStore;
}

describe('listado y reimpresión de pagos de cobranza (#487)', () => {
	test('el rango del día incluye el mediodía local y deja fuera la noche anterior', () => {
		const bounds = local_range_bounds(DAY, DAY);
		expect(NOON >= bounds.start && NOON <= bounds.end).toBe(true);
		expect(PREVIOUS_EVENING >= bounds.start && PREVIOUS_EVENING <= bounds.end).toBe(false);
		expect(NEXT_MORNING >= bounds.start && NEXT_MORNING <= bounds.end).toBe(false);
		const params: unknown[] = [];
		const clauses: string[] = [];
		push_where_clauses(
			new Set(['id', 'name']),
			{ payment_date: { gte: bounds.start, lte: bounds.end } },
			params,
			clauses,
		);
		expect(clauses.join(' ')).toContain(`payload ->> 'payment_date'`);
		expect(clauses.join(' ')).toContain('::text');
		expect(params).toEqual([bounds.start, bounds.end]);
	});

	test('lista solo los pagos del día y reimprime agua o infracción sin buscar el folio como entero', async () => {
		const store = memory_store();
		const rows = await list_cobranza_payments(store, DAY, DAY);
		expect(rows.map((row) => row._id).sort()).toEqual(['pay-agua', 'pay-inf']);
		const agua = await receipt_cobranza_payment(store, 'pay-agua');
		expect(agua).toMatchObject({
			folio: '10',
			amount: 200,
			source_module: 'agua',
			source_label: 'Agua potable',
			reference: '12345678',
			holder: 'Juan Pérez',
			method: 'Efectivo',
			cashier: 'Caja 1',
		});
		const infraccion = await receipt_cobranza_payment(store, 'pay-inf');
		expect(infraccion).toMatchObject({
			folio: '11',
			amount: 150,
			source_module: 'violation',
			source_label: 'Infracción',
			reference: '1',
			holder: 'Ana López',
		});
		expect(infraccion.folio).not.toBe(agua.folio);
	});

	test('las rutas de listado y recibo están publicadas', () => {
		const routes = JSON.parse(
			readFileSync(new URL('./extra-routes.json', import.meta.url), 'utf8'),
		) as Array<{ resource: string; method: string; path: string; action: string }>;
		expect(routes).toContainEqual({
			resource: 'cobranza-payment',
			method: 'get',
			path: '/day',
			action: 'list_day',
		});
		expect(routes).toContainEqual({
			resource: 'cobranza-payment',
			method: 'get',
			path: '/receipt/:id',
			action: 'receipt',
		});
	});
});
