/**
 * Kárdex de un producto: movimientos de inventario en orden, con entradas,
 * salidas y existencia después de cada uno, más el saldo al inicio del rango.
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { warehouse_scope } from './warehouse-scope.ts';

const ENTRY_TYPES = new Set(['recepcion_compra', 'recepcion_devolucion', 'entrada_manual']);
const EXIT_TYPES = new Set(['salida_entrega', 'salida_manual']);

export type KardexRange = {
	desde?: string;
	hasta?: string;
	/** Ids del almacén filtrado y sus sububicaciones; sin esto el kárdex es global. */
	almacen_ids?: ReadonlySet<string> | readonly string[];
	canal?: string;
	cuenta_canal?: string;
};

export type KardexFilters = KardexRange & {
	/** Id del almacén dueño; `product_kardex` lo resuelve a su alcance. */
	almacen?: string;
	cuenta?: string;
};

export type KardexRow = {
	_id: string;
	fecha: string;
	tipo_movimiento: string;
	documento_tipo: string;
	documento: string;
	ubicacion: string;
	canal: string;
	cuenta_canal: string;
	entrada: number;
	salida: number;
	existencia: number;
	costo_unitario: number | null;
};

export type Kardex = {
	producto: { _id: string; name: string; codigo: string; unidad: string };
	desde: string | null;
	hasta: string | null;
	almacen_id: string | null;
	canal: string | null;
	cuenta_canal: string | null;
	saldo_inicial: number;
	total_entradas: number;
	total_salidas: number;
	saldo_final: number;
	costo_promedio: number;
	valor_final: number;
	movimientos: KardexRow[];
};

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function qty(value: unknown): number {
	return Number((Number(value) || 0).toFixed(4));
}

function money(value: unknown): number {
	return Number((Number(value) || 0).toFixed(2));
}

