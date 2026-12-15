/**
 * Productos en o bajo su mínimo y la cantidad sugerida para llegar al
 * máximo (o al mínimo si no tiene máximo), agrupables por proveedor.
 *
 * Con almacén (`?almacen=`): el mínimo y el máximo salen de la fila de
 * `inventory-stock-level` de ese producto y almacén (con el global del
 * producto como respaldo) y el disponible es el de ese almacén. Antes de
 * sugerir compra se busca un traslado desde otro almacén con sobrante
 * (disponible por encima de su mínimo, en especial sobre su máximo).
 */
import { apartados_de_pedidos_por_almacen } from './inventory-logistics-flow.ts';
import { es_canal_externo } from './location-flow.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { is_general_warehouse, warehouse_scope } from './warehouse-scope.ts';

export type TrasladoSugerido = {
	almacen_id: string;
	almacen_nombre: string;
	almacen_codigo: string;
	/** Disponible libre del almacén origen. */
	disponible: number;
	minimo: number;
	maximo: number | null;
	/** Lo que el origen puede soltar sin bajar de su mínimo. */
	sobrante: number;
	/** Cantidad a trasladar: lo que falta en destino, tope el sobrante. */
	cantidad: number;
};

export type FuenteSobrante = Omit<TrasladoSugerido, 'sobrante' | 'cantidad'>;

export type ReplenishmentRow = {
	producto_id: string;
	codigo: string;
	nombre: string;
	unidad: string;
	proveedor_id: string;
	proveedor_nombre: string;
	existencia: number;
	apartado: number;
	disponible: number;
	minimo: number;
	maximo: number | null;
	/** Compra sugerida para llegar al objetivo (0 si cubre el traslado). */
	sugerido: number;
	costo_unitario: number;
	importe_estimado: number;
	/** Almacén destino en el modo por almacén; vacío en el global. */
	almacen_id: string;
	nivel_origen: 'almacen' | 'global';
	sugerencia: 'compra' | 'traslado' | 'mixta';
	traslado_sugerido: TrasladoSugerido | null;
};

export type ReplenishmentResult = {
	total_productos: number;
	importe_estimado: number;
	productos: ReplenishmentRow[];
	almacen_id?: string;
	almacen_nombre?: string;
	almacen_codigo?: string;
};

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function num(value: unknown): number {
	const n = Number(String(value ?? '').replace(',', '.'));
	return Number.isFinite(n) ? n : 0;
}

function qty(value: number): number {
	return Number(value.toFixed(4));
}

function ref_id(value: unknown): string {
	if (value && typeof value === 'object') return text((value as { _id?: unknown })._id);
	return text(value);
}

export type NivelEfectivo = {
	minimo: number;
	maximo: number | null;
	origen: 'almacen' | 'global';
};

/**
 * Mínimo y máximo efectivos para un almacén: la fila por producto y almacén
 * manda donde trae valor; lo que falte se respalda con el global del producto.
 */
export function nivel_efectivo(
	product: ImperiumDoc,
	nivel?: ImperiumDoc | null,
): NivelEfectivo {
	const minimo_global = num(product.stockMinimo);
	const maximo_global = num(product.stockMaximo);
	const minimo_nivel = nivel ? num(nivel.minimo) : 0;
	const maximo_nivel = nivel ? num(nivel.maximo) : 0;
	return {
		minimo: minimo_nivel > 0 ? minimo_nivel : minimo_global,
		maximo: maximo_nivel > 0 ? maximo_nivel : maximo_global > 0 ? maximo_global : null,
		origen: nivel ? 'almacen' : 'global',
	};
}

/**
 * Mejor origen para un traslado: el de mayor sobrante (disponible menos su
 * mínimo). La cantidad cubre el faltante del destino sin dejar al origen
 * bajo su mínimo.
 */
export function sugerir_traslado(
	faltante: number,
	fuentes: FuenteSobrante[],
): TrasladoSugerido | null {
	const necesita = qty(faltante);
	if (!(necesita > 0)) return null;
	const candidatas = fuentes
		.map((f) => ({
			...f,
			disponible: qty(f.disponible),
			sobrante: qty(f.disponible - f.minimo),
		}))
		.filter((f) => f.sobrante > 0)
		.sort(
			(a, b) =>
				b.sobrante - a.sobrante ||
				b.disponible - a.disponible ||
				a.almacen_nombre.localeCompare(b.almacen_nombre),
		);
	const mejor = candidatas[0];
	if (!mejor) return null;
	return { ...mejor, cantidad: qty(Math.min(necesita, mejor.sobrante)) };
}

