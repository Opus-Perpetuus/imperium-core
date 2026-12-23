import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { ImperiumDoc } from './envelope.ts';
import extra_routes from './extra-routes.json';
import {
	EXTRAS_VENTA_ACCESS_RIGHTS,
	ensure_extras_venta_access,
	extras_aplicables,
	extras_venta_offline,
	normalize_extra_venta,
	prepare_extra_venta_write,
} from './extras-venta.ts';
import {
	extras_aplicables_a,
	extras_de_carrito,
	importe_extras,
	linea_extra,
	precio_unitario_extra,
	recalcular_extras,
} from './offline/extras-venta-linea.ts';
import { pos_ticket_online_body } from './offline/pos-ticket-body.ts';
import { prepare_pedido_create } from './pedidos-flow.ts';
import { quote_lookup } from './pos-quote.ts';
import { normalize_pos_runtime_state, prepare_pos_ticket_create } from './pos-session-flow.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc;

function memory_store(seed: Record<string, Row[]>) {
	const data = seed;
	const matches = (row: Row, where?: Record<string, unknown>) =>
		!where || Object.entries(where).every(([k, v]) => row[k] === v);
	let n = 0;
	return {
		data,
		has: (r: string) => Object.hasOwn(data, r),
		async find_id(r: string, id: string) {
			return (data[r] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(r: string, where: Record<string, unknown>) {
			return (data[r] ?? []).find((row) => matches(row, where)) ?? null;
		},
		async *scan(r: string, o: { where?: Record<string, unknown> } = {}) {
			yield (data[r] ?? []).filter((row) => matches(row, o.where));
		},
		async insert(r: string, doc: Row) {
			const row = { ...doc, _id: `id-${++n}` };
			(data[r] ??= []).push(row);
			return row;
		},
		async next_auto_increment() {
			return ++n;
		},
	} as unknown as ImperiumStore & { data: Record<string, Row[]> };
}

const garantia: Row = {
	_id: 'x-garantia',
	name: 'Garantía extendida 12 meses',
	tipo: 'garantia_extendida',
	precio_modo: 'porcentaje',
	precio_valor: 10,
	duracion_meses: 12,
	alcance: 'seleccion',
	productos: [],
	categorias: ['cat-tv'],
	is_active: true,
};
const mantenimiento: Row = {
	_id: 'x-mant',
	name: 'Mantenimiento',
	tipo: 'mantenimiento',
	precio_modo: 'fijo',
	precio_valor: 250,
	duracion_meses: null,
	alcance: 'seleccion',
	productos: ['p-lavadora'],
	categorias: [],
	is_active: true,
};
const instalacion: Row = {
	_id: 'x-todos',
	name: 'Instalación',
	tipo: 'otro',
	precio_modo: 'fijo',
	precio_valor: 99.5,
	alcance: 'todos',
	is_active: true,
};
const apagado: Row = { ...instalacion, _id: 'x-off', name: 'Apagado', is_active: false };

const products: Row[] = [
	{ _id: 'p-tv', name: 'TV 55', categoria: 'cat-tv', costoVenta: 8000 },
	{ _id: 'p-lavadora', name: 'Lavadora', categoria: 'cat-linea-blanca', costoVenta: 6000 },
	{ _id: 'p-cable', name: 'Cable', categoria: 'cat-accesorios', costoVenta: 120 },
];

describe('catálogo: validación', () => {
	const base = { name: 'Garantía', tipo: 'garantia_extendida', precio_modo: 'fijo', precio_valor: 500 };

	test('normaliza un extra válido con alcance «todos» por omisión', () => {
		expect(normalize_extra_venta({ ...base, duracion_meses: '24', productos: '' })).toEqual({
			...base,
			duracion_meses: 24,
			alcance: 'todos',
			productos: [],
			categorias: [],
		});
	});

	test.each([
		[{ ...base, name: ' ' }, 'nombre'],
		[{ ...base, tipo: 'regalo' }, 'Tipo de extra inválido'],
		[{ ...base, precio_modo: 'doble' }, 'Modo de precio inválido'],
		[{ ...base, precio_valor: -1 }, 'mayor o igual a 0'],
		[{ ...base, precio_valor: 'abc' }, 'mayor o igual a 0'],
		[{ ...base, precio_modo: 'porcentaje', precio_valor: 120 }, 'entre 0 y 100'],
		[{ ...base, duracion_meses: -3 }, 'meses'],
		[{ ...base, duracion_meses: 1.5 }, 'meses'],
		[{ ...base, alcance: 'algunos' }, 'Alcance inválido'],
		[{ ...base, alcance: 'seleccion' }, 'al menos un producto o una categoría'],
	])('rechaza datos inválidos (%#)', (doc, message) => {
		expect(() => normalize_extra_venta(doc as Row)).toThrow(message);
	});

	test('acepta porcentaje de 0 a 100 y guarda ids de producto y categoría', () => {
		const out = normalize_extra_venta({
			...base,
			precio_modo: 'porcentaje',
			precio_valor: 100,
			alcance: 'seleccion',
			productos: [{ _id: 'p-tv' }, 'p-tv'],
			categorias: '["cat-tv"]',
		});
		expect([out.precio_valor, out.productos, out.categorias]).toEqual([100, ['p-tv'], ['cat-tv']]);
	});

	test('una edición parcial se valida contra el registro previo', () => {
		const previo = normalize_extra_venta({ ...base, _id: 'x1' });
		expect(prepare_extra_venta_write({ is_active: false }, previo)).toMatchObject({
			is_active: false,
			name: 'Garantía',
			tipo: 'garantia_extendida',
		});
		expect(() => prepare_extra_venta_write({ precio_valor: -5 }, previo)).toThrow('mayor o igual a 0');
	});

	test('el CRUD valida alta, reemplazo y edición parcial', () => {
		const src = readFileSync(new URL('./crud.ts', import.meta.url), 'utf8');
		expect(src.match(/prepare_extra_venta_write\(/g)).toHaveLength(3);
	});
});

describe('extras aplicables a un producto', () => {
	const store = memory_store({ products, 'extras-venta': [garantia, mantenimiento, instalacion, apagado] });
	const nombres = (rows: Row[]) => rows.map((row) => row._id).sort();

	test('por categoría, por producto y para todos; los inactivos no', async () => {
		expect(nombres(await extras_aplicables(store, 'p-tv'))).toEqual(['x-garantia', 'x-todos']);
		expect(nombres(await extras_aplicables(store, 'p-lavadora'))).toEqual(['x-mant', 'x-todos']);
		expect(nombres(await extras_aplicables(store, 'p-cable'))).toEqual(['x-todos']);
		expect(await extras_aplicables(store, '')).toEqual([]);
	});

	test('precio fijo y porcentaje sobre el precio del producto (o el que se pase)', async () => {
		const tv = await extras_aplicables(store, 'p-tv');
		expect(tv.find((row) => row._id === 'x-garantia')?.precio_unitario).toBe(800);
		const con_precio = await extras_aplicables(store, 'p-tv', 7499.99);
		expect(con_precio.find((row) => row._id === 'x-garantia')?.precio_unitario).toBe(750);
		expect(con_precio.find((row) => row._id === 'x-todos')?.precio_unitario).toBe(99.5);
	});

	test('sin catálogo instalado no hay extras', async () => {
		expect(await extras_aplicables(memory_store({ products }), 'p-tv')).toEqual([]);
	});

	test('la descarga offline solo trae activos y basta para resolver sin conexión', async () => {
		const offline = await extras_venta_offline(store);
		expect(nombres(offline)).toEqual(['x-garantia', 'x-mant', 'x-todos']);
		expect(nombres(extras_aplicables_a(offline, { _id: 'p-tv', categoria: { _id: 'cat-tv' } }))).toEqual([
			'x-garantia',
			'x-todos',
		]);
	});

	test('las rutas de aplicables y de descarga offline existen', () => {
		const rutas = (extra_routes as Array<{ resource: string; method: string; path: string; action: string }>).filter(
			(r) => r.resource === 'extras-venta',
		);
		expect(rutas.map((r) => `${r.method} ${r.path} ${r.action}`).sort()).toEqual([
			'get /aplicables read_aplicables',
			'get /offline/sincronizar sync_offline',
		]);
	});
});

describe('línea de extra', () => {
	test('fijo × cantidad y porcentaje con redondeo a centavos', () => {
		expect(precio_unitario_extra(mantenimiento, 6000)).toBe(250);
		expect(precio_unitario_extra(garantia, 333.33)).toBe(33.33);
		expect(linea_extra(garantia, 8000, 2)).toEqual({
			extra_id: 'x-garantia',
			nombre: 'Garantía extendida 12 meses',
			tipo: 'garantia_extendida',
			precio_modo: 'porcentaje',
			precio_valor: 10,
			duracion_meses: 12,
			precio_unitario: 800,
			cantidad: 2,
			importe: 1600,
		});
	});

	test('recalcular ignora basura y sigue el precio y la cantidad de la línea', () => {
		const guardadas = [linea_extra(garantia, 8000, 1), { nombre: 'sin id' }, null];
		const extras = recalcular_extras(guardadas, 7000, 3);
		expect(extras).toHaveLength(1);
		expect([extras[0].precio_unitario, extras[0].importe]).toEqual([700, 2100]);
		expect(importe_extras(extras)).toBe(2100);
		expect(recalcular_extras('no-json', 1, 1)).toEqual([]);
	});
});

const session = {
	_id: 'ses-1',
	status: 'abierta',
	is_active: true,
	on_use: true,
	created_by: 'u1',
};

describe('ticket POS con extras', () => {
	const venta = (items: Row[], subtotal: number): Row => ({
		ticket_type: 'VENTA',
		ticket_sequence: 'CAJA-1-1',
		pos_session: 'ses-1',
		subtotal,
		total_paid: subtotal,
		change: 0,
		items,
	});

	test('guarda el detalle del extra ligado a la línea y lo recalcula', async () => {
		const store = memory_store({ 'pos-session': [session], 'pos-tickets': [] });
		const extra = { ...linea_extra(garantia, 8000, 1), importe: 1 };
		const items = [{ item_id: 'p-tv', quantity: 2, unit_price: 8000, total: 16000, extras: [extra] }];
		const out = await prepare_pos_ticket_create(store, venta(items, 17600), { _id: 'u1' });
		const [linea] = out.items as Row[];
		expect(linea.extras).toEqual([linea_extra(garantia, 8000, 2)]);
		expect(out.subtotal).toBe(17600);
	});

	test('un ticket sin extras queda igual', async () => {
		const store = memory_store({ 'pos-session': [session], 'pos-tickets': [] });
		const items = [{ item_id: 'p-cable', quantity: 1, unit_price: 120, total: 120 }];
		const out = await prepare_pos_ticket_create(store, venta(items, 120), { _id: 'u1' });
		expect(out.items).toEqual(items);
	});

	test('el cuerpo offline conserva los extras y no agrega la llave si no hay', () => {
		const extras = [linea_extra(mantenimiento, 6000, 1)];
		const body = pos_ticket_online_body({
			items: [
				{ item_id: { _id: 'p-lavadora' }, quantity: 1, unit_price: 6000, total: 6000, price_origin: 'original', extras },
				{ item_id: 'p-cable', quantity: 1, unit_price: 120, total: 120, price_origin: 'original', extras: [] },
			],
		});
		expect(body.items).toEqual([
			{ item_id: 'p-lavadora', quantity: 1, total: 6000, unit_price: 6000, price_origin: 'original', extras },
			{ item_id: 'p-cable', quantity: 1, total: 120, unit_price: 120, price_origin: 'original' },
		]);
	});
});

describe('pedido con extras', () => {
	const ADMIN = { _id: 'admin', name: 'admin' };
	const store = () => memory_store({ 'lista-de-precios': [{ _id: 'lista-1', iva: 16 }] });

	test('el importe del pedido suma los extras de cada partida y el IVA los incluye', async () => {
		const pedido = await prepare_pedido_create(
			store(),
			{
				estado: 'borrador',
				listaDePreciosId: 'lista-1',
				articulos: [
					{ product: 'p-tv', cantidad: 2, precio: 8000, extras: [linea_extra(garantia, 1, 1)] },
					{ product: 'p-cable', cantidad: 1, precio: 120 },
				],
			},
			ADMIN,
		);
		const [tv, cable] = pedido.articulos as Row[];
		expect(tv.importe).toBe(16000);
		expect(tv.extras).toEqual([linea_extra(garantia, 8000, 2)]);
		expect('extras' in cable).toBe(false);
		expect([pedido.importe, pedido.iva, pedido.total]).toEqual([17720, 2835.2, 20555.2]);
	});

	test('con catálogo el precio del extra es el vigente; uno que ya no existe conserva lo guardado', async () => {
		const borrado = { _id: 'x-borrado', name: 'Póliza vieja', tipo: 'otro', precio_modo: 'fijo', precio_valor: 300 };
		const con_catalogo = memory_store({
			'lista-de-precios': [{ _id: 'lista-1', iva: 0 }],
			'extras-venta': [{ ...garantia, precio_valor: 15 }],
		});
		const pedido = await prepare_pedido_create(
			con_catalogo,
			{
				estado: 'borrador',
				listaDePreciosId: 'lista-1',
				articulos: [
					{
						product: 'p-tv',
						cantidad: 2,
						precio: 8000,
						extras: [linea_extra({ ...garantia, precio_valor: 1 }, 8000, 2), linea_extra(borrado, 8000, 2)],
					},
				],
			},
			ADMIN,
		);
		const [tv] = pedido.articulos as Row[];
		expect(tv.extras).toEqual([linea_extra({ ...garantia, precio_valor: 15 }, 8000, 2), linea_extra(borrado, 8000, 2)]);
		expect(pedido.importe).toBe(16000 + 2400 + 600);
	});

	test('si el catálogo no se puede leer el pedido se guarda con los extras como llegaron', async () => {
		const roto = memory_store({ 'lista-de-precios': [{ _id: 'lista-1', iva: 0 }], 'extras-venta': [] });
		const scan = roto.scan.bind(roto);
		roto.scan = (async function* (r: string, o?: Record<string, unknown>) {
			if (r === 'extras-venta') throw new Error('sin tabla');
			yield* scan(r, o);
		}) as typeof roto.scan;
		const pedido = await prepare_pedido_create(
			roto,
			{ estado: 'borrador', listaDePreciosId: 'lista-1', articulos: [{ product: 'p-tv', cantidad: 1, precio: 8000, extras: [garantia] }] },
			ADMIN,
		);
		expect((pedido.articulos as Row[])[0].extras).toEqual([linea_extra(garantia, 8000, 1)]);
		expect(pedido.importe).toBe(8800);
	});

	test('sin extras los totales son los de siempre', async () => {
		const pedido = await prepare_pedido_create(
			store(),
			{ estado: 'borrador', listaDePreciosId: 'lista-1', articulos: [{ product: 'p-cable', cantidad: 3, precio: 120 }] },
			ADMIN,
		);
		expect(pedido.articulos).toEqual([{ product: 'p-cable', cantidad: 3, precio: 120, importe: 360 }]);
		expect([pedido.importe, pedido.iva, pedido.total]).toEqual([360, 57.6, 417.6]);
	});
});

describe('extras con valores inválidos fuera de catálogo', () => {
	const fuera = { _id: 'x-fuera', name: 'Póliza', tipo: 'otro', precio_modo: 'fijo', precio_valor: 100 };
	const invalidos: [string, Row][] = [
		['precio negativo', { ...fuera, precio_valor: -500 }],
		['precio NaN', { ...fuera, precio_valor: 'NaN' }],
		['precio Infinity', { ...fuera, precio_valor: 'Infinity' }],
		['precio que desborda', { ...fuera, precio_valor: '1e999' }],
		['porcentaje negativo', { ...fuera, precio_modo: 'porcentaje', precio_valor: -10 }],
		['porcentaje mayor a 100', { ...fuera, precio_modo: 'porcentaje', precio_valor: 150 }],
	];
	const ADMIN = { _id: 'admin', name: 'admin' };
	const pedido = (articulo: Row, catalogo: Row[] | null) => {
		const store = memory_store({
			'lista-de-precios': [{ _id: 'lista-1', iva: 16 }],
			...(catalogo ? { 'extras-venta': catalogo } : {}),
		});
		return prepare_pedido_create(store, { estado: 'borrador', listaDePreciosId: 'lista-1', articulos: [articulo] }, ADMIN);
	};
	const ticket = (item: Row) =>
		prepare_pos_ticket_create(
			memory_store({ 'pos-session': [session], 'pos-tickets': [] }),
			{ ticket_type: 'VENTA', ticket_sequence: 'CAJA-1-1', pos_session: 'ses-1', subtotal: 8000, total_paid: 8000, change: 0, items: [item] },
			{ _id: 'u1' },
		);

	for (const [caso, extra] of invalidos) {
		test(`pedido: ${caso} se descarta y no toca importe, IVA ni total`, async () => {
			for (const catalogo of [[garantia], null]) {
				const out = await pedido({ product: 'p-tv', cantidad: 1, precio: 8000, extras: [extra, mantenimiento] }, catalogo);
				const [tv] = out.articulos as Row[];
				expect(tv.extras).toEqual([linea_extra(mantenimiento, 8000, 1)]);
				expect([out.importe, out.iva, out.total]).toEqual([8250, 1320, 9570]);
			}
		});

		test(`ticket POS: ${caso} se descarta`, async () => {
			const out = await ticket({ item_id: 'p-tv', quantity: 1, unit_price: 8000, total: 8000, extras: [extra, mantenimiento] });
			expect((out.items as Row[])[0].extras).toEqual([linea_extra(mantenimiento, 8000, 1)]);
		});
	}

	test('pedido: cantidad negativa no agrega extras', async () => {
		const out = await pedido({ product: 'p-tv', cantidad: -2, precio: 8000, extras: [fuera] }, [garantia]);
		expect((out.articulos as Row[])[0].extras).toEqual([]);
		expect(out.importe).toBe(-16000);
	});

	test('ticket POS: cantidad negativa no agrega extras', async () => {
		const out = await ticket({ item_id: 'p-tv', quantity: -2, unit_price: 8000, total: -16000, extras: [fuera] });
		expect((out.items as Row[])[0].extras).toEqual([]);
	});

	test('un extra válido fuera de catálogo se conserva y el del catálogo manda su precio', async () => {
		const out = await pedido(
			{ product: 'p-tv', cantidad: 1, precio: 8000, extras: [fuera, { ...garantia, precio_valor: -99 }] },
			[garantia],
		);
		expect((out.articulos as Row[])[0].extras).toEqual([linea_extra(fuera, 8000, 1), linea_extra(garantia, 8000, 1)]);
		expect(out.importe).toBe(8000 + 100 + 800);
	});
});

describe('carrito del POS con extras', () => {
	const tv = { product_id: 'p-tv', quantity: 2, unit_price: 8000 };

	test('el estado guardado de la caja conserva los extras elegidos y ofrecidos', () => {
		const state = normalize_pos_runtime_state({
			items: [{ ...tv, extras: [garantia], extras_ofrecidos: [garantia, instalacion] }],
		});
		const [item] = state.items as Row[];
		expect(item.extras).toEqual(extras_de_carrito([garantia]));
		expect(item.extras_ofrecidos).toEqual(extras_de_carrito([garantia, instalacion]));
		expect(item.extras).toEqual([
			{
				_id: 'x-garantia',
				name: 'Garantía extendida 12 meses',
				tipo: 'garantia_extendida',
				precio_modo: 'porcentaje',
				precio_valor: 10,
				duracion_meses: 12,
			},
		]);
	});

	test('un carrito sin extras se guarda como siempre', () => {
		const [item] = normalize_pos_runtime_state({ items: [tv] }).items as Row[];
		expect(Object.keys(item).sort()).toEqual(['product_id', 'product_snapshot', 'quantity', 'unit_price']);
	});

	test('la cotización devuelve los extras de cada artículo para retomarla', async () => {
		const quote = {
			_id: 'q1',
			ticket_type: 'COTIZACION',
			ticket_sequence: 'CAJA-1-4',
			quote_status: 'abierta',
			subtotal: 17720,
			items: [
				{ item_id: 'p-tv', item_name: 'TV 55', quantity: 2, unit_price: 8000, extras: [linea_extra(garantia, 8000, 2)] },
				{ item_id: 'p-cable', item_name: 'Cable', quantity: 1, unit_price: 120 },
			],
		};
		const info = await quote_lookup(memory_store({ 'pos-tickets': [quote] }), { id: 'q1' });
		expect(info.items).toEqual([
			{ item_id: 'p-tv', item_name: 'TV 55', quantity: 2, unit_price: 8000, extras: [linea_extra(garantia, 8000, 2)] },
			{ item_id: 'p-cable', item_name: 'Cable', quantity: 1, unit_price: 120 },
		]);
		expect(extras_de_carrito(info.items[0].extras)).toEqual(extras_de_carrito([garantia]));
	});
});

describe('permisos', () => {
	test('Ventas y Vendedores leen el catálogo, sin alta ni baja; la siembra es idempotente', async () => {
		expect(EXTRAS_VENTA_ACCESS_RIGHTS.map((r) => [r.group_id, r.allow_read, r.allow_create, r.allow_update, r.allow_delete])).toEqual([
			['user-group-ventas', true, false, false, false],
			['user-group-vendedores', true, false, false, false],
		]);
		const store = memory_store({ 'access-rights': [{ _id: 'a1', _ref: 'ventas-access-rights-extras-venta' }] });
		expect(await ensure_extras_venta_access(store)).toEqual(['vendedores-access-rights-extras-venta']);
		expect(await ensure_extras_venta_access(store)).toEqual([]);
		expect(store.data['access-rights']).toHaveLength(2);
	});

	test('configuration-seed-sync llama esta siembra sin tumbar el resto', () => {
		const src = readFileSync(new URL('./configuration-seed-sync.ts', import.meta.url), 'utf8');
		const at = src.indexOf('await ensure_extras_venta_access(store)');
		expect(at).toBeGreaterThan(-1);
		expect(src.slice(at - 40, at)).toContain('try {');
		expect(src).toContain('No se pudieron sembrar los permisos de Extras en venta');
	});
});
