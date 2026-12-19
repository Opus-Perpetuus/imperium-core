import type { PedidoNormalizado } from '@opus-perpetuus/imperium-core-kit';
import { direccion_vencida, modo_facturacion_shopify, normalizar_shop } from '@opus-perpetuus/imperium-core-kit';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { ingerir_pedido_externo, type LineaExterna, type PedidoIngerido } from './canales-pedidos.ts';

const TERMINALES = new Set(['entregado', 'cancelado', 'devuelto']);

export type IngresoShopify = PedidoIngerido & { facturacion: 'individual' | 'global' };

function texto(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function mismo_cliente(guardado: string, pedido: string): boolean {
	if (!guardado || !pedido) return false;
	if (guardado === pedido) return true;
	const cola = (id: string) => id.split('/').filter(Boolean).at(-1) ?? id;
	return cola(guardado) === cola(pedido);
}

async function filas(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const { rows } = await store.find_many(resource, { take: 5000, include_inactive: true });
	return rows;
}

function lineas_mapeadas(
	pedido: PedidoNormalizado,
	cuenta_id: string,
	mapeos: ImperiumDoc[],
	publicaciones: ImperiumDoc[],
): LineaExterna[] {
	return pedido.lineas.map((linea) => {
		const sku = texto(linea.sku ?? linea.external_id);
		const mapa = mapeos.find((row) => texto(row.cuenta_id) === cuenta_id && texto(row.sku_externo) === sku);
		const pub = publicaciones.find(
			(row) =>
				texto(row.cuenta_id) === cuenta_id &&
				(texto(row.sku_canal) === sku || (linea.external_id && texto(row.external_id) === texto(linea.external_id))),
		);
		const producto_id = texto(mapa?.producto_id ?? pub?.producto_id);
		if (!producto_id) throw new Error(`Sin mapeo de SKU para ${sku || linea.external_line_id}.`);
		return {
			external_line_id: linea.external_line_id,
			producto_id,
			cantidad: linea.cantidad,
			precio: linea.precio,
			publicacion_id: pub ? texto(pub._id) : undefined,
		};
	});
}

export async function ingerir_pedido_shopify(
	store: ImperiumStore,
	pedido: PedidoNormalizado,
	opts: { cuenta_id: string; direccion_enc?: string | null; pide_factura?: boolean; cliente_id?: string | null },
): Promise<IngresoShopify> {
	const cuenta_id = texto(opts.cuenta_id);
	const lineas = lineas_mapeadas(pedido, cuenta_id, await filas(store, 'mapeo-sku'), await filas(store, 'publicacion'));
	const comprador = {
		...pedido.comprador_min,
		...(opts.cliente_id ? { cliente_id: opts.cliente_id } : {}),
	};
	const resultado = await ingerir_pedido_externo(store, {
		cuenta_id,
		external_order_id: pedido.external_order_id,
		estado: pedido.estado,
		estado_canal: pedido.estado_canal,
		comprador_min: comprador,
		moneda: pedido.moneda,
		total: pedido.total,
		logistica: pedido.logistica,
		direccion_enc: opts.direccion_enc || undefined,
		lineas,
	});
	const facturacion = modo_facturacion_shopify(Boolean(opts.pide_factura));
	if (resultado.pedido_imperium_id && store.has('pedidos')) {
		await store.update('pedidos', resultado.pedido_imperium_id, { facturacion });
	}
	return { ...resultado, facturacion };
}

async function cuentas_shopify(store: ImperiumStore, shop?: string): Promise<Set<string>> {
	const dominio = shop ? normalizar_shop(shop) : '';
	const cuentas = await filas(store, 'cuenta-canal');
	return new Set(
		cuentas
			.filter((row) => texto(row.canal) === 'shopify')
			.filter((row) => !dominio || normalizar_shop(texto(row.external_account_id)) === dominio)
			.map((row) => texto(row._id)),
	);
}

async function borrar_direccion(store: ImperiumStore, pedido: ImperiumDoc): Promise<boolean> {
	if (!pedido.direccion_enc && !pedido.raw_enc) return false;
	await store.update('pedido-externo', texto(pedido._id), { direccion_enc: null, raw_enc: null });
	return true;
}

export async function purgar_direcciones_vencidas(store: ImperiumStore, ahora = new Date()): Promise<number> {
	const shopify = await cuentas_shopify(store);
	let n = 0;
	for (const pedido of await filas(store, 'pedido-externo')) {
		if (!shopify.has(texto(pedido.cuenta_id))) continue;
		if (!TERMINALES.has(texto(pedido.estado))) continue;
		if (!direccion_vencida(texto(pedido.actualizado_canal_en), ahora)) continue;
		if (await borrar_direccion(store, pedido)) n += 1;
	}
	return n;
}

export async function redactar_tienda_shopify(store: ImperiumStore, shop: string): Promise<number> {
	const cuentas = await cuentas_shopify(store, shop);
	let n = 0;
	for (const pedido of await filas(store, 'pedido-externo')) {
		if (!cuentas.has(texto(pedido.cuenta_id))) continue;
		if (await borrar_direccion(store, pedido)) n += 1;
	}
	return n;
}

export async function redactar_cliente_shopify(store: ImperiumStore, shop: string, cliente_id: string): Promise<number> {
	const cuentas = await cuentas_shopify(store, shop);
	const cliente = texto(cliente_id);
	let n = 0;
	for (const pedido of await filas(store, 'pedido-externo')) {
		if (!cuentas.has(texto(pedido.cuenta_id))) continue;
		const min = pedido.comprador_min as { cliente_id?: string } | null;
		if (!mismo_cliente(texto(min?.cliente_id), cliente)) continue;
		if (await borrar_direccion(store, pedido)) n += 1;
	}
	return n;
}