function costo_de(product: ImperiumDoc): number {
	return num(product.ultimoCostoCompra) || num(product.costoCompraPromedio);
}

function objetivo_de(minimo: number, maximo: number | null): number {
	return maximo != null && maximo > minimo ? maximo : minimo;
}

/** `null` si el producto no está en o bajo su mínimo o no tiene mínimo. */
export function replenishment_row(product: ImperiumDoc): ReplenishmentRow | null {
	const minimo = num(product.stockMinimo);
	if (!(minimo > 0)) return null;
	const existencia = num(product.existencia);
	const apartado = num(product.existenciaApartada);
	const disponible = qty(existencia - apartado);
	if (disponible > minimo) return null;
	const raw_max = num(product.stockMaximo);
	const maximo = raw_max > 0 ? raw_max : null;
	const sugerido = qty(Math.max(objetivo_de(minimo, maximo) - disponible, 0));
	const costo_unitario = costo_de(product);
	return {
		producto_id: text(product._id),
		codigo: text(product.codigo),
		nombre: text(product.name),
		unidad: text(product.unidad),
		proveedor_id: ref_id(product.proveedor),
		proveedor_nombre: text(product.proveedor_nombre),
		existencia: qty(existencia),
		apartado: qty(apartado),
		disponible,
		minimo,
		maximo,
		sugerido,
		costo_unitario: Number(costo_unitario.toFixed(2)),
		importe_estimado: Number((sugerido * costo_unitario).toFixed(2)),
		almacen_id: '',
		nivel_origen: 'global',
		sugerencia: 'compra',
		traslado_sugerido: null,
	};
}

export type ReabastecerEnAlmacenCtx = {
	almacen_id: string;
	/** Existencia total en el almacén destino. */
	existencia: number;
	/** Disponible (libre) en el almacén destino. */
	disponible: number;
	/** Fila de `inventory-stock-level` del producto en ese almacén, si hay. */
	nivel?: ImperiumDoc | null;
	fuentes?: FuenteSobrante[];
};

/**
 * La misma regla del global, pero en un almacén: sugiere traslado desde el
 * origen con sobrante cuando lo hay y la compra solo por lo que falte.
 */
export function replenishment_row_almacen(
	product: ImperiumDoc,
	ctx: ReabastecerEnAlmacenCtx,
): ReplenishmentRow | null {
	const nivel = nivel_efectivo(product, ctx.nivel ?? null);
	if (!(nivel.minimo > 0)) return null;
	const disponible = qty(ctx.disponible);
	if (disponible > nivel.minimo) return null;
	const faltante = qty(Math.max(objetivo_de(nivel.minimo, nivel.maximo) - disponible, 0));
	const traslado = sugerir_traslado(faltante, ctx.fuentes ?? []);
	const sugerido = qty(Math.max(faltante - (traslado?.cantidad ?? 0), 0));
	const costo_unitario = costo_de(product);
	return {
		producto_id: text(product._id),
		codigo: text(product.codigo),
		nombre: text(product.name),
		unidad: text(product.unidad),
		proveedor_id: ref_id(product.proveedor),
		proveedor_nombre: text(product.proveedor_nombre),
		existencia: qty(ctx.existencia),
		apartado: qty(ctx.existencia - disponible),
		disponible,
		minimo: nivel.minimo,
		maximo: nivel.maximo,
		sugerido,
		costo_unitario: Number(costo_unitario.toFixed(2)),
		importe_estimado: Number((sugerido * costo_unitario).toFixed(2)),
		almacen_id: ctx.almacen_id,
		nivel_origen: nivel.origen,
		sugerencia: !traslado ? 'compra' : sugerido > 0 ? 'mixta' : 'traslado',
		traslado_sugerido: traslado,
	};
}

function ordenar(productos: ReplenishmentRow[]): ReplenishmentRow[] {
	return productos.sort(
		(a, b) =>
			a.proveedor_nombre.localeCompare(b.proveedor_nombre) ||
			a.disponible - a.minimo - (b.disponible - b.minimo) ||
			a.nombre.localeCompare(b.nombre),
	);
}

