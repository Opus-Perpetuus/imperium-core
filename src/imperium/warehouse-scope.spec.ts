import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { pedidos_sync_offline, read_offline_stock } from './actions.ts';
import { assert_pos_ticket_stock, register_pos_ticket_exit } from './inventory-exit.ts';
import { register_package_delivery_exit } from './inventory-logistics-flow.ts';
import {
	register_full_warehouse_transfer,
	register_internal_transfer,
} from './inventory-reception-flow.ts';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import {
	after_pedido_mutate,
	assert_surtido_sin_negativos,
	prepare_pedido_create,
	prepare_pedido_update,
	register_order_fulfillment_exit,
} from './pedidos-flow.ts';
import { cancel_layaway, prepare_layaway_rules, register_layaway_effects } from './pos-layaway.ts';
import {
	scope_stock,
	pos_ticket_warehouse_id,
	scope_stock_snapshot,
	stock_propio_y_canal,
	warehouse_scope,
} from './warehouse-scope.ts';

const PRODUCTO = '507f1f77bcf86cd799439013';
const GENERAL = '507f1f77bcf86cd799439021';
const ALM_CENTRO = '507f1f77bcf86cd799439022';
const ALM_CENTRO_A1 = '507f1f77bcf86cd799439023';
const ALM_CENTRO_A2 = '507f1f77bcf86cd799439024';
const ALM_RUTA = '507f1f77bcf86cd799439025';
const CLIENTE = '507f1f77bcf86cd799439026';
const CANAL_FULL = '507f1f77bcf86cd799439028';
const CANAL_FULL_A1 = '507f1f77bcf86cd799439029';
const TRANSITO_FULL = '507f1f77bcf86cd799439030';
const SUC_CENTRO = '507f1f77bcf86cd799439031';
const SUC_NORTE = '507f1f77bcf86cd799439032';
const SESION_CENTRO = '507f1f77bcf86cd799439041';
const SESION_NORTE = '507f1f77bcf86cd799439042';
const VENDEDOR = '507f1f77bcf86cd799439051';
const CAJERO = '507f1f77bcf86cd799439052';
const PEDIDO = '507f1f77bcf86cd799439061';
const BULTO = '507f1f77bcf86cd799439071';
const ADMIN = { _id: 'admin', _ref: 'user-menu-management-0', name: 'admin' } as ImperiumDoc;

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	let seq = 0;
	const matches = (row: Row, where?: Record<string, unknown>) =>
		!where ||
		Object.entries(where).every(([key, value]) => {
			if (value && typeof value === 'object' && 'in' in value) {
				return (value as { in: unknown[] }).in.includes(row[key]);
			}
			return row[key] === value;
		});
	const store = {
		data,
		has: (resource: string) => Object.hasOwn(data, resource),
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(resource: string, where: Record<string, unknown>) {
			return (data[resource] ?? []).find((row) => matches(row, where)) ?? null;
		},
		async find_many(
			resource: string,
			opts: { where?: Record<string, unknown>; take?: number; ids?: string[] } = {},
		) {
			const rows = (data[resource] ?? []).filter(
				(row) => matches(row, opts.where) && (!opts.ids || opts.ids.includes(String(row._id))),
			);
			return { rows: rows.slice(0, opts.take ?? rows.length), total: rows.length };
		},
		async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
		},
		async insert(resource: string, doc: Row) {
			const row = { ...doc, _id: doc._id ?? `id-${++seq}` };
			data[resource] = data[resource] ?? [];
			data[resource].push(row);
			return row;
		},
		async update(resource: string, id: string, patch: Row) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			rows[index] = { ...rows[index], ...patch, _id: id };
			return rows[index];
		},
		async next_auto_increment() {
			return ++seq;
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, Row[]> };
}

const ubicaciones: Row[] = [
	{
		_id: GENERAL,
		codigo: 'GEN',
		name: 'Almacén general',
		tipo: 'almacen',
		permite_almacenaje: true,
		_ref: 'inventory-internal-location-warehouse',
	},
	{
		_id: ALM_CENTRO,
		codigo: 'CEN',
		name: 'Almacén Centro',
		tipo: 'almacen',
		nivel: 0,
		permite_almacenaje: false,
		sucursal: SUC_CENTRO,
	},
	{
		_id: ALM_CENTRO_A1,
		codigo: 'CEN-A1',
		name: 'Anaquel 1',
		tipo: 'almacen',
		nivel: 1,
		parent: ALM_CENTRO,
		permite_almacenaje: true,
		secuencia_surtido: 1,
	},
	{
		_id: ALM_CENTRO_A2,
		codigo: 'CEN-A2',
		name: 'Anaquel 2',
		tipo: 'almacen',
		nivel: 1,
		parent: ALM_CENTRO,
		permite_almacenaje: true,
		secuencia_surtido: 2,
	},
	{ _id: ALM_RUTA, codigo: 'RUT', name: 'Camioneta ruta 1', tipo: 'almacen', permite_almacenaje: true },
	{ _id: CLIENTE, codigo: 'CLI', tipo: 'cliente', _ref: 'inventory-internal-location-customer' },
	{
		_id: CANAL_FULL,
		codigo: 'MLFULL1',
		name: 'ML Full · Cuenta 1',
		tipo: 'canal_externo',
		nivel: 0,
		permite_almacenaje: true,
	},
	{
		_id: CANAL_FULL_A1,
		codigo: 'MLFULL1-A1',
		name: 'Anaquel Full',
		tipo: 'almacen',
		nivel: 1,
		parent: CANAL_FULL,
		permite_almacenaje: true,
		secuencia_surtido: 1,
	},
	{
		_id: TRANSITO_FULL,
		codigo: 'TRFULL1',
		name: 'En tránsito a Full · Cuenta 1',
		tipo: 'transito',
		nivel: 0,
		permite_almacenaje: true,
	},
];

function quant(ubicacion: string, cantidad: number): Row {
	const codigo = String(ubicaciones.find((u) => u._id === ubicacion)?.codigo ?? '');
	return {
		_id: `q-${ubicacion}`,
		producto: PRODUCTO,
		ubicacion,
		ubicacion_codigo: codigo,
		cantidad,
		cantidad_apartada: 0,
		cantidad_disponible: cantidad,
	};
}

function store_con(quants: Row[], opts: { existencia?: number; negativos?: boolean | null } = {}) {
	const existencia = opts.existencia ?? quants.reduce((s, q) => s + Number(q.cantidad), 0);
	const data: Record<string, Row[]> = {
		products: [{ _id: PRODUCTO, name: 'Codo', codigo: 'COD-1', existencia }],
		'inventory-stock-quant': quants,
		'inventory-internal-location': ubicaciones,
		'inventory-movement': [],
		pedidos: [],
		user: [
			{ _id: VENDEDOR, name: 'Vendedor ruta', almacen: ALM_RUTA },
			{ _id: CAJERO, name: 'Cajero' },
		],
		'pos-session': [
			{ _id: SESION_CENTRO, branch_office: SUC_CENTRO },
			{ _id: SESION_NORTE, branch_office: SUC_NORTE },
		],
	};
	if (opts.negativos !== null) {
		data.configuration = [{ _id: 'c', _ref: ALLOW_NEGATIVE_STOCK_REF, value: opts.negativos ?? false }];
	}
	return memory_store(data);
}

function cantidades(store: { data: Record<string, Row[]> }) {
	return Object.fromEntries(
		store.data['inventory-stock-quant'].map((row) => [row.ubicacion_codigo, row.cantidad]),
	);
}

