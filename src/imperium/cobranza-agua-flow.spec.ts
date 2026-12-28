import { describe, expect, test } from 'bun:test';
import './adeudo-registro.ts';
import { proveedores_adeudo } from './adeudo-port.ts';
import { apply_cobranza_payment, cancel_cobranza_payment } from './cobranza-payment-flow.ts';
import { lookup_cobranza } from './cobranza-lookup-flow.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc;

const CONTRATO_ID = '507f1f77bcf86cd799439011';
const METHOD_ID = '507f1f77bcf86cd799439012';
const NUMERO = '12345678';
const ADMIN: ImperiumDoc = {
	_id: '507f1f77bcf86cd799439013',
	_ref: 'user-menu-management-0',
};

function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	let n = 0;
	const matches = (row: Row, where?: Record<string, unknown>) =>
		!where || Object.entries(where).every(([key, value]) => value === undefined || row[key] === value);
	const closed = (row: Row) =>
		['PAGADO', 'PAID', 'CANCELADO', 'CANCELED'].includes(
			String(row.status ?? row.estado ?? '')
				.trim()
				.toUpperCase(),
		);
	const assert_cobranza_unique = (doc: Row, except_id?: string) => {
		const source_module = String(doc.source_module ?? '').trim();
		const source_id = String(doc.source_id ?? '').trim();
		if (!source_module || !source_id) return;
		const clash = (data.cobranza ?? []).find((row) => {
			if (String(row._id) === String(except_id ?? '')) return false;
			if (String(row.source_module) !== source_module || String(row.source_id) !== source_id) return false;
			if (source_module === 'agua') return !closed(doc) && !closed(row);
			return true;
		});
		if (clash) throw new Error(`Ya existe un registro con el campo source_module "${source_module}".`);
	};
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
			return (
				(data[resource] ?? [])
					.filter((row) => matches(row, where))
					.sort((a, b) => String(a._id).localeCompare(String(b._id)))[0] ?? null
			);
		},
		async find_many(
			resource: string,
			opts: {
				where?: Record<string, unknown>;
				ids?: string[];
				include_inactive?: boolean;
				sort?: string;
				take?: number;
			} = {},
		) {
			let rows = (data[resource] ?? []).filter((row) => matches(row, opts.where));
			if (!opts.include_inactive) rows = rows.filter((row) => row.is_active !== false);
			if (opts.ids?.length) {
				const wanted = new Set(opts.ids.map(String));
				rows = rows.filter((row) => wanted.has(String(row._id)));
			}
			if (opts.sort) {
				const [field, dir] = opts.sort.split(':');
				const sign = dir === 'desc' ? -1 : 1;
				rows = [...rows].sort(
					(a, b) => String(a[field] ?? '').localeCompare(String(b[field] ?? '')) * sign,
				);
			}
			if (opts.take != null) rows = rows.slice(0, opts.take);
			return { rows, total: rows.length };
		},
		async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
		},
		async insert(resource: string, doc: Row) {
			n += 1;
			const row = {
				...doc,
				_id: doc._id ?? `507f1f77bcf86cd79943${String(n).padStart(4, '0')}`,
				created_at: doc.created_at ?? doc.createdAt ?? `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`,
			};
			if (resource === 'cobranza') assert_cobranza_unique(row);
			data[resource] = data[resource] ?? [];
			data[resource].push(row);
			return row;
		},
		async update(resource: string, id: string, patch: Row) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			const merged = { ...rows[index], ...patch, _id: id };
			if (resource === 'cobranza') assert_cobranza_unique(merged, id);
			rows[index] = merged;
			return rows[index];
		},
		async next_auto_increment() {
			n += 1;
			return n;
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, Row[]> };
}

function agua_store(adeudo: number) {
	return memory_store({
		'module-management': [
			{ _id: 'mod-agua', module_name: 'agua', is_enable: true, is_active: true },
		],
		contrato: [
			{
				_id: CONTRATO_ID,
				contrato: NUMERO,
				contribuyente: 'Juan Perez',
				adeudo,
				is_active: true,
			},
		],
		lectura: [
			{
				_id: '507f1f77bcf86cd799439021',
				contrato: NUMERO,
				importe: 500,
				fecha_lectura: '2026-01-15',
				is_active: true,
			},
		],
		cobranza: [],
		'cobranza-payment': [],
	});
}

async function lookup(store: ImperiumStore) {
	const res = await lookup_cobranza(store, ADMIN, NUMERO);
	const row = res.data[0] as { charge: ImperiumDoc };
	return row.charge;
}

function pay(store: ImperiumStore, charge_id: unknown, amount: number) {
	return apply_cobranza_payment({
		store,
		actor: ADMIN,
		params: {},
		body: { charge_id, method_id: METHOD_ID, amount },
	});
}

