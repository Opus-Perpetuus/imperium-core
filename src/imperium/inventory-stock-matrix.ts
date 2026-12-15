/**
 * Matriz «Existencias por almacén»: una fila por producto × almacén con la
 * cantidad, lo disponible, lo apartado y lo que está en ubicaciones de
 * tránsito. Cada sububicación se agrupa bajo su almacén dueño con la misma
 * regla de `warehouse-scope.ts` (`owning_warehouse`): el ancestro más cercano
 * ligado a una sucursal, el almacén general, el de un vendedor o la raíz.
 *
 * `en_almacen_canal` y `publicado_por_cuenta` quedan preparados en `null`
 * hasta que lleguen los almacenes de canal y el hub (fases siguientes).
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { GENERAL_WAREHOUSE_REF, quant_apartada, quant_libre, ref_id } from './warehouse-scope.ts';

export type StockMatrixFilters = {
	/** Id, código exacto o texto del nombre del producto. */
	producto?: string;
	/** Familia exacta; solo filtra cuando el producto trae el campo. */
	familia?: string;
	/** Id del almacén dueño (no de la sububicación). */
	almacen?: string;
};

export type StockMatrixRow = {
	producto_id: string;
	producto_codigo: string;
	producto_nombre: string;
	familia: string;
	almacen_id: string;
	almacen_codigo: string;
	almacen_nombre: string;
	almacen_tipo: string;
	cantidad: number;
	disponible: number;
	apartado: number;
	/** Cantidad en ubicaciones tipo `transito` del alcance; es subconjunto de `cantidad`. */
	en_transito: number;
	/** Preparado: lo llena el almacén virtual de canal (Full/FBA) cuando exista. */
	en_almacen_canal: number | null;
	/** Preparado: lo llena el hub de canales cuando exista. */
	publicado_por_cuenta: number | null;
};

export type StockMatrixWarehouse = {
	almacen_id: string;
	almacen_codigo: string;
	almacen_nombre: string;
	almacen_tipo: string;
};

export type StockMatrix = {
	almacenes: StockMatrixWarehouse[];
	productos: number;
	almacenes_total: number;
	totales: { cantidad: number; disponible: number; apartado: number; en_transito: number };
	filas: StockMatrixRow[];
};

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function qty(value: number): number {
	return Number((Number(value) || 0).toFixed(4));
}

function fold(value: unknown): string {
	return text(value).toLowerCase();
}

function is_general(location: ImperiumDoc): boolean {
	return text(location._ref ?? location.ref) === GENERAL_WAREHOUSE_REF;
}

/**
 * Almacén dueño de una ubicación, en memoria: mismo recorrido que
 * `owning_warehouse`, pero sobre las filas ya cargadas.
 */
export function owning_location(
	location_id: string,
	locations: Map<string, ImperiumDoc>,
	vendor_warehouses: ReadonlySet<string>,
): ImperiumDoc | null {
	let current = locations.get(location_id) ?? null;
	if (!current) return null;
	const seen = new Set<string>();
	while (current) {
		const current_id = String(current._id);
		if (seen.has(current_id)) break;
		seen.add(current_id);
		if (ref_id(current.sucursal) || is_general(current) || vendor_warehouses.has(current_id)) {
			return current;
		}
		const parent = locations.get(ref_id(current.parent));
		if (!parent) return current;
		current = parent;
	}
	return current;
}

function product_matches(
	filtro: string,
	producto_id: string,
	product: ImperiumDoc | undefined,
	snapshot_codigo: string,
	snapshot_nombre: string,
): boolean {
	if (!filtro) return true;
	const wanted = fold(filtro);
	if (fold(producto_id) === wanted) return true;
	const codigo = fold(product?.codigo) || fold(snapshot_codigo);
	if (codigo && codigo === wanted) return true;
	const nombre = fold(product?.name) || fold(snapshot_nombre);
	return Boolean(nombre && nombre.includes(wanted));
}