describe('traslados entre almacenes', () => {
	test('del almacén general (sin filas por ubicación) al almacén del vendedor', async () => {
		const store = store_con([], { existencia: 10 });
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: GENERAL,
			ubicacion_destino: ALM_RUTA,
			cantidad: 4,
		});
		expect(cantidades(store)).toEqual({ GEN: 6, RUT: 4 });
		expect((await store.find_id('products', PRODUCTO))?.existencia).toBe(10);
		const [mov] = store.data['inventory-movement'];
		expect(store.data['inventory-movement']).toHaveLength(1);
		expect(mov).toMatchObject({
			tipo_movimiento: 'transferencia_interna',
			documento_tipo: 'traslado',
			ubicacion_origen: GENERAL,
			ubicacion_destino: ALM_RUTA,
			cantidad: 4,
		});
		expect(String(mov.description)).toContain('Traslado entre almacenes Almacén general → Camioneta ruta 1');
	});

	test('desde un almacén con anaqueles toma en orden de surtido: un movimiento por ubicación', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_CENTRO_A2, 5)]);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_CENTRO,
			ubicacion_destino: ALM_RUTA,
			cantidad: 4,
		});
		expect(cantidades(store)).toMatchObject({ 'CEN-A1': 0, 'CEN-A2': 3, RUT: 4 });
		const movs = store.data['inventory-movement'];
		expect(movs.map((m) => [m.ubicacion_origen, m.cantidad])).toEqual([
			[ALM_CENTRO_A1, 2],
			[ALM_CENTRO_A2, 2],
		]);
		expect(movs.every((m) => String(m.description).startsWith('Traslado entre almacenes'))).toBe(true);
	});

	test('dentro del mismo almacén sigue siendo traslado interno', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 3)]);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_CENTRO_A1,
			ubicacion_destino: ALM_CENTRO_A2,
			cantidad: 1,
		});
		expect(store.data['inventory-movement'][0].description).toBe('Traslado interno CEN-A1 → CEN-A2. CEN-A1: 3 → 2; CEN-A2: 0 → 1');
	});

	test('desde_almacen toma las sububicaciones aunque el origen permita almacenaje', async () => {
		const store = store_con([quant(ALM_RUTA, 1)]);
		const hijo = '507f1f77bcf86cd799439027';
		await store.insert('inventory-internal-location', {
			_id: hijo,
			codigo: 'RUT-A',
			name: 'Cajón',
			parent: ALM_RUTA,
			tipo: 'almacen',
			permite_almacenaje: true,
			secuencia_surtido: 1,
		});
		await store.insert('inventory-stock-quant', {
			_id: 'q-hijo',
			producto: PRODUCTO,
			ubicacion: hijo,
			ubicacion_codigo: 'RUT-A',
			cantidad: 4,
			cantidad_apartada: 0,
			cantidad_disponible: 4,
		});
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_RUTA,
				ubicacion_destino: GENERAL,
				cantidad: 3,
			}),
		).rejects.toThrow(/disponible 1/);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_RUTA,
			ubicacion_destino: GENERAL,
			cantidad: 3,
			desde_almacen: true,
		});
		expect(cantidades(store)).toMatchObject({ RUT: 0, 'RUT-A': 2, GEN: 3 });
	});

	test('no traslada más de lo que tiene el almacén de origen', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 1), quant(GENERAL, 50)]);
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
				cantidad: 2,
			}),
		).rejects.toThrow('No hay existencia disponible suficiente en Almacén Centro (disponible 1)');
	});

	test('desde_almacen sin cantidad mueve todo el stock del almacén', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_CENTRO_A2, 5), quant(GENERAL, 50)]);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_CENTRO,
			ubicacion_destino: ALM_RUTA,
			cantidad: 0,
			desde_almacen: true,
		});
		expect(cantidades(store)).toMatchObject({ 'CEN-A1': 0, 'CEN-A2': 0, RUT: 7, GEN: 50 });
		expect(store.data['inventory-movement'].reduce((s, m) => s + Number(m.cantidad), 0)).toBe(7);
	});

	test('desde_almacen sin producto mueve todos los productos del almacén', async () => {
		const OTRO_PRODUCTO = '507f1f77bcf86cd799439014';
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_CENTRO_A2, 5), quant(GENERAL, 50)]);
		store.data.products.push({ _id: OTRO_PRODUCTO, name: 'Tee', codigo: 'TEE-1', existencia: 3 });
		store.data['inventory-stock-quant'].push({
			_id: 'q-tee',
			producto: OTRO_PRODUCTO,
			ubicacion: ALM_CENTRO_A2,
			ubicacion_codigo: 'CEN-A2',
			cantidad: 3,
			cantidad_apartada: 0,
			cantidad_disponible: 3,
		});
		const { productos } = await register_full_warehouse_transfer(store, {
			ubicacion_origen: ALM_CENTRO,
			ubicacion_destino: ALM_RUTA,
		});
		expect(productos).toBe(2);
		const en = (producto: string, ubicacion: string) =>
			store.data['inventory-stock-quant']
				.filter((q) => q.producto === producto && q.ubicacion === ubicacion)
				.reduce((sum, q) => sum + Number(q.cantidad), 0);
		expect(en(PRODUCTO, ALM_RUTA)).toBe(7);
		expect(en(OTRO_PRODUCTO, ALM_RUTA)).toBe(3);
		expect(en(PRODUCTO, GENERAL)).toBe(50);
		expect(en(PRODUCTO, ALM_CENTRO_A1) + en(PRODUCTO, ALM_CENTRO_A2)).toBe(0);
	});

	test('desde_almacen sin producto y sin existencia avisa y no mueve nada', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 0), quant(GENERAL, 50)]);
		await expect(
			register_full_warehouse_transfer(store, {
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
			}),
		).rejects.toThrow('No hay existencia disponible en Almacén Centro');
		expect(store.data['inventory-movement']).toHaveLength(0);
	});

	function con_apartado_de_pedido(store: ReturnType<typeof store_con>, cantidad: number) {
		store.data.products[0].existenciaApartada = cantidad;
		store.data.pedidos = [
			{
				_id: PEDIDO,
				folio_interno: 'PED-100',
				estado: 'por_surtir',
				almacen: ALM_CENTRO,
				articulos: [{ product: PRODUCTO, cantidad }],
			},
		];
		store.data['inventory-movement'] = [
			{
				_id: 'mov-apart',
				tipo_movimiento: 'apartado_logistica',
				documento_tipo: 'pedido',
				documento_id: PEDIDO,
				producto: PRODUCTO,
				cantidad,
			},
		];
	}
	const traslados = (store: ReturnType<typeof store_con>) =>
		store.data['inventory-movement'].filter((m) => m.tipo_movimiento === 'transferencia_interna');

	test('a otro almacén no saca lo apartado por pedidos del origen', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_CENTRO_A2, 5)]);
		con_apartado_de_pedido(store, 4);
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
				cantidad: 4,
			}),
		).rejects.toThrow('No se puede trasladar 4 de Codo: en Almacén Centro hay 3 libre y 4 apartado por el pedido PED-100 (4)');
		expect(traslados(store)).toHaveLength(0);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_CENTRO,
			ubicacion_destino: ALM_RUTA,
			cantidad: 3,
		});
		expect(cantidades(store)).toMatchObject({ RUT: 3 });
	});

	test('desde_almacen sin cantidad deja en el origen lo apartado por pedidos', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_CENTRO_A2, 5)]);
		con_apartado_de_pedido(store, 4);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_CENTRO,
			ubicacion_destino: ALM_RUTA,
			cantidad: 0,
			desde_almacen: true,
		});
		expect(cantidades(store)).toMatchObject({ RUT: 3 });
		expect(cantidades(store)['CEN-A1'] + cantidades(store)['CEN-A2']).toBe(4);
	});

	test('desde_almacen con producto todo apartado dice cuánto hay libre y apartado', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2)]);
		con_apartado_de_pedido(store, 2);
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
				cantidad: 0,
				desde_almacen: true,
			}),
		).rejects.toMatchObject({
			code: 'traslado_apartado',
			message: 'No se puede trasladar Codo: en Almacén Centro hay 0 libre y 2 apartado por el pedido PED-100 (2)',
		});
		expect(traslados(store)).toHaveLength(0);
	});

	test('almacén completo salta lo apartado y avisa si todo está apartado', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2)]);
		con_apartado_de_pedido(store, 2);
		await expect(
			register_full_warehouse_transfer(store, {
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
			}),
		).rejects.toMatchObject({
			code: 'traslado_apartado',
			message: 'Lo disponible en Almacén Centro está apartado por pedidos. Codo: 0 libre y 2 apartado por el pedido PED-100 (2)',
		});
		expect(traslados(store)).toHaveLength(0);
	});

	function con_apartados(
		store: ReturnType<typeof store_con>,
		pedidos: Array<{ folio: string; almacen: string; apartado: number; liberado?: number; estado?: string }>,
	) {
		pedidos.forEach((p, i) => {
			const _id = `pedido-${i + 1}`;
			store.data.pedidos.push({ _id, folio_interno: p.folio, estado: p.estado ?? 'por_surtir', almacen: p.almacen });
			const mov = (tipo_movimiento: string, cantidad: number) =>
				store.data['inventory-movement'].push({
					_id: `${_id}-${tipo_movimiento}`,
					tipo_movimiento,
					documento_tipo: 'pedido',
					documento_id: _id,
					producto: PRODUCTO,
					cantidad,
				});
			mov('apartado_logistica', p.apartado);
			if (p.liberado) mov('liberacion_logistica', p.liberado);
		});
	}

	test('el rechazo nombra cada pedido del almacén que aparta y su neto', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 3), quant(ALM_CENTRO_A2, 4), quant(ALM_RUTA, 5)]);
		con_apartados(store, [
			{ folio: 'PED-1', almacen: ALM_CENTRO, apartado: 3 },
			{ folio: 'PED-2', almacen: ALM_CENTRO, apartado: 4, liberado: 2 },
			{ folio: 'PED-3', almacen: ALM_CENTRO, apartado: 1, liberado: 1 },
			{ folio: 'PED-4', almacen: ALM_RUTA, apartado: 5 },
			{ folio: 'PED-5', almacen: ALM_CENTRO, apartado: 1, estado: 'cancelado' },
		]);
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
				cantidad: 2,
			}),
		).rejects.toMatchObject({
			code: 'traslado_apartado',
			message:
				'No se puede trasladar 2 de Codo: en Almacén Centro hay 1 libre y 6 apartado por los pedidos PED-1 (3), PED-2 (2), PED-5 (1)',
		});
		expect(traslados(store)).toHaveLength(0);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_CENTRO,
			ubicacion_destino: ALM_RUTA,
			cantidad: 1,
		});
		expect(cantidades(store)).toMatchObject({ RUT: 6 });
	});

	test('almacén completo nombra los pedidos del origen, no los de otros almacenes', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_RUTA, 3)]);
		con_apartados(store, [
			{ folio: 'PED-1', almacen: ALM_CENTRO, apartado: 1 },
			{ folio: 'PED-2', almacen: ALM_CENTRO, apartado: 2, liberado: 1 },
			{ folio: 'PED-4', almacen: ALM_RUTA, apartado: 3 },
		]);
		await expect(
			register_full_warehouse_transfer(store, {
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
			}),
		).rejects.toMatchObject({
			code: 'traslado_apartado',
			message:
				'Lo disponible en Almacén Centro está apartado por pedidos. Codo: 0 libre y 2 apartado por los pedidos PED-1 (1), PED-2 (1)',
		});
		expect(traslados(store)).toHaveLength(0);
	});

	test('dentro del mismo almacén lo apartado se puede reacomodar', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 3)]);
		con_apartado_de_pedido(store, 3);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_CENTRO_A1,
			ubicacion_destino: ALM_CENTRO_A2,
			cantidad: 3,
		});
		expect(cantidades(store)).toMatchObject({ 'CEN-A1': 0, 'CEN-A2': 3 });
	});
});

