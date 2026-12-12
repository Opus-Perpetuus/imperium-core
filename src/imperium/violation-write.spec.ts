import { describe, expect, test } from 'bun:test';
import { price_broken_laws, prepare_violation_create } from './violation-write.ts';
import type { ImperiumStore } from './store.ts';

function store(rows: Record<string, unknown>[] = [], uma?: number) {
	return {
		has: (r: string) => r === 'configuration' || r === 'violation',
		async find_where(resource: string, where: Record<string, unknown>) {
			if (resource === 'configuration') return uma ? { _ref: where._ref, value: uma } : null;
			return rows.find((row) => Object.entries(where).every(([k, v]) => row[k] === v)) ?? null;
		},
		async *scan() {
			yield rows;
		},
		async next_auto_increment() {
			return 7;
		},
	} as unknown as ImperiumStore;
}

describe('alta de infracción en el núcleo (#485)', () => {
	test('calcula uma_price y uma_total con el parámetro de UMA', () => {
		expect(price_broken_laws([{ uma_qty: 5 }], 113.14)).toEqual([{ uma_qty: 5, uma_price: 113.14, uma_total: 565.7 }]);
	});

	test('asigna clave de 6 dígitos, folio, estado y reincidencia', async () => {
		const previous = [
			{ plates: 'qa-485a', status: 'EMITIDA', createdAt: new Date().toISOString(), broken_laws: [{ fraction_id: 'f1' }] },
		];
		const out = await prepare_violation_create(store(previous, 100), {
			has_plates: true,
			plates: 'QA485A',
			broken_laws: [{ fraction_id: 'f1', uma_qty: 2 }],
		});
		expect(out.code).toMatch(/^\d{6}$/);
		expect(out.folio).toBe(7);
		expect(out.status).toBe('EMITIDA');
		expect(out.broken_laws).toEqual([{ fraction_id: 'f1', uma_qty: 2, uma_price: 100, uma_total: 200, is_recidivist: true }]);
	});
});
