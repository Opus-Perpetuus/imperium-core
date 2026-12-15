import { describe, expect, test } from 'bun:test';
import { precio_publicado_mxn } from '@opus-perpetuus/imperium-core-kit';
import { ALLOW_NEGATIVE_STOCK_REF } from './negative-stock.ts';
import { memory_store } from './canales-memory-store.ts';
import { precio_de_canal } from './canales-stock.ts';
import { precio_publicado_amazon, purgar_datos_comprador, registrar_pedido_amazon } from './amazon-pedidos.ts';

const CEN = 'loc-centro';
const FBA = 'loc-fba';

function tienda() {
	return memory_store({
		configuration: [{ _id: 'cfg-neg', _ref: ALLOW_NEGATIVE_STOCK_REF, value: false }],
		products: [{ _id: 'p1', name: 'Playera', codigo: 'PLY-1', existencia: 8, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: 'loc-general', codigo: 'GEN', name: 'General', tipo: 'almacen', _ref: 'inventory-internal-location-warehouse' },
			{ _id: CEN, codigo: 'CEN', name: 'Centro', tipo: 'almacen', nivel: 0 },
			{ _id: FBA, codigo: 'AMZ-FBA-c1', name: 'Amazon FBA · Tienda', tipo: 'canal_externo', nivel: 1 },
		],
		'inventory-stock-quant': [
			{ _id: 'q-cen', producto: 'p1', ubicacion: CEN, cantidad: 8, cantidad_apartada: 0, cantidad_disponible: 8 },
			{ _id: 'q-fba', producto: 'p1', ubicacion: FBA, cantidad: 5, cantidad_apartada: 0, cantidad_disponible: 5 },
		],
		'inventory-movement': [],
		'cuenta-canal': [{ _id: 'c1', canal: 'amazon', alias: 'Tienda', almacenes_origen: [CEN] }],
		publicacion: [],
		'regla-reparto': [],
		'trabajo-salida': [],
		'pedido-externo': [],
		'pedido-externo-linea': [],
		'reserva-canal': [],
		pedidos: [],
	});
}

const linea = { external_line_id: 'L1', producto_id: 'p1', cantidad: 1, precio: 199 };

describe('pedidos Amazon', () => {
	test('MFN aparta en el almacén propio y FBA en el virtual', async () => {
		const store = tienda();
		const mfn = await registrar_pedido_amazon(store, {
			cuenta_id: 'c1',
			external_order_id: 'ORD-MFN',
			estado: 'pagado',
			estado_canal: 'UNSHIPPED',
			comprador_min: { nombre: 'Ana Pérez', ciudad: 'Guadalajara', cp: '44100' },
			moneda: 'MXN',
			total: 199,
			comisiones: 29.85,
			logistica: 'mfn',
			facturacion: 'global',
			direccion: 'Calle Falsa 123',
			lineas: [linea],
			almacen_mfn: CEN,
			almacen_fba: FBA,
		});
		expect(mfn.creado).toBe(true);
		expect(store.data.pedidos[0]).toMatchObject({ origen: 'canal', almacen: CEN });
		expect(store.data['reserva-canal'][0]?.ubicacion_id).toBe(CEN);
		expect(store.data['pedido-externo'][0]).toMatchObject({
			facturacion: 'global',
			comisiones: 29.85,
			cerrado_en: null,
		});
		expect(String(store.data['pedido-externo'][0]?.direccion_enc)).toMatch(/^enc:v1:/);
		expect(String(store.data['pedido-externo'][0]?.direccion_enc)).not.toContain('Calle Falsa');

		const fba = await registrar_pedido_amazon(store, {
			cuenta_id: 'c1',
			external_order_id: 'ORD-FBA',
			estado: 'pagado',
			logistica: 'fba',
			facturacion: 'individual',
			total: 199,
			lineas: [{ ...linea, external_line_id: 'L2' }],
			almacen_mfn: CEN,
			almacen_fba: FBA,
		});
		expect(fba.creado).toBe(true);
		expect(store.data.pedidos[1]).toMatchObject({ origen: 'canal', almacen: FBA });
		expect(store.data['reserva-canal'][1]?.ubicacion_id).toBe(FBA);
		expect(store.data['pedido-externo'][1]?.facturacion).toBe('individual');
	});

	test('la dirección de Amazon dura 30 días tras la entrega y la cuenta puede alargar el plazo', async () => {
		const store = tienda();
		const entrega = new Date('2026-01-01T00:00:00.000Z');
		await registrar_pedido_amazon(
			store,
			{
				cuenta_id: 'c1',
				external_order_id: 'ORD-ENTREGADO',
				estado: 'entregado',
				logistica: 'mfn',
				facturacion: 'global',
				direccion: 'Calle Falsa 123',
				lineas: [linea],
				almacen_mfn: CEN,
				almacen_fba: FBA,
			},
			() => entrega,
		);
		expect(store.data['pedido-externo'][0]?.entregado_en).toBe(entrega.toISOString());
		const dia = 24 * 60 * 60 * 1000;
		store.data['pedido-externo'].push({
			_id: 'pe-envio',
			cuenta_id: 'c1',
			estado: 'enviado',
			cerrado_en: entrega.toISOString(),
			direccion_enc: 'enc:v1:v1:envio',
		});
		expect(await purgar_datos_comprador(store, new Date(entrega.getTime() + 29 * dia))).toEqual([]);
		expect(String(store.data['pedido-externo'][0]?.direccion_enc)).toMatch(/^enc:v1:/);
		expect(await purgar_datos_comprador(store, new Date(entrega.getTime() + 30 * dia))).toEqual([
			String(store.data['pedido-externo'][0]?._id),
		]);
		expect(store.data['pedido-externo'].find((row) => row._id === 'pe-envio')?.direccion_enc).toBe('enc:v1:v1:envio');
		expect(store.data['pedido-externo'][0]?.direccion_enc).toBeNull();

		store.data['cuenta-canal'][0]!.retencion_direccion_dias = 10;
		store.data['pedido-externo'].push({
			_id: 'pe-largo',
			cuenta_id: 'c1',
			estado: 'entregado',
			entregado_en: entrega.toISOString(),
			direccion_enc: 'enc:v1:v1:otra',
		});
		expect(await purgar_datos_comprador(store, new Date(entrega.getTime() + 9 * dia))).toEqual([]);
		expect(await purgar_datos_comprador(store, new Date(entrega.getTime() + 10 * dia))).toEqual(['pe-largo']);

		store.data['cuenta-canal'].push({ _id: 'shop', canal: 'shopify', alias: 'Otra' });
		store.data['pedido-externo'].push({
			_id: 'pe-shop',
			cuenta_id: 'shop',
			estado: 'entregado',
			cerrado_en: entrega.toISOString(),
			direccion_enc: 'enc:v1:v1:shop',
		});
		expect(await purgar_datos_comprador(store, new Date(entrega.getTime() + 40 * dia))).toEqual([]);
		expect(store.data['pedido-externo'].find((row) => row._id === 'pe-shop')?.direccion_enc).toBe('enc:v1:v1:shop');
	});

	test('el precio publicado coincide con la lista más el porcentaje del canal', () => {
		for (const [lista, pct] of [
			[100, 16],
			[10.4, 0],
			[199, 10],
			[0, 16],
			[50, -100],
		] as const) {
			expect(precio_publicado_amazon(lista, pct)).toBe(precio_de_canal(lista, pct));
			expect(precio_publicado_mxn(lista, pct)).toBe(precio_de_canal(lista, pct));
		}
	});
});