describe('POS: sale del almacén de la sucursal', () => {
	test('la sesión de caja de la sucursal resuelve su almacén; sin almacén, el del usuario', async () => {
		const store = store_con([]);
		expect(await pos_ticket_warehouse_id(store, { pos_session: SESION_CENTRO })).toBe(ALM_CENTRO);
		expect(
			await pos_ticket_warehouse_id(store, { pos_session: SESION_NORTE, created_by: VENDEDOR }),
		).toBe(ALM_RUTA);
		expect(await pos_ticket_warehouse_id(store, { pos_session: SESION_NORTE, created_by: CAJERO })).toBe('');
	});

	test('no vende existencia de otra sucursal aunque el total alcance', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 1), quant(GENERAL, 50)]);
		const ticket = {
			ticket_type: 'VENTA',
			pos_session: SESION_CENTRO,
			items: [{ item_id: PRODUCTO, quantity: 3 }],
		};
		await expect(assert_pos_ticket_stock(store, ticket)).rejects.toThrow(
			'No se puede vender en Almacén Centro',
		);
		await assert_pos_ticket_stock(store, { ...ticket, pos_session: SESION_NORTE });
	});

	test('la venta descuenta del almacén de la sucursal y el movimiento sale de él', async () => {
		const store = store_con([quant(ALM_CENTRO_A2, 4), quant(ALM_CENTRO_A1, 1), quant(GENERAL, 50)]);
		await register_pos_ticket_exit(store, {
			_id: 'ticket-1',
			ticket_type: 'VENTA',
			pos_session: SESION_CENTRO,
			items: [{ item_id: PRODUCTO, quantity: 3 }],
		});
		expect(cantidades(store)).toEqual({ 'CEN-A2': 2, 'CEN-A1': 0, GEN: 50 });
		expect((await store.find_id('products', PRODUCTO))?.existencia).toBe(52);
		const movs = store.data['inventory-movement'];
		expect(movs.every((m) => m.tipo_movimiento === 'salida_entrega' && m.documento_tipo === 'pos-ticket')).toBe(true);
		expect(movs.map((m) => [m.ubicacion_origen, m.cantidad])).toEqual([
			[ALM_CENTRO_A1, 1],
			[ALM_CENTRO_A2, 2],
		]);
	});

	test('un apartado reserva el almacén de la sucursal, no la existencia de otros', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_CENTRO_A2, 5), quant(GENERAL, 50)]);
		const apartado = (quantity: number) => ({
			ticket_type: 'APARTADO',
			ticket_sequence: 'CAJA-1',
			pos_session: SESION_CENTRO,
			created_by: CAJERO,
			client_id: 'cli-1',
			subtotal: 10,
			items: [{ item_id: PRODUCTO, item_name: 'Codo', quantity }],
			payments: [{ method: 'efectivo', amount: 1 }],
		});
		await expect(prepare_layaway_rules(store, apartado(8))).rejects.toThrow(/Almacén Centro/);
		const prepared = await prepare_layaway_rules(store, apartado(4));
		const layaway = await store.insert('pos-tickets', { ...prepared, _id: 'ap-1' });
		await register_layaway_effects(store, layaway);
		const apartada = (codigo: string) =>
			store.data['inventory-stock-quant'].find((row) => row.ubicacion_codigo === codigo)?.cantidad_apartada;
		expect(apartada('CEN-A1')).toBe(2);
		expect(apartada('CEN-A2')).toBe(2);
		expect(apartada('GEN')).toBe(0);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(4);
		expect((await store.find_id('products', PRODUCTO))?.existencia).toBe(57);
		const holds = store.data['inventory-movement'].filter((row) => row.tipo_movimiento === 'apartado_logistica');
		expect(holds.map((row) => row.ubicacion_origen).sort()).toEqual([ALM_CENTRO_A1, ALM_CENTRO_A2]);
		const scope = await warehouse_scope(store, ALM_CENTRO);
		expect(await scope_stock(store, (await store.find_id('products', PRODUCTO))!, scope!, { libre: true })).toBe(3);
		await expect(assert_pos_ticket_stock(store, {
			ticket_type: 'VENTA',
			pos_session: SESION_CENTRO,
			items: [{ item_id: PRODUCTO, quantity: 4 }],
		})).rejects.toThrow(/Almacén Centro/);
		await cancel_layaway(store, 'ap-1');
		expect(apartada('CEN-A1')).toBe(0);
		expect(apartada('CEN-A2')).toBe(0);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(0);
	});

	test('el traslado rechazado nombra el apartado POS que aparta la existencia (#217)', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_CENTRO_A2, 5), quant(GENERAL, 50)]);
		const prepared = await prepare_layaway_rules(store, {
			ticket_type: 'APARTADO',
			ticket_sequence: 'CAJA-7',
			pos_session: SESION_CENTRO,
			created_by: CAJERO,
			client_id: 'cli-1',
			subtotal: 10,
			items: [{ item_id: PRODUCTO, item_name: 'Codo', quantity: 4 }],
			payments: [{ method: 'efectivo', amount: 1 }],
		});
		const layaway = await store.insert('pos-tickets', { ...prepared, _id: 'ap-7' });
		await register_layaway_effects(store, layaway);
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
				cantidad: 5,
			}),
		).rejects.toThrow('No hay existencia disponible suficiente en Almacén Centro (disponible 3). Lo apartan: apartado POS CAJA-7 (4)');
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_CENTRO_A1,
				ubicacion_destino: ALM_RUTA,
				cantidad: 1,
			}),
		).rejects.toThrow('(disponible 0). Lo apartan: apartado POS CAJA-7 (2)');
		await cancel_layaway(store, 'ap-7');
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_CENTRO,
				ubicacion_destino: ALM_RUTA,
				cantidad: 8,
			}),
		).rejects.toThrow(/\(disponible 7\)$/);
	});

	test('liquidar el apartado saca la mercancía del mismo almacén', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 2), quant(ALM_CENTRO_A2, 5), quant(GENERAL, 50)]);
		const prepared = await prepare_layaway_rules(store, {
			ticket_type: 'APARTADO',
			ticket_sequence: 'CAJA-2',
			pos_session: SESION_CENTRO,
			created_by: CAJERO,
			client_id: 'cli-1',
			subtotal: 10,
			items: [{ item_id: PRODUCTO, quantity: 4 }],
			payments: [{ method: 'efectivo', amount: 1 }],
		});
		const layaway = await store.insert('pos-tickets', { ...prepared, _id: 'ap-2' });
		await register_layaway_effects(store, layaway);
		const abono = await store.insert('pos-tickets', {
			_id: 'ab-2',
			ticket_type: 'ABONO_APARTADO',
			original_ticket: 'ap-2',
			subtotal: 9,
			pos_session: SESION_NORTE,
			created_by: VENDEDOR,
		});
		await register_layaway_effects(store, abono);
		expect(cantidades(store)).toEqual({ 'CEN-A1': 0, 'CEN-A2': 3, GEN: 50 });
		expect((await store.find_id('products', PRODUCTO))?.existencia).toBe(53);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(0);
		const salidas = store.data['inventory-movement'].filter((row) => row.tipo_movimiento === 'salida_entrega');
		expect(salidas.map((row) => [row.ubicacion_origen, row.cantidad])).toEqual([
			[ALM_CENTRO_A1, 2],
			[ALM_CENTRO_A2, 2],
		]);
	});

	test('sin almacén de sucursal aparta el del vendedor', async () => {
		const store = store_con([quant(ALM_RUTA, 3), quant(GENERAL, 50)]);
		const prepared = await prepare_layaway_rules(store, {
			ticket_type: 'APARTADO',
			pos_session: SESION_NORTE,
			created_by: VENDEDOR,
			client_id: 'cli-1',
			subtotal: 10,
			items: [{ item_id: PRODUCTO, quantity: 2 }],
			payments: [{ method: 'efectivo', amount: 1 }],
		});
		const layaway = await store.insert('pos-tickets', { ...prepared, _id: 'ap-3' });
		await register_layaway_effects(store, layaway);
		const ruta = store.data['inventory-stock-quant'].find((row) => row.ubicacion === ALM_RUTA);
		expect(ruta?.cantidad_apartada).toBe(2);
		expect(ruta?.cantidad).toBe(3);
		const scope = await warehouse_scope(store, ALM_RUTA);
		expect(await scope_stock_snapshot(store, scope!)).toEqual([
			{ producto: PRODUCTO, cantidad: 1, apartada: 2, disponible: 1 },
		]);
		await expect(prepare_layaway_rules(store, {
			ticket_type: 'APARTADO',
			pos_session: SESION_NORTE,
			created_by: VENDEDOR,
			client_id: 'cli-1',
			subtotal: 10,
			items: [{ item_id: PRODUCTO, quantity: 2 }],
			payments: [{ method: 'efectivo', amount: 1 }],
		})).rejects.toThrow(/Camioneta ruta 1/);
	});

	test('sin almacén configurado sigue la existencia global', async () => {
		const store = store_con([quant(GENERAL, 5)]);
		const ticket = { ticket_type: 'VENTA', items: [{ item_id: PRODUCTO, quantity: 5 }] };
		await assert_pos_ticket_stock(store, ticket);
		await register_pos_ticket_exit(store, ticket);
		expect(cantidades(store)).toEqual({ GEN: 0 });
		expect(store.data['inventory-movement'][0].ubicacion_origen).toBe(GENERAL);
	});
});