describe('cobro de agua', () => {
	test('pagar, lectura nueva, consultar y volver a cobrar', async () => {
		const store = agua_store(500);
		const first = await lookup(store);
		expect(first).toMatchObject({ total_amount: 500, paid_amount: 0, balance: 500, status: 'PENDIENTE' });
		const paid = await pay(store, first._id, 500);
		expect(paid.charge).toMatchObject({ paid_amount: 500, balance: 0, status: 'PAGADO' });

		await store.update('contrato', CONTRATO_ID, { adeudo: 300 });
		store.data.lectura.push({
			_id: '507f1f77bcf86cd799439022',
			contrato: NUMERO,
			importe: 300,
			fecha_lectura: '2026-02-15',
			is_active: true,
		});

		// #485: el periodo nuevo es un cargo nuevo PENDIENTE; el pagado no se reabre.
		const again = await lookup(store);
		expect(String(again._id)).not.toBe(String(first._id));
		expect(again).toMatchObject({
			total_amount: 300,
			paid_amount: 0,
			balance: 300,
			status: 'PENDIENTE',
		});
		const second = await pay(store, again._id, 300);
		expect(second.message).toBe('Pago aplicado correctamente.');
		expect(second.charge).toMatchObject({
			total_amount: 300,
			paid_amount: 300,
			balance: 0,
			status: 'PAGADO',
		});
		expect(await store.find_id('cobranza', String(first._id))).toMatchObject({ status: 'PAGADO', total_amount: 500 });
	});

	test('sin pagos, adeudo en cero toma el importe de la última lectura', async () => {
		const store = agua_store(0);
		const charge = await lookup(store);
		expect(charge).toMatchObject({
			total_amount: 500,
			paid_amount: 0,
			balance: 500,
			status: 'PENDIENTE',
		});
	});

	test('contrato pagado sin lectura nueva queda en saldo 0 con el total cobrado', async () => {
		const store = agua_store(500);
		const first = await lookup(store);
		await pay(store, first._id, 500);
		const again = await lookup(store);
		expect(again).toMatchObject({
			total_amount: 500,
			paid_amount: 500,
			balance: 0,
			status: 'PAGADO',
		});
		const err = await pay(store, again._id, 500).catch((error: Error) => error);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toBe('El cargo ya está pagado.');
	});
});

