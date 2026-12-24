import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { folio_reference_matches } from './adeudo-proveedor-infraccion.ts';
import { apply_cobranza_payment } from './cobranza-payment-flow.ts';
import { lookup_cobranza } from './cobranza-lookup-flow.ts';
import { cobrar_desde_pos } from './adeudo-receptor.ts';
import {
	buscar_adeudos,
	catalogo_pagos_publicos,
	proveedores_para_caja,
	servicios_visibles,
} from './adeudo-port.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const ADMIN: ImperiumDoc = { _id: '507f1f77bcf86cd799439013', _ref: 'user-menu-management-0' };
const SESSION = '507f1f77bcf86cd799439099';
const VIO = '507f1f77bcf86cd7994390aa';

function memory_store(seed: Record<string, ImperiumDoc[]>) {
	const data: Record<string, ImperiumDoc[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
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
	return {
		data,
		has: (resource: string) => Object.hasOwn(data, resource),
		is_resource_installed: () => false,
		available_mongoose_models: () => [],
		is_model_installed: () => true,
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(resource: string, where: Record<string, unknown>) {
			return (data[resource] ?? []).find((row) => matches(row, where)) ?? null;
		},
		async find_many(resource: string, opts: { where?: Record<string, unknown>; ids?: string[]; include_inactive?: boolean; take?: number } = {}) {
			let rows = (data[resource] ?? []).filter((row) => matches(row, opts.where));
			if (!opts.include_inactive) rows = rows.filter((row) => row.is_active !== false);
			if (opts.ids?.length) {
				const wanted = new Set(opts.ids.map(String));
				rows = rows.filter((row) => wanted.has(String(row._id)));
			}
			if (opts.take != null) rows = rows.slice(0, opts.take);
			return { rows, total: rows.length };
		},
		async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
		},
		async insert(resource: string, doc: ImperiumDoc) {
			n += 1;
			const row = { ...doc, _id: doc._id ?? `507f1f77bcf86cd79944${String(n).padStart(4, '0')}` };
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
	} as unknown as ImperiumStore & { data: Record<string, ImperiumDoc[]> };
}

function base() {
	return memory_store({
		'module-management': [
			{ _id: 'm1', module_name: 'violation', is_enable: true, is_active: true },
			{ _id: 'm2', module_name: 'agua', is_enable: true, is_active: true },
			{ _id: 'm3', module_name: 'consulta-publica', is_enable: true, is_active: true },
		],
		violation: [
			{
				_id: VIO,
				folio: 501,
				code: '654321',
				plates: 'JLS42',
				status: 'EMITIDA',
				infractor_name: 'Ana López',
				broken_laws: [
					{ article: '10', fraction: 'I', uma_qty: 2, uma_price: 50, uma_total: 100 },
					{ article: '12', fraction: 'II', uma_qty: 1, uma_price: 50, uma_total: 50 },
				],
				createdAt: new Date().toISOString(),
				is_active: true,
			},
		],
		contrato: [],
		cobranza: [],
		'cobranza-payment': [],
		'pos-session': [{ _id: SESSION, status: 'abierta', servicios_permitidos: [], cashier: '' }],
		'pos-tickets': [],
		contacto: [],
		'consulta-publica': [
			{
				_id: '507f1f77bcf86cd7994390c1',
				folio: 'CP-9',
				concepto: 'Consulta general',
				precio: 180,
				ciudadano: 'Luis Mora',
				saldo: 180,
				estado: 'PENDIENTE',
				is_active: true,
			},
			{
				_id: '507f1f77bcf86cd7994390c2',
				folio: 'CP-0',
				concepto: 'Sin costo',
				precio: 0,
				ciudadano: 'Nadie',
				saldo: 0,
				is_active: true,
			},
		],
	});
}

describe('puerto de adeudos', () => {
	test('estación vacía es todos y el cajero sin lista hereda', () => {
		expect(proveedores_para_caja(['a', 'b'], [], undefined)).toEqual(['a', 'b']);
		expect(proveedores_para_caja(['a', 'b'], ['a'], [])).toEqual(['a']);
		expect(proveedores_para_caja(['a', 'b'], [], ['b'])).toEqual(['b']);
		expect(proveedores_para_caja(['a', 'b'], ['a'], ['b'])).toEqual([]);
	});

	test('lookup y catálogo de pagos no nombran módulos', () => {
		const lookup = readFileSync(new URL('./cobranza-lookup-flow.ts', import.meta.url), 'utf8');
		const start = lookup.indexOf('export async function lookup_cobranza');
		const body = lookup.slice(start);
		expect(body).not.toMatch(/agua|violation|infraccion/i);
		const actions = readFileSync(new URL('./actions.ts', import.meta.url), 'utf8');
		const pay = actions.slice(
			actions.indexOf('function payable_services'),
			actions.indexOf('async function payments_config_text'),
		);
		expect(pay).not.toMatch(/agua|violation|infraccion/i);
		const slugs = catalogo_pagos_publicos().map((row) => row.slug);
		expect(slugs).toContain('agua');
		expect(slugs).toContain('infracciones');
		const pos = readFileSync(
			new URL(
				'../../../../frontend/src/app/components/pos/pos-adeudo-receptor/pos-adeudo-receptor.component.ts',
				import.meta.url,
			),
			'utf8',
		);
		expect(pos).not.toMatch(/violation|infraccion|medical-file|ayuntamiento/i);
	});

	test('folio de infracción sigue un solo cargo con dos renglones', async () => {
		const store = base();
		const res = await lookup_cobranza(store, ADMIN, '501');
		const row = res.data[0] as { charge: ImperiumDoc; lines: unknown[] };
		expect(row.lines).toHaveLength(2);
		expect(row.charge).toMatchObject({ balance: 150, status: 'PENDIENTE' });
	});

	test('el POS cobra una vez y el mostrador no vuelve a cobrar el folio', async () => {
		const store = base();
		const looked = await lookup_cobranza(store, ADMIN, '501');
		const charge = (looked.data[0] as { charge: ImperiumDoc }).charge;
		const paid = await cobrar_desde_pos(store, ADMIN, {
			proveedor: 'violation',
			origen_id: VIO,
			monto: 150,
			forma_pago: 'tarjeta',
			sesion_id: SESSION,
		});
		expect(paid.adeudo.saldo).toBe(0);
		expect(paid.ticket).toMatchObject({ adeudo_folio: '501', client_id: '' });
		expect(store.data['cobranza-payment']).toHaveLength(0);
		expect(store.data['pos-tickets']).toHaveLength(1);
		expect(store.data.violation[0]).toMatchObject({ status: 'PAGADA' });
		await expect(
			cobrar_desde_pos(store, ADMIN, {
				proveedor: 'violation',
				origen_id: VIO,
				monto: 1,
				forma_pago: 'efectivo',
				sesion_id: SESSION,
			}),
		).rejects.toThrow('Este folio ya está cobrado.');
		await expect(
			apply_cobranza_payment({
				store,
				actor: ADMIN,
				params: {},
				body: { charge_id: charge._id, method_id: '507f1f77bcf86cd799439012', amount: 1 },
			}),
		).rejects.toThrow('El cargo ya está pagado.');
		expect(Number(store.data.cobranza[0].balance)).toBe(0);
	});

	test('el POS liquida la infracción con el monto de pronto pago', async () => {
		const store = base();
		const paid = await cobrar_desde_pos(store, ADMIN, {
			proveedor: 'violation',
			origen_id: VIO,
			monto: 75,
			forma_pago: 'efectivo',
			sesion_id: SESSION,
		});
		expect(paid.adeudo.saldo).toBe(0);
		expect(store.data.cobranza[0]).toMatchObject({
			total_amount: 75,
			status: 'PAGADO',
			pronto_pago_applied: true,
		});
		expect(store.data.violation[0].status).toBe('PAGADA');
	});

	test('la clave de contribuyente cobra el importe del adeudo de ingresos', async () => {
		const store = base();
		store.data.adeudo = [
			{
				_id: '507f1f77bcf86cd7994390d1',
				contribuyente_clave: 'C-1',
				concepto_clave: 'LIC',
				importe: 90,
				is_active: true,
			},
		];
		const hits = await buscar_adeudos(
			store,
			ADMIN,
			{ numero: 'C-1' },
			{ sesion_id: SESSION, proveedor: 'adeudo' },
		);
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ monto: 90, saldo: 90 });
		const paid = await cobrar_desde_pos(store, ADMIN, {
			proveedor: 'adeudo',
			origen_id: '507f1f77bcf86cd7994390d1',
			monto: 90,
			forma_pago: 'efectivo',
			sesion_id: SESSION,
		});
		expect(paid.adeudo.saldo).toBe(0);
	});

	test('abono parcial y el resto por el mostrador no dejan saldo negativo', async () => {
		const store = base();
		const looked = await lookup_cobranza(store, ADMIN, 'JLS42');
		const charge = (looked.data[0] as { charge: ImperiumDoc }).charge;
		await cobrar_desde_pos(store, ADMIN, {
			proveedor: 'violation',
			origen_id: VIO,
			monto: 40,
			forma_pago: 'efectivo',
			sesion_id: SESSION,
		});
		expect(store.data.violation[0].status).toBe('EMITIDA');
		const rest = await apply_cobranza_payment({
			store,
			actor: ADMIN,
			params: {},
			body: { charge_id: charge._id, method_id: '507f1f77bcf86cd799439012', amount: 110 },
		});
		expect(rest.charge).toMatchObject({ balance: 0, status: 'PAGADO', paid_amount: 150 });
		expect(store.data.violation[0].status).toBe('PAGADA');
		await expect(
			apply_cobranza_payment({
				store,
				actor: ADMIN,
				params: {},
				body: { charge_id: charge._id, method_id: '507f1f77bcf86cd799439012', amount: 10 },
			}),
		).rejects.toThrow(/pagado|excede/i);
		expect(Number(store.data.cobranza[0].balance)).toBeGreaterThanOrEqual(0);
	});

	test('consulta con precio se cobra una vez y la de precio cero no sale', async () => {
		const store = base();
		const hits = await buscar_adeudos(store, ADMIN, { numero: 'CP-9' }, { sesion_id: SESSION, proveedor: 'consulta-publica' });
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ monto: 180, saldo: 180, etiqueta: 'ciudadano', ciudadano: 'Luis Mora' });
		expect(hits[0].persona_id).toBeUndefined();
		const cero = await buscar_adeudos(store, ADMIN, { numero: 'CP-0' }, { sesion_id: SESSION, proveedor: 'consulta-publica' });
		expect(cero).toHaveLength(0);
		await cobrar_desde_pos(store, ADMIN, {
			proveedor: 'consulta-publica',
			origen_id: '507f1f77bcf86cd7994390c1',
			monto: 180,
			forma_pago: 'efectivo',
			sesion_id: SESSION,
		});
		expect(store.data['consulta-publica'][0]).toMatchObject({ saldo: 0, estado: 'PAGADO' });
		expect(store.data.contacto).toHaveLength(0);
		expect(store.data['cobranza-payment']).toHaveLength(0);
		await expect(
			cobrar_desde_pos(store, ADMIN, {
				proveedor: 'consulta-publica',
				origen_id: '507f1f77bcf86cd7994390c1',
				monto: 180,
				forma_pago: 'efectivo',
				sesion_id: SESSION,
			}),
		).rejects.toThrow('Este folio ya está cobrado.');
	});

	test('el cajero con lista no ve la consulta', async () => {
		const store = base();
		store.data['pos-session'][0].cashier = '507f1f77bcf86cd7994390e1';
		store.data.employee = [
			{ _id: '507f1f77bcf86cd7994390e1', servicios_permitidos: ['violation'], is_active: true },
		];
		const servicios = await servicios_visibles(store, ADMIN, SESSION);
		expect(servicios.map((row) => row.id)).toEqual(['violation']);
	});

	test('nombre con tope 20 y el número de contrato lo lee el proveedor de agua', async () => {
		const store = base();
		store.data.violation.push(
			...Array.from({ length: 25 }, (_, index) => ({
				_id: `507f1f77bcf86cd79945${String(index).padStart(4, '0')}`,
				folio: 8000 + index,
				infractor_name: `Ana ${index}`,
				status: 'EMITIDA',
				broken_laws: [{ uma_total: 10 }],
				is_active: true,
			})),
		);
		const nombres = await buscar_adeudos(store, ADMIN, { ciudadano: 'Ana' }, { sesion_id: SESSION, proveedor: 'violation' });
		expect(nombres.length).toBe(20);
		store.data.contrato.push(
			{ _id: '507f1f77bcf86cd799439071', contrato: '12345678', contribuyente: 'Rosa Díaz', adeudo: 40, is_active: true },
			{ _id: '507f1f77bcf86cd799439072', contrato: '87654321', contribuyente: 'Rosa Díaz', adeudo: 15, is_active: true },
			{ _id: '507f1f77bcf86cd799439073', contrato: '11111111', contribuyente: 'Rosa Díaz', adeudo: 0, is_active: true },
		);
		const agua = await buscar_adeudos(store, ADMIN, { ciudadano: 'Rosa' }, { sesion_id: SESSION, proveedor: 'agua' });
		expect(agua.map((row) => row.folio).sort()).toEqual(['12345678', '87654321']);
		const uno = await lookup_cobranza(store, ADMIN, '12345678');
		expect((uno.data[0] as { source_module: string }).source_module).toBe('agua');
	});
});