describe('pedidos del vendedor: salen de su almacén', () => {
	const vendedor = { _id: VENDEDOR, almacen: ALM_RUTA } as ImperiumDoc;

	test('el pedido toma el almacén del vendedor', async () => {
		const store = store_con([]);
		const pedido = await prepare_pedido_create(store, { articulos: [] }, vendedor);
		expect(pedido.almacen).toBe(ALM_RUTA);
		const otro = await prepare_pedido_create(store, { articulos: [], almacen: GENERAL }, vendedor);
		expect(otro.almacen).toBe(GENERAL);
	});

	test('sync offline: si su almacén no alcanza avisa aunque haya en otros', async () => {
		const store = store_con([quant(ALM_RUTA, 2), quant(GENERAL, 50)]);
		const sync = async (cantidad: number, uuid: string) => {
			const res = await pedidos_sync_offline({
				store,
				actor: vendedor,
				body: {
					pedidos: [
						{
							offline_uuid: uuid,
							folio: uuid,
							estado: 'confirmado',
							articulos: [{ product: PRODUCTO, cantidad, precio: 1 }],
						},
					],
				},
			} as never);
			return (await res.json()) as { resultados: Array<{ estado?: string; aviso?: string }> };
		};
		const corto = await sync(3, 'u-1');
		expect(corto.resultados[0].estado).toBe('confirmado');
		expect(corto.resultados[0].aviso).toContain('Codo (pide 3, hay 2)');
		const alcanza = await sync(2, 'u-2');
		expect(alcanza.resultados[0].estado).toBe('confirmado');
		expect(store.data.pedidos.map((p) => p.almacen)).toEqual([ALM_RUTA, ALM_RUTA]);
	});

	test('sync offline: el lote acumula contra el almacén del vendedor', async () => {
		const store = store_con([quant(ALM_RUTA, 5), quant(GENERAL, 50)]);
		const res = await pedidos_sync_offline({
			store,
			actor: vendedor,
			body: {
				pedidos: [
					{
						offline_uuid: 'u-a',
						folio: 'F-a',
						estado: 'confirmado',
						articulos: [{ product: PRODUCTO, cantidad: 3, precio: 1 }],
					},
					{
						offline_uuid: 'u-b',
						folio: 'F-b',
						estado: 'confirmado',
						articulos: [{ product: PRODUCTO, cantidad: 3, precio: 1 }],
					},
				],
			},
		} as never);
		const out = (await res.json()) as { resultados: Array<{ estado?: string; aviso?: string }> };
		expect(out.resultados.map((r) => r.estado)).toEqual(['confirmado', 'confirmado']);
		expect(out.resultados[1].aviso).toContain('Codo (pide 3, hay 2)');
		expect(out.resultados[1].aviso).not.toContain('50');
	});

	test('surtir: bloquea con la existencia de su almacén y la salida sale de ahí', async () => {
		const store = store_con([quant(ALM_RUTA, 3), quant(GENERAL, 50)]);
		const articulos = [{ product: PRODUCTO, cantidad: 4 }];
		await expect(assert_surtido_sin_negativos(store, articulos, ALM_RUTA)).rejects.toThrow(
			'No se puede surtir',
		);
		await assert_surtido_sin_negativos(store, articulos);
		await register_order_fulfillment_exit(store, {
			_id: PEDIDO,
			folio: 'F-1',
			almacen: ALM_RUTA,
			articulos: [{ product: PRODUCTO, cantidad: 3 }],
		});
		expect(cantidades(store)).toEqual({ RUT: 0, GEN: 50 });
		expect(store.data['inventory-movement'][0]).toMatchObject({
			tipo_movimiento: 'salida_entrega',
			ubicacion_origen: ALM_RUTA,
			ubicacion_destino: CLIENTE,
			cantidad: 3,
		});
	});

	test('con existencia negativa permitida el surtido no se bloquea', async () => {
		const store = store_con([quant(ALM_RUTA, 1)], { negativos: true });
		await assert_surtido_sin_negativos(store, [{ product: PRODUCTO, cantidad: 4 }], ALM_RUTA);
	});

	test('sin el parámetro surte sin existencia y deja negativo el almacén del vendedor', async () => {
		const store = store_con([quant(ALM_RUTA, 1), quant(GENERAL, 50)], { negativos: null });
		const articulos = [{ product: PRODUCTO, cantidad: 4 }];
		await assert_surtido_sin_negativos(store, articulos, ALM_RUTA);
		await register_order_fulfillment_exit(store, { _id: PEDIDO, folio: 'F-1', almacen: ALM_RUTA, articulos });
		expect(cantidades(store)).toEqual({ RUT: -3, GEN: 50 });
		expect(store.data.products[0].existencia).toBe(47);
	});

	test('un pedido viejo sin almacén se surte del almacén actual del vendedor', async () => {
		const store = store_con([quant(ALM_RUTA, 3), quant(GENERAL, 50)]);
		const mucho = [{ product: PRODUCTO, cantidad: 4 }];
		await expect(
			prepare_pedido_update(
				store,
				{ estado: 'surtido', articulos: mucho },
				ADMIN,
				{ _id: PEDIDO, estado: 'surtiendo', articulos: mucho, usuario: VENDEDOR },
			),
		).rejects.toThrow(/hay 3/);
		const articulos = [{ product: PRODUCTO, cantidad: 2 }];
		const out = await prepare_pedido_update(
			store,
			{ estado: 'surtido', articulos },
			ADMIN,
			{ _id: PEDIDO, estado: 'surtiendo', articulos, usuario: VENDEDOR },
		);
		expect(out.almacen).toBe(ALM_RUTA);
		await register_order_fulfillment_exit(store, { ...out, _id: PEDIDO, articulos, usuario: VENDEDOR });
		expect(cantidades(store)).toEqual({ RUT: 1, GEN: 50 });
		expect(store.data['inventory-movement'][0].ubicacion_origen).toBe(ALM_RUTA);
	});

	test('un pedido viejo sigue global si el vendedor no tiene almacén', async () => {
		const store = store_con([quant(ALM_RUTA, 3), quant(GENERAL, 50)]);
		const articulos = [{ product: PRODUCTO, cantidad: 4 }];
		const out = await prepare_pedido_update(
			store,
			{ estado: 'surtido', articulos },
			ADMIN,
			{ _id: PEDIDO, estado: 'surtiendo', articulos, usuario: CAJERO },
		);
		expect(out.almacen).toBeUndefined();
		await register_order_fulfillment_exit(store, { ...out, _id: PEDIDO, articulos, usuario: CAJERO });
		expect(store.data['inventory-movement'][0].ubicacion_origen).toBe(GENERAL);
		expect((await store.find_id('products', PRODUCTO))?.existencia).toBe(49);
	});

	test('entregar un bulto de un pedido viejo sin almacén sale del almacén del vendedor', async () => {
		const store = store_con([quant(ALM_RUTA, 3), quant(GENERAL, 50)]);
		store.data.products[0].existenciaApartada = 4;
		store.data.pedidos.push({
			_id: PEDIDO,
			estado: 'confirmado',
			usuario: VENDEDOR,
		});
		await register_package_delivery_exit(
			store,
			{
				_id: BULTO,
				name: 'BULTO-1',
				pedido: PEDIDO,
				contenido: [{ product: PRODUCTO, quantity: 4 }],
			},
			'evento-1',
			'2026-11-05T12:00:00.000Z',
		);
		expect(cantidades(store)).toEqual({ RUT: -1, GEN: 50 });
	});
});

