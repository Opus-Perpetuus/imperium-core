import { describe, expect, test } from 'bun:test';
import { folio_reference_matches } from './adeudo-proveedor-infraccion.ts';
import { apply_cobranza_payment } from './cobranza-payment-flow.ts';
import { lookup_cobranza } from './cobranza-lookup-flow.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { comparable_text_eq_sql, push_where_clauses } from './store.ts';

const ADMIN: ImperiumDoc = { _id: '507f1f77bcf86cd799439013', _ref: 'user-menu-management-0' };
const VIO = '507f1f77bcf86cd7994390aa';
const METHOD = '507f1f77bcf86cd799439012';

/**
 * La columna física puede ser text o numérica. Un `folio = $n` con entero
 * o un `folio = $n` con texto revientan antes de encontrar el registro.
 * Solo `text_eq` está permitido.
 */
function pg_folio_store(stored_folio: string | number) {
	const data: Record<string, ImperiumDoc[]> = {
		violation: [
			{
				_id: VIO,
				folio: stored_folio,
				status: 'EMITIDA',
				infractor_name: 'Ana López',
				broken_laws: [{ article: '10', fraction: 'I', uma_qty: 1, uma_price: 50, uma_total: 50 }],
				createdAt: new Date().toISOString(),
				is_active: true,
			},
		],
		cobranza: [],
		'cobranza-payment': [],
	};
	let n = 0;
	const matches = (row: ImperiumDoc, where?: Record<string, unknown>) =>
		!where ||
		Object.entries(where).every(([key, value]) => {
			if (value === undefined) return true;
			if (value && typeof value === 'object' && !Array.isArray(value) && 'text_eq' in value) {
				return folio_reference_matches(row[key], String((value as { text_eq: unknown }).text_eq ?? ''));
			}
			return row[key] === value;
		});
	const store = {
		data,
		has: (resource: string) => Object.hasOwn(data, resource),
		is_resource_installed: () => false,
		available_mongoose_models: () => [],
		is_model_installed: () => true,
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(resource: string, where: Record<string, unknown>) {
			if (resource === 'violation' && where && 'folio' in where) {
				const folio = where.folio;
				if (typeof folio === 'number') {
					const err = new Error('operator does not exist: text = integer');
					(err as { code?: string }).code = 'ERR_POSTGRES_SERVER_ERROR';
					throw err;
				}
				if (typeof folio === 'string') {
					const err = new Error('operator does not exist: integer = text');
					(err as { code?: string }).code = 'ERR_POSTGRES_SERVER_ERROR';
					throw err;
				}
			}
			return (data[resource] ?? []).find((row) => matches(row, where)) ?? null;
		},
		async find_many(resource: string, opts: { where?: Record<string, unknown>; take?: number } = {}) {
			const rows = (data[resource] ?? []).filter((row) => matches(row, opts.where));
			return { rows: opts.take != null ? rows.slice(0, opts.take) : rows, total: rows.length };
		},
		async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
		},
		async insert(resource: string, doc: ImperiumDoc) {
			n += 1;
			const row = { ...doc, _id: doc._id ?? `507f1f77bcf86cd79945${String(n).padStart(4, '0')}` };
			data[resource] = data[resource] ?? [];
			data[resource].push(row);
			return row;
		},
		async update(resource: string, id: string, patch: ImperiumDoc) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			rows[index] = { ...rows[index], ...patch, _id: id };
			return rows[index];
		},
		async next_auto_increment() {
			n += 1;
			return n;
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, ImperiumDoc[]> };
}

describe('búsqueda de infracción por folio (#487)', () => {
	test('el SQL compara texto con texto y no ata un entero', () => {
		const params: unknown[] = [];
		const clauses: string[] = [];
		push_where_clauses(new Set(['folio', 'id']), { folio: { text_eq: '1' } }, params, clauses);
		const sql = clauses.join(' AND ');
		expect(sql).toBe(comparable_text_eq_sql('"folio"::text', '$1'));
		expect(sql).toContain('::text');
		expect(sql).not.toMatch(/"folio"\s*=\s*\$\d+(?!\s*::)/);
		expect(params).toEqual(['1']);
		expect(params.every((value) => typeof value === 'string')).toBe(true);
		expect(sql).not.toContain('text = integer');
	});

	test('el mismo folio coincide si el registro es texto o número', () => {
		expect(folio_reference_matches('1', '1')).toBe(true);
		expect(folio_reference_matches(1, '1')).toBe(true);
		expect(folio_reference_matches('01', '1')).toBe(true);
		expect(folio_reference_matches('ABC', '1')).toBe(false);
		expect(folio_reference_matches('2', '1')).toBe(false);
	});

	test('lookup y el refresco post-pago no disparan text = integer', async () => {
		for (const stored of ['1', 1] as const) {
			const store = pg_folio_store(stored);
			const looked = await lookup_cobranza(store, ADMIN, '1');
			expect(looked.data).toHaveLength(1);
			const charge = (looked.data[0] as { charge: ImperiumDoc }).charge;
			expect(String(charge.reference)).toBe('1');
			await apply_cobranza_payment({
				store,
				actor: ADMIN,
				params: {},
				body: { charge_id: charge._id, method_id: METHOD, amount: 50 },
			});
			const refreshed = await lookup_cobranza(store, ADMIN, String(charge.reference));
			expect(refreshed.data).toHaveLength(1);
			expect((refreshed.data[0] as { charge: ImperiumDoc }).charge).toMatchObject({
				status: 'PAGADO',
				balance: 0,
			});
		}
	});
});
