import type { PedidoNormalizado } from '@opus-perpetuus/imperium-core-kit';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { ingerir_pedido_externo, type PedidoIngerido } from './canales-pedidos.ts';

export const RETENCION_DIRECCION_DIAS = 90;
const CERRADOS = new Set(['entregado', 'cancelado', 'devuelto']);

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

export async function ingerir_pedido_ml(
	store: ImperiumStore,
	pedido: PedidoNormalizado,
	opts: {
		cuenta_id: string;
		producto_por_sku?: Record<string, string>;
		producto_por_external?: Record<string, string>;
		direccion_enc?: string;
		almacen_id?: string;
	},
): Promise<PedidoIngerido> {
	const por_sku = opts.producto_por_sku ?? {};
	const por_external = opts.producto_por_external ?? {};
	const lineas = pedido.lineas.map((linea) => ({
		external_line_id: linea.external_line_id,
		producto_id: por_external[linea.external_id ?? ''] || por_sku[linea.sku ?? ''] || '',
		cantidad: linea.cantidad,
		precio: linea.precio,
		publicacion_id: linea.external_id,
	}));
	if (lineas.some((linea) => !linea.producto_id)) {
		throw new Error('Hay una línea de Mercado Libre sin producto vinculado.');
	}
	return ingerir_pedido_externo(store, {
		cuenta_id: opts.cuenta_id,
		external_order_id: pedido.external_order_id,
		pack_id: pedido.pack_id,
		estado: pedido.estado,
		estado_canal: pedido.estado_canal,
		comprador_min: pedido.comprador_min,
		moneda: pedido.moneda,
		total: pedido.total,
		logistica: pedido.logistica,
		direccion_enc: opts.direccion_enc,
		lineas,
		almacen_id: opts.almacen_id,
	});
}

export async function purgar_direcciones_ml(
	store: ImperiumStore,
	ahora: Date,
	dias = RETENCION_DIRECCION_DIAS,
): Promise<number> {
	if (!store.has('pedido-externo')) return 0;
	const { rows } = await store.find_many('pedido-externo', { take: 5000, include_inactive: true });
	const limite = ahora.getTime() - dias * 24 * 60 * 60 * 1000;
	let n = 0;
	for (const row of rows) {
		if (!CERRADOS.has(text(row.estado))) continue;
		if (!text(row.direccion_enc) && !text(row.raw_enc)) continue;
		const cerrado = Date.parse(text(row.actualizado_canal_en));
		if (!Number.isFinite(cerrado) || cerrado > limite) continue;
		await store.update('pedido-externo', String(row._id), { direccion_enc: null, raw_enc: null });
		n += 1;
	}
	return n;
}

export function direccion_visible(row: ImperiumDoc): boolean {
	return Boolean(text(row.direccion_enc) || text(row.raw_enc));
}