describe('apartados POS anteriores a 13.119', () => {
	const APARTADO = '507f1f77bcf86cd799439081';

	function apartado_viejo(store: ReturnType<typeof store_con>, created_by: string) {
		store.data.products[0].existenciaApartada = 2;
		const ruta = store.data['inventory-stock-quant'].find((row) => row.ubicacion === ALM_RUTA);
		if (ruta) {
			ruta.cantidad_apartada = 2;
			ruta.cantidad_disponible = 1;
		}
		store.data['pos-tickets'] = [
			{
				_id: APARTADO,
				ticket_type: 'APARTADO',
				ticket_sequence: 'VIEJO-1',
				layaway_status: 'abierto',
				created_by,
				client_id: 'cli-1',
				subtotal: 10,
				total_paid: 1,
				items: [{ item_id: PRODUCTO, quantity: 2 }],
				is_active: true,
			},
		];
		store.data['inventory-movement'].push({
			documento_id: APARTADO,
			documento_tipo: 'pos-ticket',
			tipo_movimiento: 'apartado_logistica',
			producto: PRODUCTO,
			cantidad: 2,
			dedupe_key: `pos-layaway:${APARTADO}:reserve:${PRODUCTO}`,
		});
	}

	test('cancelar suelta lo apartado en el almacén del vendedor aunque el movimiento no traiga @ubicacion', async () => {
		const store = store_con([quant(ALM_RUTA, 3), quant(GENERAL, 50)]);
		apartado_viejo(store, VENDEDOR);
		await cancel_layaway(store, APARTADO);
		const ruta = store.data['inventory-stock-quant'].find((row) => row.ubicacion === ALM_RUTA);
		const general = store.data['inventory-stock-quant'].find((row) => row.ubicacion === GENERAL);
		expect(ruta?.cantidad_apartada).toBe(0);
		expect(ruta?.cantidad).toBe(3);
		expect(general?.cantidad_apartada ?? 0).toBe(0);
		expect(general?.cantidad).toBe(50);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(0);
	});

	test('liquidar descuenta el almacén del vendedor y suelta su apartado', async () => {
		const store = store_con([quant(ALM_RUTA, 3), quant(GENERAL, 50)]);
		apartado_viejo(store, VENDEDOR);
		const abono = await store.insert('pos-tickets', {
			_id: '507f1f77bcf86cd799439082',
			ticket_type: 'ABONO_APARTADO',
			original_ticket: APARTADO,
			subtotal: 9,
			created_by: CAJERO,
		});
		await register_layaway_effects(store, abono);
		expect(cantidades(store)).toEqual({ RUT: 1, GEN: 50 });
		const ruta = store.data['inventory-stock-quant'].find((row) => row.ubicacion === ALM_RUTA);
		expect(ruta?.cantidad_apartada).toBe(0);
		expect((await store.find_id('products', PRODUCTO))?.existencia).toBe(51);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(0);
	});

	test('sin almacén de vendedor ni de sucursal, cancelar no reescribe ubicaciones', async () => {
		const store = store_con([quant(ALM_RUTA, 3), quant(GENERAL, 50)]);
		apartado_viejo(store, CAJERO);
		await cancel_layaway(store, APARTADO);
		const ruta = store.data['inventory-stock-quant'].find((row) => row.ubicacion === ALM_RUTA);
		expect(ruta?.cantidad_apartada).toBe(2);
		expect(ruta?.cantidad).toBe(3);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(0);
	});
});

describe('existencia offline del almacén del vendedor', () => {
	test('trae lo libre de su almacén y la regla de negativos', async () => {
		const store = store_con([quant(ALM_RUTA, 7), quant(GENERAL, 50)]);
		const res = await read_offline_stock({ store, actor: { _id: VENDEDOR } } as never);
		expect(await res.json()).toEqual({
			almacen: { _id: ALM_RUTA, name: 'Camioneta ruta 1', codigo: 'RUT' },
			permitir_negativos: false,
			existencias: [{ producto: PRODUCTO, cantidad: 7, apartada: 0, disponible: 7 }],
		});
	});

	test('el disponible del almacén no baja de cero y la apartada es la de ahí', async () => {
		const fila = quant(ALM_RUTA, 1);
		fila.cantidad_apartada = 4;
		fila.cantidad_disponible = -3;
		const store = store_con([fila, quant(GENERAL, 5)]);
		const res = await read_offline_stock({ store, actor: { _id: VENDEDOR } } as never);
		const body = await res.json();
		expect(body.almacen._id).toBe(ALM_RUTA);
		expect(body.existencias).toEqual([
			{ producto: PRODUCTO, cantidad: -3, apartada: 4, disponible: 0 },
		]);
	});

	test('sin almacén asignado no restringe (existencias null)', async () => {
		const store = store_con([quant(GENERAL, 5)]);
		const res = await read_offline_stock({ store, actor: { _id: CAJERO } } as never);
		expect(await res.json()).toEqual({ almacen: null, permitir_negativos: false, existencias: null });
	});

	test('el almacén general incluye productos sin filas por ubicación', async () => {
		const store = store_con([], { existencia: 9 });
		const scope = await warehouse_scope(store, GENERAL);
		expect(await scope_stock_snapshot(store, scope!)).toEqual([
			{ producto: PRODUCTO, cantidad: 9, apartada: 0, disponible: 9 },
		]);
	});
});