describe('contrato alfanumérico (#487)', () => {
	function contrato_alfa(adeudo = 250) {
		return memory_store({
			contrato: [
				{
					_id: CONTRATO_ID,
					contrato: 'P487-001',
					name: 'P487-001',
					contribuyente: 'Ana Ruiz',
					adeudo,
					is_active: true,
				},
			],
			lectura: [],
			cobranza: [],
			'cobranza-payment': [],
		});
	}

	test('GET lookup por P487-001 encuentra el adeudo del contrato', async () => {
		const res = await lookup_cobranza(contrato_alfa(), ADMIN, 'P487-001');
		expect(res.data).toHaveLength(1);
		expect(res.message).not.toBe('No se encontró un adeudo con esa referencia.');
		expect((res.data[0] as { charge: ImperiumDoc }).charge).toMatchObject({
			reference: 'P487-001',
			total_amount: 250,
			balance: 250,
			status: 'PENDIENTE',
			source_module: 'agua',
		});
	});

	test('si el número no existe, sigue buscando por nombre del titular', async () => {
		const res = await lookup_cobranza(contrato_alfa(), ADMIN, 'Ana Ruiz');
		expect(res.data).toHaveLength(1);
		expect((res.data[0] as { charge: ImperiumDoc }).charge.reference).toBe('P487-001');
	});

	test('después de pagar, la misma referencia sigue devolviendo el cargo', async () => {
		const store = contrato_alfa();
		const found = (await lookup_cobranza(store, ADMIN, 'P487-001')).data[0] as {
			charge: ImperiumDoc;
		};
		const paid = await pay(store, found.charge._id, 250);
		expect(paid.charge).toMatchObject({
			reference: 'P487-001',
			paid_amount: 250,
			balance: 0,
			status: 'PAGADO',
		});
		const again = await lookup_cobranza(store, ADMIN, 'P487-001');
		expect(again.data).toHaveLength(1);
		expect((again.data[0] as { charge: ImperiumDoc }).charge).toMatchObject({
			reference: 'P487-001',
			balance: 0,
			status: 'PAGADO',
		});
	});

	test('cargo PAGADO + lectura nueva con importe > 0 abre un PENDIENTE sin chocar unicidad', async () => {
		const store = contrato_alfa(250);
		const first = (await lookup_cobranza(store, ADMIN, 'P487-001')).data[0] as { charge: ImperiumDoc };
		await pay(store, first.charge._id, 250);
		await store.update('contrato', CONTRATO_ID, { adeudo: 250 });
		const again = (await lookup_cobranza(store, ADMIN, 'P487-001')).data[0] as { charge: ImperiumDoc };
		expect(String(again.charge._id)).not.toBe(String(first.charge._id));
		expect(again.charge).toMatchObject({
			source_module: 'agua',
			source_id: CONTRATO_ID,
			status: 'PENDIENTE',
			balance: 250,
		});
		expect(store.data.cobranza).toHaveLength(2);
	});

	test('un segundo cargo abierto del mismo contrato de agua se rechaza', async () => {
		const store = contrato_alfa(250);
		await lookup_cobranza(store, ADMIN, 'P487-001');
		const err = await store
			.insert('cobranza', {
				name: 'Cobro agua P487-001',
				source_module: 'agua',
				source_id: CONTRATO_ID,
				reference: 'P487-001',
				concept: 'Servicio de agua',
				total_amount: 250,
				paid_amount: 0,
				balance: 250,
				status: 'PENDIENTE',
				is_active: true,
			})
			.catch((error: Error) => error);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toBe('Ya existe un registro con el campo source_module "agua".');
		expect(store.data.cobranza).toHaveLength(1);
	});

	test('contrato pagado sin lectura nueva devuelve el último cargo sin duplicar', async () => {
		const store = contrato_alfa(250);
		const first = (await lookup_cobranza(store, ADMIN, 'P487-001')).data[0] as { charge: ImperiumDoc };
		await pay(store, first.charge._id, 250);
		await store.update('contrato', CONTRATO_ID, { adeudo: 0 });
		const again = (await lookup_cobranza(store, ADMIN, 'P487-001')).data[0] as { charge: ImperiumDoc };
		expect(String(again.charge._id)).toBe(String(first.charge._id));
		expect(again.charge).toMatchObject({ status: 'PAGADO', balance: 0 });
		expect(store.data.cobranza).toHaveLength(1);
	});

	test('liquidar, empaquetar y revertir usan el cargo abierto cuando hay historial pagado', async () => {
		const store = contrato_alfa(250);
		const first = (await lookup_cobranza(store, ADMIN, 'P487-001')).data[0] as { charge: ImperiumDoc };
		await pay(store, first.charge._id, 250);
		await store.update('contrato', CONTRATO_ID, { adeudo: 250 });
		const open = (await lookup_cobranza(store, ADMIN, 'P487-001')).data[0] as { charge: ImperiumDoc };
		expect(String(open.charge._id)).not.toBe(String(first.charge._id));

		const agua = proveedores_adeudo().find((row) => row.servicio.id === 'agua');
		expect(agua).toBeTruthy();
		const settled = await agua!.liquidar(store, ADMIN, {
			proveedor: 'agua',
			origen_id: CONTRATO_ID,
			monto: 250,
			forma_pago: 'efectivo',
			sesion_id: 'caja',
		});
		expect(String((settled.legado as { charge: ImperiumDoc }).charge._id)).toBe(String(open.charge._id));
		expect(settled).toMatchObject({ saldo: 0, estado: 'PAGADO' });
		expect(await store.find_id('cobranza', String(first.charge._id))).toMatchObject({ status: 'PAGADO' });

		await agua!.revertir(store, CONTRATO_ID, 250);
		expect(await store.find_id('cobranza', String(open.charge._id))).toMatchObject({
			status: 'PENDIENTE',
			balance: 250,
		});
		expect(await store.find_id('cobranza', String(first.charge._id))).toMatchObject({ status: 'PAGADO' });
	});

	test('la unicidad de source_module distinto de agua sigue bloqueando el mismo origen', async () => {
		const store = memory_store({ cobranza: [], 'cobranza-payment': [] });
		await store.insert('cobranza', {
			name: 'Cobro infracción',
			source_module: 'violation',
			source_id: VIOLATION_ID,
			reference: 'QA487',
			concept: 'Infracción',
			total_amount: 100,
			paid_amount: 0,
			balance: 100,
			status: 'PENDIENTE',
			is_active: true,
		});
		await store.update('cobranza', String(store.data.cobranza[0]!._id), {
			status: 'PAGADO',
			estado: 'pagado',
			balance: 0,
			paid_amount: 100,
		});
		const err = await store
			.insert('cobranza', {
				name: 'Cobro infracción 2',
				source_module: 'violation',
				source_id: VIOLATION_ID,
				reference: 'QA487',
				concept: 'Infracción',
				total_amount: 100,
				paid_amount: 0,
				balance: 100,
				status: 'PENDIENTE',
				is_active: true,
			})
			.catch((error: Error) => error);
		expect((err as Error).message).toBe('Ya existe un registro con el campo source_module "violation".');
		expect(store.data.cobranza).toHaveLength(1);
	});
});