function cerrar(productos: ReplenishmentRow[]): ReplenishmentResult {
	return {
		total_productos: productos.length,
		importe_estimado: Number(productos.reduce((s, r) => s + r.importe_estimado, 0).toFixed(2)),
		productos,
	};
}

export function build_replenishment(
	products: ImperiumDoc[],
	proveedor = '',
): ReplenishmentResult {
	const wanted = text(proveedor);
	const productos = products
		.filter((p) => p.is_active !== false && p.puedoComprarlo !== false)
		.map(replenishment_row)
		.filter((row): row is ReplenishmentRow => row != null)
		.filter((row) => !wanted || row.proveedor_id === wanted);
	return cerrar(ordenar(productos));
}

function quant_libre(row: ImperiumDoc): number {
	if (row.cantidad_disponible != null && row.cantidad_disponible !== '') {
		return Number(row.cantidad_disponible);
	}
	return Number(row.cantidad ?? 0) - Number(row.cantidad_apartada ?? 0);
}

type UbicacionesMapa = {
	by_id: Map<string, ImperiumDoc>;
	raiz_de: (ubicacion_id: string) => string;
};

/**
 * Mapa de ubicaciones y la raíz-almacén de cada una: el ancestro con sucursal,
 * el almacén general, el de un vendedor o un canal externo; si ninguno, la
 * raíz del árbol. Es la misma noción de `owning_warehouse`, cargada una vez.
 */
async function cargar_ubicaciones(store: ImperiumStore): Promise<UbicacionesMapa> {
	const by_id = new Map<string, ImperiumDoc>();
	if (store.has('inventory-internal-location') && typeof store.scan === 'function') {
		for await (const page of store.scan('inventory-internal-location', {
			include_inactive: true,
		})) {
			for (const row of page) by_id.set(String(row._id), row);
		}
	}
	const de_vendedor = new Set<string>();
	if (store.has('user') && typeof store.scan === 'function') {
		for await (const page of store.scan('user', {})) {
			for (const user of page) {
				const almacen = ref_id(user.almacen);
				if (almacen) de_vendedor.add(almacen);
			}
		}
	}
	const raiz_de = (ubicacion_id: string): string => {
		let current = by_id.get(ubicacion_id);
		if (!current) return ubicacion_id;
		const seen = new Set<string>();
		while (current) {
			if (es_canal_externo(current)) return String(current._id);
			const id = String(current._id);
			if (ref_id(current.sucursal) || is_general_warehouse(current) || de_vendedor.has(id)) {
				return id;
			}
			if (seen.has(id)) return id;
			seen.add(id);
			const parent = ref_id(current.parent);
			const next = parent ? by_id.get(parent) : undefined;
			if (!next) return id;
			current = next;
		}
		return ubicacion_id;
	};
	return { by_id, raiz_de };
}

type SaldoPorAlmacen = { total: number; libre: number };