describe('apartado al pasar a Por surtir', () => {
	test('confirma a Por surtir aparta las líneas del pedido', async () => {
		const store = store_con([quant(ALM_RUTA, 5), quant(GENERAL, 20)]);
		const pedido = {
			_id: PEDIDO,
			estado: 'por_surtir',
			almacen: ALM_RUTA,
			folio: 'F-A',
			articulos: [{ product: PRODUCTO, cantidad: 3 }],
		};
		store.data.pedidos = [{ ...pedido }];
		await after_pedido_mutate(store, 'update', pedido, { ...pedido, estado: 'confirmado' });
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(3);
		expect((await store.find_id('products', PRODUCTO))?.existencia).toBe(25);
		const holds = store.data['inventory-movement'].filter((row) => row.tipo_movimiento === 'apartado_logistica');
		expect(holds).toHaveLength(1);
		expect(holds[0]).toMatchObject({
			cantidad: 3,
			documento_id: PEDIDO,
			description: 'Apartado automático al pasar a Por surtir',
		});
	});

	test('al cancelar se libera el apartado', async () => {
		const store = store_con([quant(ALM_RUTA, 5)]);
		store.data.products[0].existenciaApartada = 3;
		const previo = {
			_id: PEDIDO,
			estado: 'por_surtir',
			almacen: ALM_RUTA,
			articulos: [{ product: PRODUCTO, cantidad: 3 }],
		};
		store.data['inventory-movement'] = [
			{
				_id: 'mov-apart',
				tipo_movimiento: 'apartado_logistica',
				documento_tipo: 'pedido',
				documento_id: PEDIDO,
				producto: PRODUCTO,
				cantidad: 3,
			},
		];
		await after_pedido_mutate(store, 'update', { ...previo, estado: 'cancelado' }, previo);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(0);
		expect(
			store.data['inventory-movement'].some((row) => row.tipo_movimiento === 'liberacion_logistica'),
		).toBe(true);
	});

	test('pasar a surtido libera el apartado y luego descuenta la existencia', async () => {
		const store = store_con([quant(ALM_RUTA, 5)]);
		store.data.products[0].existenciaApartada = 3;
		const previo = {
			_id: PEDIDO,
			estado: 'por_surtir',
			almacen: ALM_RUTA,
			folio: 'F-A',
			articulos: [{ product: PRODUCTO, cantidad: 3 }],
			usuario: VENDEDOR,
		};
		store.data['inventory-movement'] = [
			{
				_id: 'mov-apart',
				tipo_movimiento: 'apartado_logistica',
				documento_tipo: 'pedido',
				documento_id: PEDIDO,
				producto: PRODUCTO,
				cantidad: 3,
			},
		];
		await after_pedido_mutate(store, 'update', { ...previo, estado: 'surtido' }, previo);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(0);
		expect((await store.find_id('products', PRODUCTO))?.existencia).toBe(2);
		expect(cantidades(store)).toEqual({ RUT: 2 });
	});

	test('sin existencia suficiente no deja pasar a Por surtir', async () => {
		const store = store_con([quant(ALM_RUTA, 1)]);
		const pedido = {
			_id: PEDIDO,
			estado: 'por_surtir',
			almacen: ALM_RUTA,
			articulos: [{ product: PRODUCTO, cantidad: 3 }],
		};
		await expect(
			after_pedido_mutate(store, 'update', pedido, { ...pedido, estado: 'confirmado' }),
		).rejects.toThrow(/No hay inventario suficiente/);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBeUndefined();
	});

	test('sin existencia el cambio a Por surtir se rechaza antes de guardar', async () => {
		const store = store_con([quant(ALM_RUTA, 1)]);
		const previo = {
			_id: PEDIDO,
			estado: 'confirmado',
			almacen: ALM_RUTA,
			articulos: [{ product: PRODUCTO, cantidad: 3 }],
		};
		store.data.pedidos = [{ ...previo }];
		await expect(
			prepare_pedido_update(store, { estado: 'por_surtir' }, ADMIN, previo),
		).rejects.toThrow(/No hay inventario suficiente/);
		expect((await store.find_id('pedidos', PEDIDO))?.estado).toBe('confirmado');
		expect(store.data['inventory-movement']).toHaveLength(0);
	});

	test('lo que ya apartó otro pedido del almacén no se vuelve a apartar', async () => {
		const store = store_con([quant(ALM_RUTA, 1)]);
		store.data.products[0].existenciaApartada = 1;
		const OTRO = '507f1f77bcf86cd799439062';
		store.data.pedidos = [
			{ _id: OTRO, estado: 'por_surtir', almacen: ALM_RUTA, articulos: [{ product: PRODUCTO, cantidad: 1 }] },
		];
		store.data['inventory-movement'] = [
			{
				_id: 'mov-otro',
				tipo_movimiento: 'apartado_logistica',
				documento_tipo: 'pedido',
				documento_id: OTRO,
				producto: PRODUCTO,
				cantidad: 1,
			},
		];
		const previo = {
			_id: PEDIDO,
			estado: 'confirmado',
			almacen: ALM_RUTA,
			articulos: [{ product: PRODUCTO, cantidad: 1 }],
		};
		await expect(
			prepare_pedido_update(store, { estado: 'por_surtir' }, ADMIN, previo),
		).rejects.toThrow(/No hay inventario suficiente/);
	});

	test('regresar a Confirmado no exige existencia', async () => {
		const store = store_con([quant(ALM_RUTA, 0)]);
		const previo = {
			_id: PEDIDO,
			estado: 'surtiendo',
			almacen: ALM_RUTA,
			articulos: [{ product: PRODUCTO, cantidad: 3 }],
		};
		const out = await prepare_pedido_update(store, { estado: 'confirmado' }, ADMIN, previo);
		expect(out.estado).toBe('confirmado');
	});

	test('la existencia offline descuenta lo apartado por pedidos del almacén', async () => {
		const store = store_con([quant(ALM_RUTA, 5), quant(GENERAL, 20)]);
		store.data.products[0].existenciaApartada = 2;
		store.data.pedidos = [
			{ _id: PEDIDO, estado: 'por_surtir', almacen: ALM_RUTA, articulos: [{ product: PRODUCTO, cantidad: 2 }] },
		];
		store.data['inventory-movement'] = [
			{
				_id: 'mov-apart',
				tipo_movimiento: 'apartado_logistica',
				documento_tipo: 'pedido',
				documento_id: PEDIDO,
				producto: PRODUCTO,
				cantidad: 2,
			},
		];
		const res = await read_offline_stock({ store, actor: { _id: VENDEDOR } } as never);
		const body = await res.json();
		expect(body.existencias).toEqual([
			{ producto: PRODUCTO, cantidad: 3, apartada: 2, disponible: 3 },
		]);
	});
});


describe('#383: pedido con un producto que después se desactivó', () => {
	const NUEVO = '507f1f77bcf86cd799439015';
	function escenario() {
		const store = store_con([quant(ALM_RUTA, 10), { ...quant(ALM_RUTA, 20), _id: 'q-nuevo', producto: NUEVO }]);
		store.data.products[0].existenciaApartada = 3;
		store.data.products[0].is_active = false;
		store.data.products.push({
			_id: NUEVO,
			name: 'Tubo',
			codigo: 'TUB-1',
			existencia: 20,
			is_active: false,
		});
		const previo = {
			_id: PEDIDO,
			estado: 'por_surtir',
			almacen: ALM_RUTA,
			articulos: [{ product: PRODUCTO, cantidad: 3 }],
		};
		store.data.pedidos = [{ ...previo }];
		store.data['inventory-movement'] = [
			{
				_id: 'mov-apart',
				tipo_movimiento: 'apartado_logistica',
				documento_tipo: 'pedido',
				documento_id: PEDIDO,
				producto: PRODUCTO,
				cantidad: 3,
			},
		];
		return { store, previo };
	}

	test('guardar el pedido con la línea inactiva existente', async () => {
		const { store, previo } = escenario();
		const cambios = { observaciones: 'Entregar temprano', articulos: previo.articulos };
		const out = await prepare_pedido_update(store, cambios, ADMIN, previo);
		await after_pedido_mutate(store, 'update', { ...previo, ...out }, previo);
		expect(out.observaciones).toBe('Entregar temprano');
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(3);
		expect(store.data['inventory-movement']).toHaveLength(1);
	});

	test('quitar la línea inactiva libera su apartado', async () => {
		const { store, previo } = escenario();
		const out = await prepare_pedido_update(store, { articulos: [] }, ADMIN, previo);
		await after_pedido_mutate(store, 'update', { ...previo, ...out }, previo);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(0);
		expect(
			store.data['inventory-movement'].filter((row) => row.tipo_movimiento === 'liberacion_logistica'),
		).toMatchObject([{ producto: PRODUCTO, cantidad: 3 }]);
	});

	test('agregar una línea con producto inactivo se rechaza nombrando el producto', async () => {
		const { store, previo } = escenario();
		const articulos = [...previo.articulos, { product: NUEVO, cantidad: 1 }];
		await expect(prepare_pedido_update(store, { articulos }, ADMIN, previo)).rejects.toThrow(
			'No se puede agregar Tubo (TUB-1): ya no existe o está inactivo',
		);
	});

	test('agregar un producto activo aparta solo ese y conserva la línea inactiva', async () => {
		const { store, previo } = escenario();
		store.data.products[1].is_active = true;
		const articulos = [...previo.articulos, { product: NUEVO, cantidad: 2 }];
		const out = await prepare_pedido_update(store, { articulos }, ADMIN, previo);
		await after_pedido_mutate(store, 'update', { ...previo, ...out }, previo);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(3);
		expect((await store.find_id('products', NUEVO))?.existenciaApartada).toBe(2);
	});
});