const VIOLATION_ID = '507f1f77bcf86cd799439031';

function violation_store(created_at: string, uma_total?: number) {
	return memory_store({
		violation: [
			{
				_id: VIOLATION_ID,
				plates: 'QA485A',
				has_plates: true,
				status: 'EMITIDA',
				createdAt: created_at,
				broken_laws: [{ article: '485', fraction: 'I', uma_qty: 5, uma_price: 113.14, uma_total }],
				is_active: true,
			},
		],
		cobranza: [],
		'cobranza-payment': [],
	});
}

describe('cobro de infracción (#485)', () => {
	test('sin filas de module-management el lookup funciona con la app instalada', async () => {
		const store = violation_store('2020-01-01', 565.7);
		const res = await lookup_cobranza(store, ADMIN, 'QA485A');
		expect((res.data[0] as { charge: ImperiumDoc }).charge).toMatchObject({ total_amount: 565.7, status: 'PENDIENTE' });
	});

	test('corregir la infracción recalcula el cargo abierto', async () => {
		const store = violation_store('2020-01-01', 0);
		const first = (await lookup_cobranza(store, ADMIN, 'QA485A')).data[0] as { charge: ImperiumDoc };
		expect(first.charge.total_amount).toBe(565.7);
		await store.update('violation', VIOLATION_ID, {
			broken_laws: [{ article: '485', fraction: 'I', uma_qty: 6, uma_price: 113.14, uma_total: 678.84 }],
		});
		const again = (await lookup_cobranza(store, ADMIN, 'QA485A')).data[0] as { charge: ImperiumDoc };
		expect(again.charge).toMatchObject({ total_amount: 678.84, balance: 678.84, status: 'PENDIENTE' });
	});

	test('pagar el monto de pronto pago liquida la infracción', async () => {
		const store = violation_store(new Date().toISOString(), 565.7);
		const found = (await lookup_cobranza(store, ADMIN, 'QA485A')).data[0] as {
			charge: ImperiumDoc;
			pronto_pago: { amount: number };
		};
		expect(found.pronto_pago.amount).toBe(282.85);
		const paid = await pay(store, found.charge._id, 282.85);
		expect(paid.charge).toMatchObject({ total_amount: 282.85, balance: 0, status: 'PAGADO', pronto_pago_applied: true });
		expect(await store.find_id('violation', VIOLATION_ID)).toMatchObject({ status: 'PAGADA' });
	});

	test('una infracción impugnada no aparece en el cobro', async () => {
		const store = violation_store(new Date().toISOString(), 565.7);
		await store.update('violation', VIOLATION_ID, { status: 'IMPUGNADA', estado: 'IMPUGNADA' });
		const res = await lookup_cobranza(store, ADMIN, 'QA485A');
		expect(res.data).toHaveLength(0);
	});

	test('las placas sin guion encuentran la infracción emitida y no la pagada', async () => {
		const store = violation_store(new Date().toISOString(), 565.7);
		await store.update('violation', VIOLATION_ID, { plates: 'ABC-123', status: 'PAGADA' });
		await store.insert('violation', {
			_id: '507f1f77bcf86cd7994390bb',
			plates: 'abc123',
			has_plates: true,
			status: 'EMITIDA',
			createdAt: new Date().toISOString(),
			broken_laws: [{ article: '1', fraction: 'I', uma_qty: 1, uma_price: 10, uma_total: 10 }],
			is_active: true,
		});
		const res = await lookup_cobranza(store, ADMIN, 'ABC123');
		const row = res.data[0] as { source: { status: string } };
		expect(row.source.status).toBe('EMITIDA');
	});

	test('cancelar el pronto pago devuelve el total original', async () => {
		const store = violation_store(new Date().toISOString(), 565.7);
		const found = (await lookup_cobranza(store, ADMIN, 'QA485A')).data[0] as { charge: ImperiumDoc };
		const paid = await pay(store, found.charge._id, 282.85);
		const payment_id = String((paid.data[0] as ImperiumDoc)._id);
		await cancel_cobranza_payment({
			store,
			actor: ADMIN,
			params: { id: payment_id },
			body: {},
		});
		const again = (await lookup_cobranza(store, ADMIN, 'QA485A')).data[0] as { charge: ImperiumDoc };
		expect(again.charge).toMatchObject({
			total_amount: 565.7,
			balance: 565.7,
			status: 'PENDIENTE',
			pronto_pago_applied: false,
		});
	});
});