async function products_to_replenish_por_almacen(
	store: ImperiumStore,
	products: ImperiumDoc[],
	proveedor: string,
	almacen: string,
): Promise<ReplenishmentResult> {
	const scope = await warehouse_scope(store, almacen);
	if (!scope) throw new Error('No se encontró el almacén indicado');
	const ubicaciones = await cargar_ubicaciones(store);
	const almacen_raiz = ubicaciones.raiz_de(String(scope.almacen._id));

	const niveles = new Map<string, ImperiumDoc>();
	if (store.has('inventory-stock-level') && typeof store.scan === 'function') {
		for await (const page of store.scan('inventory-stock-level', { include_inactive: true })) {
			for (const row of page) {
				if (row.is_active === false) continue;
				const producto = ref_id(row.producto);
				const nivel_almacen = ref_id(row.almacen);
				if (producto && nivel_almacen) niveles.set(`${producto}|${nivel_almacen}`, row);
			}
		}
	}

	// Existencia y libre por producto y almacén raíz, desde los quants. El
	// canal externo agrupa en su propia raíz y nunca es origen de un traslado.
	const saldos = new Map<string, Map<string, SaldoPorAlmacen>>();
	if (store.has('inventory-stock-quant') && typeof store.scan === 'function') {
		for await (const page of store.scan('inventory-stock-quant', { include_inactive: true })) {
			for (const row of page) {
				const producto = ref_id(row.producto);
				const ubicacion = ref_id(row.ubicacion);
				if (!producto || !ubicacion) continue;
				const raiz = ubicaciones.raiz_de(ubicacion);
				const por_almacen = saldos.get(producto) ?? new Map<string, SaldoPorAlmacen>();
				const saldo = por_almacen.get(raiz) ?? { total: 0, libre: 0 };
				saldo.total += Number(row.cantidad ?? 0);
				saldo.libre += quant_libre(row);
				por_almacen.set(raiz, saldo);
				saldos.set(producto, por_almacen);
			}
		}
	}

	// Lo apartado por pedidos no vive en los quants: se descuenta por almacén.
	const cache_apartados = new Map<string, Promise<Map<string, number>>>();
	const apartados_en = (almacen_id: string): Promise<Map<string, number>> => {
		let pending = cache_apartados.get(almacen_id);
		if (!pending) {
			pending = (async () => {
				const por_producto = await apartados_de_pedidos_por_almacen(store, almacen_id);
				const out = new Map<string, number>();
				for (const [producto, lista] of por_producto) {
					out.set(producto, qty(lista.reduce((s, a) => s + a.cantidad, 0)));
				}
				return out;
			})();
			cache_apartados.set(almacen_id, pending);
		}
		return pending;
	};
	const apartado_destino = await apartados_en(almacen_raiz);

	const wanted = text(proveedor);
	const productos: ReplenishmentRow[] = [];
	for (const product of products) {
		if (product.is_active === false || product.puedoComprarlo === false) continue;
		const producto_id = text(product._id);
		if (wanted && ref_id(product.proveedor) !== wanted) continue;
		const por_almacen = saldos.get(producto_id);
		const sin_quants = !por_almacen?.size;
		const saldo_destino = por_almacen?.get(almacen_raiz);
		const general_sin_quants = sin_quants && is_general_warehouse(scope.almacen);
		const existencia = saldo_destino
			? qty(saldo_destino.total)
			: general_sin_quants
				? num(product.existencia)
				: 0;
		const disponible = saldo_destino
			? qty(saldo_destino.libre - (apartado_destino.get(producto_id) ?? 0))
			: general_sin_quants
				? qty(num(product.existencia) - num(product.existenciaApartada))
				: 0;

		const fuentes: FuenteSobrante[] = [];
		if (por_almacen) {
			for (const [raiz, saldo] of por_almacen) {
				if (raiz === almacen_raiz) continue;
				const doc = ubicaciones.by_id.get(raiz);
				if (doc && es_canal_externo(doc)) continue;
				const tipo = text(doc?.tipo).toLowerCase();
				if (doc && tipo && tipo !== 'almacen') continue;
				const nivel = nivel_efectivo(product, niveles.get(`${producto_id}|${raiz}`));
				const apartado_ficha = (await apartados_en(raiz)).get(producto_id) ?? 0;
				fuentes.push({
					almacen_id: raiz,
					almacen_nombre: text(doc?.name) || raiz,
					almacen_codigo: text(doc?.codigo),
					disponible: qty(saldo.libre - apartado_ficha),
					minimo: nivel.minimo,
					maximo: nivel.maximo,
				});
			}
		}

		const row = replenishment_row_almacen(product, {
			almacen_id: almacen_raiz,
			existencia,
			disponible,
			nivel: niveles.get(`${producto_id}|${almacen_raiz}`) ?? null,
			fuentes,
		});
		if (row) productos.push(row);
	}

	return {
		...cerrar(ordenar(productos)),
		almacen_id: almacen_raiz,
		almacen_nombre: text(scope.almacen.name) || text(scope.almacen.codigo),
		almacen_codigo: text(scope.almacen.codigo),
	};
}

export async function products_to_replenish(
	store: ImperiumStore,
	proveedor = '',
	almacen = '',
): Promise<ReplenishmentResult> {
	const products: ImperiumDoc[] = [];
	if (store.has('products')) {
		for await (const page of store.scan('products', {})) products.push(...page);
	}
	if (!text(almacen)) return build_replenishment(products, proveedor);
	return products_to_replenish_por_almacen(store, products, proveedor, almacen);
}
