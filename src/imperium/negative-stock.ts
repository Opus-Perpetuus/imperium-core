/**
 * Regla única de existencia negativa para todas las salidas de inventario.
 * Por defecto SÍ se permite; solo el parámetro de sistema
 * `configuration-inventory-allow-negative-stock` en NO la bloquea.
 */
import { read_config_value } from './subject-versions.ts';
import type { ImperiumStore } from './store.ts';
import { disponible_propio, scope_stock, type WarehouseScope } from './warehouse-scope.ts';

export const ALLOW_NEGATIVE_STOCK_REF = 'configuration-inventory-allow-negative-stock';
export const ALLOW_NEGATIVE_STOCK_LABEL = 'Inventario · Permitir existencia negativa';

/** ¿Se permite existencia negativa? Solo un NO explícito la bloquea. */
export async function allow_negative_stock(store: ImperiumStore): Promise<boolean> {
	const value = await read_config_value(store, ALLOW_NEGATIVE_STOCK_REF);
	if (value === false || value === 0) return false;
	if (typeof value === 'string') return !['false', 'no', '0'].includes(value.trim().toLowerCase());
	return true;
}

export type FaltanteSalida = { nombre: string; requerido: number; disponible: number };

function round_qty(value: number): number {
	return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

/** Mensaje uniforme del bloqueo. */
export function mensaje_negativos(accion: string, faltantes: FaltanteSalida[]): string {
	const detalle = faltantes
		.map((f) => `${f.nombre} (sale ${f.requerido}, hay ${f.disponible})`)
		.join(', ');
	return (
		`No se puede ${accion}: la existencia quedaría negativa en ${detalle}. ` +
		`Ajusta las cantidades o activa "${ALLOW_NEGATIVE_STOCK_LABEL}".`
	);
}

/**
 * Lanza si alguna salida (producto → cantidad) dejaría la existencia total
 * por debajo de 0 y los negativos no están permitidos. Con `scope` cuenta
 * solo ese almacén; `libre` descuenta lo apartado.
 */
export async function assert_salida_sin_negativos(
	store: ImperiumStore,
	accion: string,
	salidas: Map<string, number>,
	scope: WarehouseScope | null = null,
	opts: { libre?: boolean } = {},
): Promise<void> {
	if (!salidas.size || !store.has('products')) return;
	if (await allow_negative_stock(store)) return;
	const faltantes: FaltanteSalida[] = [];
	for (const [product_id, requerido] of salidas) {
		if (!(requerido > 0)) continue;
		const product = await store.find_id('products', product_id);
		const apartado = opts.libre ? Math.max(Number(product?.existenciaApartada ?? 0), 0) : 0;
		// Sin almacén cuenta solo el stock propio: el de canal externo no se vende.
		const disponible = round_qty(
			product && scope
				? await scope_stock(store, product, scope, { libre: opts.libre })
				: product
					? await disponible_propio(store, product, { libre: opts.libre })
					: -apartado,
		);
		if (requerido > disponible) {
			faltantes.push({
				nombre: String(product?.name ?? product_id),
				requerido: round_qty(requerido),
				disponible: Math.max(disponible, 0),
			});
		}
	}
	if (!faltantes.length) return;
	const donde = scope ? ` en ${String(scope.almacen.name ?? scope.almacen.codigo ?? 'el almacén')}` : '';
	throw new Error(mensaje_negativos(`${accion}${donde}`, faltantes));
}
