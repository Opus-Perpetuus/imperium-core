/**
 * El pedido de Amazon entra como pedido de Ventas origen=canal.
 * La dirección de Amazon se borra N días después de la entrega
 * (30 si la cuenta no dice otra cosa). El resto de canales sigue a 90 días del cierre.
 */
import { create_token_keyring, encrypt_token, type TokenKeyring } from '@opus-perpetuus/imperium-core-kit';
import type { ImperiumDoc } from './envelope.ts';
import { ingerir_pedido_externo, type PedidoIngerido } from './canales-pedidos.ts';
import { precio_de_canal } from './canales-stock.ts';
import type { ImperiumStore } from './store.ts';

export const RETENCION_OTROS_DIAS = 90;
export const RETENCION_AMAZON_DIAS = 30;
export const RETENCION_COMPRADOR_MS = RETENCION_OTROS_DIAS * 24 * 60 * 60 * 1000;
const DIA_MS = 24 * 60 * 60 * 1000;
const CIERRES_OTROS = new Set(['cancelado', 'entregado', 'cerrado']);

export type LineaAmazon = {
	external_line_id: string;
	producto_id: string;
	cantidad: number;
	precio: number;
	publicacion_id?: string;
};

export type PedidoAmazonEntrada = {
	cuenta_id: string;
	external_order_id: string;
	estado: string;
	estado_canal?: string;
	comprador_min?: { nombre?: string; ciudad?: string; cp?: string };
	moneda?: string;
	total?: number;
	comisiones?: number;
	logistica?: string;
	facturacion?: 'individual' | 'global';
	direccion?: string;
	lineas: LineaAmazon[];
	almacen_mfn: string;
	almacen_fba: string;
	keyring?: TokenKeyring;
};

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function anillo(keyring?: TokenKeyring): TokenKeyring {
	return (
		keyring ??
		create_token_keyring({
			keys: { v1: 'material-de-prueba-no-es-secreto' },
			current_key_id: 'v1',
		})
	);
}

/** Misma cuenta que `precio_de_canal` del hub. */
export function precio_publicado_amazon(lista: number, porcentaje: number): number {
	return precio_de_canal(lista, porcentaje);
}

export async function registrar_pedido_amazon(
	store: ImperiumStore,
	entrada: PedidoAmazonEntrada,
	now: () => Date = () => new Date(),
): Promise<PedidoIngerido> {
	const direccion = text(entrada.direccion);
	const direccion_enc = direccion ? encrypt_token(direccion, anillo(entrada.keyring)) : '';
	const fba = text(entrada.logistica) === 'fba';
	const resultado = await ingerir_pedido_externo(
		store,
		{
			cuenta_id: entrada.cuenta_id,
			external_order_id: entrada.external_order_id,
			estado: entrada.estado,
			estado_canal: entrada.estado_canal,
			comprador_min: entrada.comprador_min,
			moneda: entrada.moneda,
			total: entrada.total,
			logistica: entrada.logistica,
			direccion_enc: direccion_enc || undefined,
			lineas: entrada.lineas,
			almacen_id: fba ? entrada.almacen_fba : entrada.almacen_mfn,
		},
		now,
	);
	const entregado = entrada.estado === 'entregado';
	const cerrado = entregado || entrada.estado === 'cancelado';
	const marca = now().toISOString();
	if (store.has('pedido-externo')) {
		await store.update('pedido-externo', resultado.pedido_id, {
			comisiones: entrada.comisiones ?? null,
			facturacion: entrada.facturacion ?? 'global',
			cerrado_en: cerrado ? marca : null,
			entregado_en: entregado ? marca : null,
		});
	}
	return resultado;
}

export function dias_retencion_direccion(cuenta: ImperiumDoc | undefined, del_conector?: number | null): number {
	if (text(cuenta?.canal) !== 'amazon') return RETENCION_OTROS_DIAS;
	if (cuenta && cuenta.retencion_direccion_dias != null && cuenta.retencion_direccion_dias !== '') {
		const propio = Number(cuenta.retencion_direccion_dias);
		if (Number.isFinite(propio) && propio >= 0) return Math.floor(propio);
	}
	if (del_conector != null && Number.isFinite(del_conector) && del_conector >= 0) return Math.floor(del_conector);
	return RETENCION_AMAZON_DIAS;
}

function ancla_direccion(row: ImperiumDoc, cuenta: ImperiumDoc | undefined): number | null {
	if (text(cuenta?.canal) === 'amazon') {
		const entrega = Date.parse(text(row.entregado_en));
		if (Number.isFinite(entrega)) return entrega;
		if (text(row.estado) !== 'cancelado') return null;
		const cerrado = Date.parse(text(row.cerrado_en));
		return Number.isFinite(cerrado) ? cerrado : null;
	}
	if (!CIERRES_OTROS.has(text(row.estado))) return null;
	const ts = Date.parse(text(row.cerrado_en || row.updated_at || row.created_at));
	return Number.isFinite(ts) ? ts : null;
}

export async function purgar_datos_comprador(
	store: ImperiumStore,
	ahora: Date,
	dias_de_conector: (cuenta_id: string) => Promise<number | null> = async () => null,
): Promise<string[]> {
	if (!store.has('pedido-externo')) return [];
	const cuentas = store.has('cuenta-canal')
		? (await store.find_many('cuenta-canal', { take: 5000, include_inactive: true })).rows
		: [];
	const por_id = new Map(cuentas.map((row) => [text(row._id), row]));
	const { rows } = await store.find_many('pedido-externo', { take: 5000, include_inactive: true });
	const ids: string[] = [];
	for (const row of rows) {
		const cuenta = por_id.get(text(row.cuenta_id));
		const del_conector = text(cuenta?.canal) === 'amazon' ? await dias_de_conector(text(row.cuenta_id)) : null;
		if (!vence_retencion(row, ahora, cuenta, del_conector)) continue;
		const id = String(row._id);
		await store.update('pedido-externo', id, { direccion_enc: null, raw_enc: null });
		ids.push(id);
	}
	return ids;
}

export function vence_retencion(
	row: ImperiumDoc,
	ahora: Date,
	cuenta?: ImperiumDoc,
	del_conector?: number | null,
): boolean {
	if (row.direccion_enc == null && row.raw_enc == null) return false;
	const ancla = ancla_direccion(row, cuenta);
	if (ancla == null) return false;
	return ahora.getTime() >= ancla + dias_retencion_direccion(cuenta, del_conector) * DIA_MS;
}