describe('#217: producto con lote y línea sin lote al pasar a Por surtir', () => {
	const OTRO = '507f1f77bcf86cd799439063';
	const con_lote = (ubicacion: string, cantidad: number, lote: string) => ({
		...quant(ubicacion, cantidad),
		_id: `q-${ubicacion}-${lote}`,
		lote_codigo: lote,
		fecha_caducidad: '2026-12-31',
	});
	const previo = {
		_id: PEDIDO,
		folio_interno: 27014,
		estado: 'confirmado',
		almacen: ALM_RUTA,
		articulos: [{ product: PRODUCTO, cantidad: 1 }],
	};
	function escenario(otro_pedido_aparta: boolean) {
		// Como en pruebas: 1 pieza en el almacén del pedido y 2 en otro almacén hermano.
		const store = store_con([con_lote(ALM_RUTA, 1, 'PRUEBA-A'), con_lote(ALM_CENTRO_A1, 2, 'PRUEBA-A')]);
		Object.assign(store.data.products[0], { maneja_lote: true, tiene_caducidad: true });
		store.data.pedidos = [{ ...previo }];
		if (otro_pedido_aparta) {
			store.data.products[0].existenciaApartada = 1;
			store.data.pedidos.push({
				_id: OTRO,
				folio_interno: 27011,
				estado: 'por_surtir',
				almacen: ALM_RUTA,
				articulos: [{ product: PRODUCTO, cantidad: 1 }],
			});
			store.data['inventory-movement'] = [
				{
					_id: 'mov-27011',
					tipo_movimiento: 'apartado_logistica',
					documento_tipo: 'pedido',
					documento_id: OTRO,
					producto: PRODUCTO,
					cantidad: 1,
				},
			];
		}
		return store;
	}

	test('la línea sin lote sí cuenta la existencia por lote del almacén', async () => {
		const store = escenario(false);
		const out = await prepare_pedido_update(store, { estado: 'por_surtir' }, ADMIN, previo);
		expect(out.estado).toBe('por_surtir');
	});

	test('si otro pedido ya apartó la pieza, el error dice cuánto hay y qué pedido la tiene', async () => {
		const store = escenario(true);
		await expect(
			prepare_pedido_update(store, { estado: 'por_surtir' }, ADMIN, previo),
		).rejects.toThrow(
			'No hay inventario suficiente para apartar 1 de Codo: en Camioneta ruta 1 hay 1 y 1 ya está apartada por el pedido 27011.',
		);
		expect((await store.find_id('pedidos', PEDIDO))?.estado).toBe('confirmado');
		expect(store.data['inventory-movement']).toHaveLength(1);
	});
});

describe('confirmar el pedido', () => {
	const vendedor = { _id: VENDEDOR, almacen: ALM_RUTA } as ImperiumDoc;
	const OTRO = '507f1f77bcf86cd799439062';

	function store_apartado_por_otro() {
		const store = store_con([quant(ALM_RUTA, 1), quant(GENERAL, 50)]);
		store.data.products[0].existenciaApartada = 1;
		store.data.pedidos = [
			{ _id: OTRO, estado: 'por_surtir', almacen: ALM_RUTA, articulos: [{ product: PRODUCTO, cantidad: 1 }] },
		];
		store.data['inventory-movement'] = [
			{
				_id: 'mov-otro',
				tipo_movimiento: 'apartado_logistica',
				documento_tipo: 'pedido',
				documento_id: OTRO,
				producto: PRODUCTO,
				cantidad: 1,
			},
		];
		return store;
	}

	test('el alta confirmada sin existencia disponible en su almacén se rechaza sin consumir folio', async () => {
		const store = store_apartado_por_otro();
		let folios = 0;
		store.next_auto_increment = async () => ++folios;
		await expect(
			prepare_pedido_create(
				store,
				{ estado: 'confirmado', articulos: [{ product: PRODUCTO, cantidad: 99, precio: 10 }] },
				vendedor,
			),
		).rejects.toThrow(
			'No se puede confirmar el pedido: no hay existencia disponible en el almacén para Codo (pide 99, hay 0).',
		);
		expect(folios).toBe(0);
		expect(store.data.pedidos).toHaveLength(1);
		expect(store.data['inventory-movement']).toHaveLength(1);
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(1);
	});

	test('el alta confirmada con precio 0 se rechaza', async () => {
		const store = store_con([quant(ALM_RUTA, 5)]);
		await expect(
			prepare_pedido_create(
				store,
				{ estado: 'confirmado', articulos: [{ product: PRODUCTO, cantidad: 1, precio: 0 }] },
				vendedor,
			),
		).rejects.toThrow('No se puede confirmar el pedido: el precio debe ser mayor a 0 en Codo.');
	});

	test('con existencia y precio el alta confirmada pasa', async () => {
		const store = store_con([quant(ALM_RUTA, 2), quant(GENERAL, 50)]);
		const out = await prepare_pedido_create(
			store,
			{ estado: 'confirmado', articulos: [{ product: PRODUCTO, cantidad: 2, precio: 10 }] },
			vendedor,
		);
		expect(out).toMatchObject({ estado: 'confirmado', almacen: ALM_RUTA, total: 20 });
	});

	test('el alta en borrador no exige existencia ni precio', async () => {
		const store = store_apartado_por_otro();
		const out = await prepare_pedido_create(
			store,
			{ estado: 'borrador', articulos: [{ product: PRODUCTO, cantidad: 99, precio: 0 }] },
			vendedor,
		);
		expect(out.estado).toBe('borrador');
	});

	test('pasar de borrador a confirmado valida precio y existencia', async () => {
		const previo = {
			_id: PEDIDO,
			estado: 'borrador',
			almacen: ALM_RUTA,
			usuario: VENDEDOR,
			articulos: [{ product: PRODUCTO, cantidad: 99, precio: 0 }],
		};
		const sin_existencia = store_apartado_por_otro();
		await expect(
			prepare_pedido_update(sin_existencia, { estado: 'confirmado' }, vendedor, previo),
		).rejects.toThrow('el precio debe ser mayor a 0 en Codo');
		await expect(
			prepare_pedido_update(
				sin_existencia,
				{ estado: 'confirmado', articulos: [{ product: PRODUCTO, cantidad: 99, precio: 10 }] },
				vendedor,
				previo,
			),
		).rejects.toThrow('Codo (pide 99, hay 0)');
		const con_existencia = store_con([quant(ALM_RUTA, 3)]);
		const out = await prepare_pedido_update(
			con_existencia,
			{ estado: 'confirmado', articulos: [{ product: PRODUCTO, cantidad: 2, precio: 10 }] },
			vendedor,
			previo,
		);
		expect(out.estado).toBe('confirmado');
	});

	test('editar un pedido ya confirmado no vuelve a validar la confirmación', async () => {
		const store = store_apartado_por_otro();
		const previo = {
			_id: PEDIDO,
			estado: 'confirmado',
			almacen: ALM_RUTA,
			articulos: [{ product: PRODUCTO, cantidad: 99, precio: 0 }],
		};
		const out = await prepare_pedido_update(store, { estado: 'confirmado', observaciones: 'x' }, ADMIN, previo);
		expect(out.estado).toBe('confirmado');
	});

	test('con existencia negativa permitida confirma sin existencia, pero no sin precio', async () => {
		const store = store_con([quant(ALM_RUTA, 0)], { negativos: true });
		const out = await prepare_pedido_create(
			store,
			{ estado: 'confirmado', articulos: [{ product: PRODUCTO, cantidad: 99, precio: 10 }] },
			vendedor,
		);
		expect(out.estado).toBe('confirmado');
		await expect(
			prepare_pedido_create(
				store,
				{ estado: 'confirmado', articulos: [{ product: PRODUCTO, cantidad: 1, precio: 0 }] },
				vendedor,
			),
		).rejects.toThrow('el precio debe ser mayor a 0');
	});

	test('sync offline: sin precio ni existencia no se pierde, llega confirmado con aviso', async () => {
		const store = store_con([quant(ALM_RUTA, 1), quant(GENERAL, 50)]);
		const res = await pedidos_sync_offline({
			store,
			actor: vendedor,
			body: {
				pedidos: [
					{
						offline_uuid: 'u-sp',
						folio: 'F-sp',
						estado: 'confirmado',
						articulos: [{ product: PRODUCTO, cantidad: 3, precio: 0 }],
					},
				],
			},
		} as never);
		const out = (await res.json()) as {
			resultados: Array<{ status: string; estado?: string; aviso?: string }>;
		};
		expect(out.resultados[0]).toMatchObject({ status: 'creado', estado: 'confirmado' });
		expect(out.resultados[0].aviso).toBe(
			'El pedido F-sp se confirmó sin existencia suficiente: Codo (pide 3, hay 1). ' +
				'El pedido F-sp se confirmó sin precio en: Codo.',
		);
		expect(store.data.pedidos.map((p) => p.estado)).toEqual(['confirmado']);
	});
});