export function build_stock_matrix(
	quants: ImperiumDoc[],
	products: Map<string, ImperiumDoc>,
	locations: Map<string, ImperiumDoc>,
	filters: StockMatrixFilters = {},
	vendor_warehouses: ReadonlySet<string> = new Set(),
): StockMatrix {
	const filtro_producto = text(filters.producto);
	const filtro_familia = fold(filters.familia);
	const filtro_almacen = text(filters.almacen);
	const rows = new Map<string, StockMatrixRow>();
	for (const q of quants) {
		if (q.is_active === false) continue;
		const producto_id = ref_id(q.producto) || text(q.producto_id);
		if (!producto_id) continue;
		const product = products.get(producto_id);
		if (
			!product_matches(
				filtro_producto,
				producto_id,
				product,
				text(q.producto_codigo),
				text(q.producto_nombre),
			)
		) {
			continue;
		}
		const familia = text(product?.familia);
		if (filtro_familia && fold(familia) !== filtro_familia) continue;
		const ubicacion_id = ref_id(q.ubicacion) || text(q.ubicacion_id);
		const duena = ubicacion_id ? owning_location(ubicacion_id, locations, vendor_warehouses) : null;
		const almacen_id = duena ? String(duena._id) : ubicacion_id;
		if (filtro_almacen && almacen_id !== filtro_almacen) continue;
		const ubicacion = ubicacion_id ? locations.get(ubicacion_id) : undefined;
		const key = `${producto_id}|${almacen_id}`;
		const row =
			rows.get(key) ??
			({
				producto_id,
				producto_codigo: text(product?.codigo) || text(q.producto_codigo),
				producto_nombre: text(product?.name) || text(q.producto_nombre),
				familia,
				almacen_id,
				almacen_codigo: duena
					? text(duena.codigo) || text(duena.name)
					: text(q.ubicacion_codigo) || 'Sin almacén',
				almacen_nombre: duena ? text(duena.name) || text(duena.codigo) : text(q.ubicacion_codigo) || 'Sin almacén',
				almacen_tipo: duena ? text(duena.tipo) || 'almacen' : 'almacen',
				cantidad: 0,
				disponible: 0,
				apartado: 0,
				en_transito: 0,
				en_almacen_canal: null,
				publicado_por_cuenta: null,
			} satisfies StockMatrixRow);
		const cantidad = Number(q.cantidad ?? 0) || 0;
		row.cantidad = qty(row.cantidad + cantidad);
		row.disponible = qty(row.disponible + quant_libre(q));
		row.apartado = qty(row.apartado + quant_apartada(q));
		if (text(ubicacion?.tipo) === 'transito') row.en_transito = qty(row.en_transito + cantidad);
		rows.set(key, row);
	}
	const filas = [...rows.values()].sort(
		(a, b) =>
			a.producto_nombre.localeCompare(b.producto_nombre) ||
			a.producto_codigo.localeCompare(b.producto_codigo) ||
			a.almacen_nombre.localeCompare(b.almacen_nombre),
	);
	const almacenes = new Map<string, StockMatrixWarehouse>();
	for (const row of filas) {
		if (!almacenes.has(row.almacen_id)) {
			almacenes.set(row.almacen_id, {
				almacen_id: row.almacen_id,
				almacen_codigo: row.almacen_codigo,
				almacen_nombre: row.almacen_nombre,
				almacen_tipo: row.almacen_tipo,
			});
		}
	}
	return {
		almacenes: [...almacenes.values()].sort((a, b) => a.almacen_codigo.localeCompare(b.almacen_codigo)),
		productos: new Set(filas.map((r) => r.producto_id)).size,
		almacenes_total: almacenes.size,
		totales: {
			cantidad: qty(filas.reduce((s, r) => s + r.cantidad, 0)),
			disponible: qty(filas.reduce((s, r) => s + r.disponible, 0)),
			apartado: qty(filas.reduce((s, r) => s + r.apartado, 0)),
			en_transito: qty(filas.reduce((s, r) => s + r.en_transito, 0)),
		},
		filas,
	};
}

export async function stock_matrix(
	store: ImperiumStore,
	filters: StockMatrixFilters = {},
): Promise<StockMatrix> {
	const quants: ImperiumDoc[] = [];
	if (store.has('inventory-stock-quant')) {
		for await (const page of store.scan('inventory-stock-quant', {})) quants.push(...page);
	}
	const products = new Map<string, ImperiumDoc>();
	if (store.has('products')) {
		for await (const page of store.scan('products', { include_inactive: true })) {
			for (const p of page) products.set(text(p._id), p);
		}
	}
	const locations = new Map<string, ImperiumDoc>();
	const vendor_warehouses = new Set<string>();
	if (store.has('inventory-internal-location')) {
		for await (const page of store.scan('inventory-internal-location', { include_inactive: true })) {
			for (const row of page) locations.set(text(row._id), row);
		}
	}
	if (store.has('user')) {
		for await (const page of store.scan('user', {})) {
			for (const user of page) {
				const almacen = ref_id(user.almacen);
				if (almacen) vendor_warehouses.add(almacen);
			}
		}
	}
	return build_stock_matrix(quants, products, locations, filters, vendor_warehouses);
}