function finite(value: unknown): number | null {
	if (value == null || value === '') return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

function ref_id(value: unknown): string {
	if (value && typeof value === 'object') return text((value as { _id?: unknown })._id);
	return text(value);
}

function movement_time(row: ImperiumDoc): number {
	const raw = row.fecha_movimiento ?? row.createdAt ?? row.created_at;
	const t = new Date(String(raw ?? '')).getTime();
	return Number.isNaN(t) ? 0 : t;
}

/** Inicio del día de `desde` y fin del día de `hasta`; acepta `YYYY-MM-DD` o ISO. */
export function kardex_bounds(range: KardexRange): { from: number; to: number } {
	const parse = (raw: string | undefined, end: boolean): number | null => {
		const value = text(raw);
		if (!value) return null;
		const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
		const t = new Date(day ? `${value}T${end ? '23:59:59.999' : '00:00:00.000'}` : value).getTime();
		if (Number.isNaN(t)) throw new Error(`Fecha inválida: ${value}`);
		return t;
	};
	const from = parse(range.desde, false) ?? Number.NEGATIVE_INFINITY;
	const to = parse(range.hasta, true) ?? Number.POSITIVE_INFINITY;
	if (from > to) throw new Error('La fecha inicial es posterior a la final');
	return { from, to };
}

/**
 * Cambio de existencia total del movimiento. Manda la diferencia
 * resultante − previa que guarda cada movimiento; sin esas columnas se
 * deduce del tipo. Apartados y traslados internos no cambian el total.
 */
export function movement_delta(row: ImperiumDoc): number {
	const before = finite(row.stock_total_previo);
	const after = finite(row.stock_total_resultante);
	if (before != null && after != null) return qty(after - before);
	const tipo = text(row.tipo_movimiento);
	const cantidad = Math.abs(Number(row.cantidad) || 0);
	if (ENTRY_TYPES.has(tipo)) return qty(cantidad);
	if (EXIT_TYPES.has(tipo)) return qty(-cantidad);
	return 0;
}

function movement_locations(row: ImperiumDoc): { origen: string; destino: string } {
	let origen = ref_id(row.ubicacion_origen_id ?? row.ubicacion_origen);
	let destino = ref_id(row.ubicacion_destino_id ?? row.ubicacion_destino);
	if (!origen && !destino) {
		const single = ref_id(row.ubicacion_id ?? row.ubicacion);
		if (single) {
			if (movement_delta(row) < 0) origen = single;
			else destino = single;
		}
	}
	return { origen, destino };
}

function side_delta(row: ImperiumDoc, side: 'origen' | 'destino'): number | null {
	const before = finite(row[`stock_ubicacion_${side}_previo`]);
	const after = finite(row[`stock_ubicacion_${side}_resultante`]);
	return before != null && after != null ? qty(after - before) : null;
}

/**
 * Cambio de existencia dentro de un almacén (su alcance: el almacén y sus
 * sububicaciones). Manda el antes/después por ubicación cuando el movimiento
 * lo trae (traslados); si no, el signo global se atribuye al destino en las
 * entradas y al origen en las salidas. Sin ubicación en el alcance el
 * movimiento no toca el almacén. Apartados y traslados internos no cambian
 * su saldo, pero sí aparecen como movimientos del almacén.
 */
export function movement_warehouse_delta(
	row: ImperiumDoc,
	scope_ids: ReadonlySet<string>,
): { delta: number; touched: boolean } {
	const { origen, destino } = movement_locations(row);
	const in_origen = Boolean(origen) && scope_ids.has(origen);
	const in_destino = Boolean(destino) && scope_ids.has(destino);
	const delta_origen = in_origen ? side_delta(row, 'origen') : null;
	const delta_destino = in_destino ? side_delta(row, 'destino') : null;
	if (delta_origen != null || delta_destino != null) {
		return { delta: qty((delta_origen ?? 0) + (delta_destino ?? 0)), touched: true };
	}
	const cantidad = qty(Math.abs(Number(row.cantidad) || 0));
	if (text(row.tipo_movimiento) === 'transferencia_interna') {
		const delta = (in_destino ? cantidad : 0) - (in_origen ? cantidad : 0);
		return { delta: qty(delta), touched: in_origen || in_destino };
	}
	const delta = movement_delta(row);
	if (delta > 0) return in_destino ? { delta, touched: true } : { delta: 0, touched: false };
	if (delta < 0) return in_origen ? { delta, touched: true } : { delta: 0, touched: false };
	return { delta: 0, touched: in_origen || in_destino };
}

function row_canal(row: ImperiumDoc): string {
	return text(row.canal);
}

function row_cuenta(row: ImperiumDoc): string {
	return text(row.cuenta_canal ?? row.cuenta);
}

function matches_channel_filters(row: ImperiumDoc, range: KardexRange): boolean {
	const canal = text(range.canal).toLowerCase();
	const cuenta = text(range.cuenta_canal).toLowerCase();
	if (canal && row_canal(row).toLowerCase() !== canal) return false;
	if (cuenta && row_cuenta(row).toLowerCase() !== cuenta) return false;
	return true;
}

/** Un traslado dice de dónde a dónde y cuánto había antes y después en cada lado (#216). */
function kardex_location(row: ImperiumDoc): string {
	const origen = text(row.ubicacion_origen_nombre);
	const destino = text(row.ubicacion_destino_nombre);
	if (text(row.tipo_movimiento) !== 'transferencia_interna' || !origen || !destino) {
		return destino || origen;
	}
	const lado = (nombre: string, previo: unknown, resultante: unknown) => {
		const antes = finite(previo);
		const despues = finite(resultante);
		return antes != null && despues != null ? `${nombre} (${qty(antes)} → ${qty(despues)})` : nombre;
	};
	return `${lado(origen, row.stock_ubicacion_origen_previo, row.stock_ubicacion_origen_resultante)} → ${lado(destino, row.stock_ubicacion_destino_previo, row.stock_ubicacion_destino_resultante)}`;
}

export function build_kardex(
	product: ImperiumDoc,
	movements: ImperiumDoc[],
	range: KardexFilters = {},
): Kardex {
	const { from, to } = kardex_bounds(range);
	const scope_ids = range.almacen_ids ? new Set(range.almacen_ids) : null;
	const sorted = [...movements].sort((a, b) => movement_time(a) - movement_time(b));
	let saldo = 0;
	let saldo_inicial = 0;
	let entradas = 0;
	let salidas = 0;
	const rows: KardexRow[] = [];
	for (const row of sorted) {
		if (!matches_channel_filters(row, range)) continue;
		const t = movement_time(row);
		const delta_global = movement_delta(row);
		let delta = delta_global;
		if (scope_ids) {
			const warehouse = movement_warehouse_delta(row, scope_ids);
			if (!warehouse.touched) continue;
			delta = warehouse.delta;
			saldo = qty(saldo + delta);
		} else {
			const after = finite(row.stock_total_resultante);
			saldo = after != null ? qty(after) : qty(saldo + delta);
		}
		if (t < from) {
			saldo_inicial = saldo;
			continue;
		}
		if (t > to) break;
		if (!rows.length) {
			if (scope_ids) {
				saldo_inicial = qty(saldo - delta);
			} else {
				const before = finite(row.stock_total_previo);
				saldo_inicial = before != null ? qty(before) : qty(saldo - delta);
			}
		}
		const entrada = delta > 0 ? delta : 0;
		const salida = delta < 0 ? -delta : 0;
		entradas += entrada;
		salidas += salida;
		const cost = finite(row.costo_unitario);
		rows.push({
			_id: text(row._id),
			fecha: new Date(t).toISOString(),
			tipo_movimiento: text(row.tipo_movimiento),
			documento_tipo: text(row.documento_tipo),
			documento: text(row.documento_referencia) || text(row.documento_nombre),
			ubicacion: kardex_location(row),
			canal: row_canal(row),
			cuenta_canal: row_cuenta(row),
			entrada: qty(entrada),
			salida: qty(salida),
			existencia: saldo,
			costo_unitario: cost == null ? null : money(cost),
		});
	}
	const saldo_final = rows.length ? rows[rows.length - 1]!.existencia : saldo_inicial;
	const costo_promedio = money(product.costoCompraPromedio ?? product.ultimoCostoCompra ?? 0);
	return {
		producto: {
			_id: text(product._id),
			name: text(product.name),
			codigo: text(product.codigo),
			unidad: text(product.unidad),
		},
		desde: text(range.desde) || null,
		hasta: text(range.hasta) || null,
		almacen_id: text(range.almacen) || null,
		canal: text(range.canal) || null,
		cuenta_canal: text(range.cuenta_canal) || null,
		saldo_inicial,
		total_entradas: qty(entradas),
		total_salidas: qty(salidas),
		saldo_final,
		costo_promedio,
		valor_final: money(saldo_final * costo_promedio),
		movimientos: rows,
	};
}

export async function product_kardex(
	store: ImperiumStore,
	product_id: string,
	range: KardexFilters = {},
): Promise<Kardex> {
	if (!store.has('products')) throw new Error('La app Almacén no está instalada');
	const product = await store.find_id('products', product_id);
	if (!product) throw new Error('El producto no existe');
	const seen = new Map<string, ImperiumDoc>();
	if (store.has('inventory-movement')) {
		for (const where of [{ producto: product_id }, { producto_id: product_id }]) {
			for await (const page of store.scan('inventory-movement', { where })) {
				for (const row of page) {
					if (ref_id(row.producto) !== product_id && text(row.producto_id) !== product_id) continue;
					seen.set(text(row._id) || `${seen.size}`, row);
				}
			}
		}
	}
	const resolved: KardexFilters = {
		...range,
		cuenta_canal: text(range.cuenta_canal ?? range.cuenta) || undefined,
		canal: text(range.canal) || undefined,
	};
	const almacen_id = text(range.almacen);
	if (almacen_id) {
		const scope = await warehouse_scope(store, almacen_id);
		if (!scope) throw new Error('El almacén indicado no existe');
		resolved.almacen_ids = scope.ids;
	}
	return build_kardex(product, [...seen.values()], resolved);
}