describe('por_surtir con faltante de existencia', () => {
	const vendedor = { _id: VENDEDOR, almacen: ALM_RUTA } as ImperiumDoc;

	test('sin flag, el alta por_surtir sin existencia se rechaza', async () => {
		const store = store_con([quant(ALM_RUTA, 0)]);
		await expect(
			prepare_pedido_create(
				store,
				{ estado: 'por_surtir', articulos: [{ product: PRODUCTO, cantidad: 3, precio: 10 }] },
				vendedor,
			),
		).rejects.toThrow('No hay inventario suficiente para apartar');
	});

	test('con permitir_faltante crea por_surtir, aparta solo lo disponible y anota el faltante', async () => {
		const store = store_con([quant(ALM_RUTA, 1), quant(GENERAL, 50)]);
		const out = await prepare_pedido_create(
			store,
			{ estado: 'por_surtir', articulos: [{ product: PRODUCTO, cantidad: 3, precio: 10 }] },
			vendedor,
			{ permitir_faltante: true },
		);
		expect(out.estado).toBe('por_surtir');
		expect(String(out.observaciones ?? '')).toContain('Faltan 2 · hay 1');
		const linea = (out.articulos as ImperiumDoc[])[0];
		expect(String(linea.observaciones ?? '')).toBe('Faltan 2 · hay 1');
		await after_pedido_mutate(store, 'create', { ...out, _id: PEDIDO }, null, {
			permitir_faltante: true,
		});
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada).toBe(1);
		expect(store.data['inventory-movement']).toHaveLength(1);
		expect(store.data['inventory-movement'][0]).toMatchObject({
			tipo_movimiento: 'apartado_logistica',
			cantidad: 1,
			documento_id: PEDIDO,
		});
	});

	test('con permitir_faltante y existencia 0 crea por_surtir sin apartar', async () => {
		const store = store_con([quant(ALM_RUTA, 0)]);
		const out = await prepare_pedido_create(
			store,
			{ estado: 'por_surtir', articulos: [{ product: PRODUCTO, cantidad: 2, precio: 10 }] },
			vendedor,
			{ permitir_faltante: true },
		);
		expect(out.estado).toBe('por_surtir');
		expect(String(out.observaciones ?? '')).toContain('Faltan 2 · hay 0');
		await after_pedido_mutate(store, 'create', { ...out, _id: PEDIDO }, null, {
			permitir_faltante: true,
		});
		expect((await store.find_id('products', PRODUCTO))?.existenciaApartada ?? 0).toBe(0);
		expect(store.data['inventory-movement'] ?? []).toHaveLength(0);
	});
});

describe('A5: almacén de canal externo', () => {
	test('scope_stock no cuenta el canal en otro almacén y sí en el suyo', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 3), quant(CANAL_FULL_A1, 10), quant(GENERAL, 50)]);
		const producto = (await store.find_id('products', PRODUCTO))!;
		const scope_centro = await warehouse_scope(store, ALM_CENTRO);
		expect(await scope_stock(store, producto, scope_centro!, { libre: true })).toBe(3);
		const scope_canal = await warehouse_scope(store, CANAL_FULL);
		expect(await scope_stock(store, producto, scope_canal!, { libre: true })).toBe(10);
	});

	test('la existencia se ve separada en propio y canal', async () => {
		const store = store_con([quant(ALM_CENTRO_A1, 3), quant(CANAL_FULL_A1, 10), quant(GENERAL, 50)]);
		const producto = (await store.find_id('products', PRODUCTO))!;
		expect(await stock_propio_y_canal(store, producto)).toEqual({
			propio: 53,
			canal: 10,
			total: 63,
			propio_disponible: 53,
			canal_disponible: 10,
		});
	});

	test('el POS no vende existencia que solo está en el canal', async () => {
		const store = store_con([quant(CANAL_FULL_A1, 10)]);
		// Con almacén de sucursal: en Centro no hay nada propio.
		await expect(
			assert_pos_ticket_stock(store, {
				ticket_type: 'VENTA',
				pos_session: SESION_CENTRO,
				items: [{ item_id: PRODUCTO, quantity: 3 }],
			}),
		).rejects.toThrow(/No se puede vender en Almacén Centro/);
		// Sin almacén asignado: el disponible global tampoco cuenta el canal.
		await expect(
			assert_pos_ticket_stock(store, {
				ticket_type: 'VENTA',
				pos_session: SESION_NORTE,
				created_by: CAJERO,
				items: [{ item_id: PRODUCTO, quantity: 1 }],
			}),
		).rejects.toThrow(/hay 0/);
	});

	test('el POS no vende si el almacén asignado es el canal', async () => {
		const store = store_con([quant(CANAL_FULL_A1, 10)]);
		const vend_canal = '507f1f77bcf86cd799439060';
		store.data.user.push({ _id: vend_canal, name: 'Vendedor Full', almacen: CANAL_FULL });
		await expect(
			assert_pos_ticket_stock(store, {
				ticket_type: 'VENTA',
				pos_session: SESION_NORTE,
				created_by: vend_canal,
				items: [{ item_id: PRODUCTO, quantity: 1 }],
			}),
		).rejects.toThrow(/No se puede vender en el POS desde ML Full/);
	});

	test('traslado manual desde o hacia el canal está prohibido; por sincronización sí', async () => {
		const store = store_con([quant(CANAL_FULL_A1, 4), quant(ALM_RUTA, 2)]);
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: CANAL_FULL_A1,
				ubicacion_destino: ALM_RUTA,
				cantidad: 2,
			}),
		).rejects.toThrow(/trasladar a mano desde .*canal externo/);
		await expect(
			register_internal_transfer(store, {
				producto: PRODUCTO,
				ubicacion_origen: ALM_RUTA,
				ubicacion_destino: CANAL_FULL_A1,
				cantidad: 1,
			}),
		).rejects.toThrow(/trasladar a mano hacia .*canal externo/);
		await expect(
			register_full_warehouse_transfer(store, {
				ubicacion_origen: CANAL_FULL,
				ubicacion_destino: ALM_RUTA,
			}),
		).rejects.toThrow(/trasladar a mano desde/);
		expect(store.data['inventory-movement']).toHaveLength(0);

		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: CANAL_FULL_A1,
			ubicacion_destino: ALM_RUTA,
			cantidad: 3,
			via_sincronizacion: true,
		});
		expect(cantidades(store)).toMatchObject({ 'MLFULL1-A1': 1, RUT: 5 });
	});

	test('el traslado a la ubicación de tránsito por cuenta sí es manual', async () => {
		const store = store_con([quant(ALM_RUTA, 4)]);
		await register_internal_transfer(store, {
			producto: PRODUCTO,
			ubicacion_origen: ALM_RUTA,
			ubicacion_destino: TRANSITO_FULL,
			cantidad: 2,
		});
		expect(cantidades(store)).toMatchObject({ RUT: 2, TRFULL1: 2 });
	});
});

