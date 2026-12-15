/**
 * Servicio de reservas de inventario (F0.2): una sola regla de apartado para
 * el POS, los pedidos y los canales de venta.
 *
 * - `reservar` aparta `cantidad_apartada` (y `products.existenciaApartada`)
 *   por almacén/ubicación y lote, sin sacar la existencia.
 * - `liberar(dedupe_key)` regresa lo apartado; `consumir(dedupe_key)` lo
 *   libera y descuenta la existencia en las mismas ubicaciones y lotes.
 * - Idempotente por `dedupe_key`: repetir la llamada no duplica, porque el
 *   estado se deriva de los movimientos `apartado_logistica` /
 *   `liberacion_logistica` / `salida_entrega` que la propia reserva deja
 *   (con dedupe `<dedupe_key>@<ubicacion>[#<lote>]`, `<dedupe_key>:liberar@…`
 *   y `<dedupe_key>:consumir@…`).
 * - El store no tiene transacciones: el servicio serializa por producto (un
 *   candado en proceso, como `support-bridge`) y valida todo el plan antes
 *   de escribir, así que dos reservas concurrentes del último artículo no
 *   pueden pasar las dos. La existencia negativa se rige por
 *   `negative-stock.ts` igual que en el resto del núcleo.
 */
import { apply_quant_delta, find_warehouse_location, product_has_quants } from './delivery-return-flow.ts';
import type { ImperiumDoc } from './envelope.ts';
import { compute_picking_route, round_quantity } from './inventory-picking.ts';
import { es_canal_externo, es_canal_externo_en_arbol } from './location-flow.ts';
import { allow_negative_stock } from './negative-stock.ts';
import type { ImperiumStore } from './store.ts';
import { scope_stock, warehouse_scope, type WarehouseScope } from './warehouse-scope.ts';

export const RESERVA_MOVIMIENTO = 'apartado_logistica';
export const LIBERACION_MOVIMIENTO = 'liberacion_logistica';
export const CONSUMO_MOVIMIENTO = 'salida_entrega';

export type ReservaEstado = 'apartada' | 'liberada' | 'consumida' | 'sin_reserva';

export type ReservaPorcion = {
	ubicacion_id: string;
	ubicacion_codigo: string;
	lote: string;
	lote_codigo: string;
	fecha_caducidad: string;
	cantidad: number;
	/** La porción tocó (o tocará) filas de `inventory-stock-quant`. */
	quant: boolean;
};

export type ReservaResultado = {
	dedupe_key: string;
	producto_id: string;
	/** Solicitada en `reservar`, movida en `liberar`/`consumir`, neta en `consultar_reserva`. */
	cantidad: number;
	estado: ReservaEstado;
	/** La llamada no escribió: la `dedupe_key` ya estaba aplicada. */
	repetida?: boolean;
	porciones: ReservaPorcion[];
};

export type ReservaEntrada = {
	dedupe_key: string;
	producto_id: string;
	cantidad: number;
	/** Almacén (con sububicaciones) del que se aparta. */
	almacen_id?: string;
	/** Ubicación exacta; manda sobre el almacén. */
	ubicacion_id?: string;
	/** Alcance ya resuelto (lo usa el POS); manda sobre los dos anteriores. */
	scope?: WarehouseScope | null;
	/** Lote exacto (`lote` o su código); sin él manda el orden de surtido. */
	lote?: string;
	lote_codigo?: string;
	fecha_caducidad?: string;
	documento_tipo?: string;
	documento_id?: string;
	documento_modelo?: string;
	documento_nombre?: string;
	documento_referencia?: string;
	descripcion?: string;
	nombre_movimiento?: string;
};

export type MovimientoReservaOpciones = {
	producto_id?: string;
	/** Tope a liberar/consumir; sin él se mueve el neto completo de la reserva. */
	cantidad?: number;
	almacen_id?: string;
	ubicacion_id?: string;
	scope?: WarehouseScope | null;
	documento_tipo?: string;
	documento_id?: string;
	documento_modelo?: string;
	documento_nombre?: string;
	documento_referencia?: string;
	descripcion?: string;
	nombre_movimiento?: string;
};

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function ref_id(value: unknown): string {
	if (value == null || value === '') return '';
	if (typeof value === 'object') return String((value as { _id?: unknown })._id ?? '').trim();
	return String(value).trim();
}

const locks = new Map<string, Promise<unknown>>();

function con_candado<T>(producto_id: string, fn: () => Promise<T>): Promise<T> {
	const previous = locks.get(producto_id) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(fn);
	const tail = next.catch(() => undefined);
	locks.set(producto_id, tail);
	void tail.then(() => {
		if (locks.get(producto_id) === tail) locks.delete(producto_id);
	});
	return next;
}

function quant_libre(row: ImperiumDoc): number {
	if (row.cantidad_disponible != null && row.cantidad_disponible !== '') return Number(row.cantidad_disponible);
	return Number(row.cantidad ?? 0) - Number(row.cantidad_apartada ?? 0);
}

async function quants_en(
	store: ImperiumStore,
	producto: string,
	ubicacion: string,
): Promise<ImperiumDoc[]> {
	if (!store.has('inventory-stock-quant') || !producto || !ubicacion) return [];
	const { rows } = await store.find_many('inventory-stock-quant', {
		where: { producto, ubicacion },
		take: 500,
		include_inactive: true,
		populate: false,
	});
	return rows;
}

async function escribir_apartada(store: ImperiumStore, row: ImperiumDoc, apartada: number): Promise<void> {
	const cantidad = round_quantity(Number(row.cantidad ?? 0));
	const cantidad_apartada = round_quantity(apartada);
	await store.update('inventory-stock-quant', String(row._id), {
		cantidad_apartada,
		cantidad_disponible: round_quantity(cantidad - cantidad_apartada),
	});
	row.cantidad_apartada = cantidad_apartada;
	row.cantidad_disponible = round_quantity(cantidad - cantidad_apartada);
}

type PorcionPlan = ReservaPorcion & { fila_id?: string; desborde?: boolean };

/** Suma lo apartado en la ubicación/lote de la porción (o según el reparto clásico si desborda). */
async function sumar_apartada(
	store: ImperiumStore,
	product: ImperiumDoc,
	porcion: PorcionPlan,
): Promise<void> {
	const producto = String(product._id ?? '');
	if (porcion.fila_id) {
		const row = await store.find_id('inventory-stock-quant', porcion.fila_id);
		if (row) {
			await escribir_apartada(store, row, Number(row.cantidad_apartada ?? 0) + porcion.cantidad);
			return;
		}
	}
	const rows = await quants_en(store, producto, porcion.ubicacion_id);
	let restante = round_quantity(porcion.cantidad);
	const orden = [...rows].sort((a, b) => {
		const lote = Number(Boolean(text(a.lote))) - Number(Boolean(text(b.lote)));
		if (lote) return lote;
		return (text(a.fecha_caducidad) || '9999').localeCompare(text(b.fecha_caducidad) || '9999');
	});
	for (const row of orden) {
		if (restante <= 0) break;
		const tomar = round_quantity(Math.min(Math.max(quant_libre(row), 0), restante));
		if (tomar <= 0) continue;
		await escribir_apartada(store, row, Number(row.cantidad_apartada ?? 0) + tomar);
		restante = round_quantity(restante - tomar);
	}
	if (restante <= 0) return;
	const sin_lote = rows.find((row) => !text(row.lote)) ?? rows[0];
	if (sin_lote) {
		await escribir_apartada(store, sin_lote, Number(sin_lote.cantidad_apartada ?? 0) + restante);
		return;
	}
	await store.insert('inventory-stock-quant', {
		name: `${text(product.codigo) || text(product.name) || producto} @ ${porcion.ubicacion_codigo}`,
		producto,
		producto_id: producto,
		producto_nombre: product.name,
		producto_codigo: product.codigo,
		ubicacion: porcion.ubicacion_id,
		ubicacion_id: porcion.ubicacion_id,
		ubicacion_codigo: porcion.ubicacion_codigo,
		cantidad: 0,
		cantidad_apartada: restante,
		cantidad_disponible: round_quantity(-restante),
		is_active: true,
	});
}

/** Baja lo apartado de la fila del lote (o reparte como el apartado clásico). Devuelve si tocó filas. */
async function soltar_apartada(
	store: ImperiumStore,
	producto: string,
	ubicacion: string,
	cantidad: number,
	lote = '',
	lote_codigo = '',
): Promise<boolean> {
	const rows = await quants_en(store, producto, ubicacion);
	if (!rows.length) return false;
	const exacto = lote || lote_codigo
		? rows.find((row) => text(row.lote) === lote || (lote_codigo && text(row.lote_codigo) === lote_codigo))
		: undefined;
	if (exacto) {
		const tiene = round_quantity(Math.max(Number(exacto.cantidad_apartada ?? 0), 0));
		const soltar = round_quantity(Math.min(tiene, cantidad));
		if (soltar > 0) await escribir_apartada(store, exacto, tiene - soltar);
		return true;
	}
	let restante = round_quantity(cantidad);
	let toco = false;
	for (const row of [...rows].sort((a, b) => {
		const lote = Number(Boolean(text(a.lote))) - Number(Boolean(text(b.lote)));
		if (lote) return lote;
		const caduca = (text(a.fecha_caducidad) || '9999').localeCompare(text(b.fecha_caducidad) || '9999');
		if (caduca) return caduca;
		return Number(b.cantidad_apartada ?? 0) - Number(a.cantidad_apartada ?? 0);
	})) {
		if (restante <= 0) break;
		const tiene = round_quantity(Math.max(Number(row.cantidad_apartada ?? 0), 0));
		const soltar = round_quantity(Math.min(tiene, restante));
		if (soltar <= 0) continue;
		await escribir_apartada(store, row, tiene - soltar);
		restante = round_quantity(restante - soltar);
		toco = true;
	}
	return toco;
}

type FamiliaReserva = { reserva: ImperiumDoc[]; liberacion: ImperiumDoc[]; consumo: ImperiumDoc[] };

/** Bases del dedupe de liberación: la del servicio y la clásica del POS (`:reserve:` → `:release:`). */
function bases_liberacion(dedupe_key: string): string[] {
	const bases = [`${dedupe_key}:liberar`];
	const pos = dedupe_key.match(/^(.*):reserve:(.*)$/);
	if (pos) bases.push(`${pos[1]}:release:${pos[2]}`);
	return bases;
}

function es_de_reserva(dedupe: string, base: string): boolean {
	return dedupe === base || dedupe.startsWith(`${base}@`);
}

async function movimientos_familia(
	store: ImperiumStore,
	dedupe_key: string,
	pista: { producto_id?: string; documento_id?: string } = {},
): Promise<FamiliaReserva> {
	const familia: FamiliaReserva = { reserva: [], liberacion: [], consumo: [] };
	if (!store.has('inventory-movement') || !dedupe_key) return familia;
	const where = pista.producto_id
		? { producto: pista.producto_id }
		: pista.documento_id
			? { documento_id: pista.documento_id }
			: undefined;
	const bases_lib = bases_liberacion(dedupe_key);
	for await (const page of store.scan('inventory-movement', { where, include_inactive: true })) {
		for (const row of page) {
			const dedupe = text(row.dedupe_key);
			if (!dedupe) continue;
			if (pista.producto_id) {
				const pid = ref_id(row.producto) || text(row.producto_id);
				if (pid && pid !== pista.producto_id) continue;
			}
			const tipo = text(row.tipo_movimiento);
			if (tipo === RESERVA_MOVIMIENTO && es_de_reserva(dedupe, dedupe_key)) familia.reserva.push(row);
			else if (tipo === LIBERACION_MOVIMIENTO && bases_lib.some((b) => es_de_reserva(dedupe, b))) familia.liberacion.push(row);
			else if (tipo === CONSUMO_MOVIMIENTO && es_de_reserva(dedupe, `${dedupe_key}:consumir`)) familia.consumo.push(row);
		}
	}
	return familia;
}

type PorcionNeta = ReservaPorcion & { fila_movimiento?: ImperiumDoc };

function clave_porcion(ubicacion_id: string, lote_codigo: string, lote: string): string {
	return `${ubicacion_id}|${lote_codigo || lote}`;
}

/** Neto apartado por ubicación/lote: reserva − liberación − consumo, en el orden en que se apartó. */
function porciones_netas(familia: FamiliaReserva): PorcionNeta[] {
	const neto = new Map<string, PorcionNeta>();
	const sumar = (row: ImperiumDoc, sign: 1 | -1) => {
		const ubicacion_id =
			ref_id(row.ubicacion_origen) || text(row.ubicacion_origen_id) || ubicacion_de_dedupe(text(row.dedupe_key));
		const lote = text(row.lote);
		const lote_codigo = text(row.lote_codigo);
		const clave = clave_porcion(ubicacion_id, lote_codigo, lote);
		const prev = neto.get(clave);
		const cantidad = round_quantity((prev?.cantidad ?? 0) + sign * Number(row.cantidad ?? 0));
		neto.set(clave, {
			ubicacion_id,
			ubicacion_codigo: text(row.ubicacion_origen_nombre) || prev?.ubicacion_codigo || '',
			lote,
			lote_codigo,
			fecha_caducidad: text(row.fecha_caducidad),
			cantidad,
			quant: Boolean(ubicacion_id),
			fila_movimiento: sign > 0 ? row : prev?.fila_movimiento,
		});
	};
	for (const row of familia.reserva) sumar(row, 1);
	for (const row of familia.liberacion) sumar(row, -1);
	for (const row of familia.consumo) sumar(row, -1);
	return [...neto.values()].filter((p) => p.cantidad > 0);
}

function ubicacion_de_dedupe(dedupe: string): string {
	const at = dedupe.lastIndexOf('@');
	if (at < 0) return '';
	return dedupe.slice(at + 1).split('#')[0] ?? '';
}

function estado_de(familia: FamiliaReserva, neto: PorcionNeta[]): ReservaEstado {
	if (!familia.reserva.length) return 'sin_reserva';
	if (neto.length) return 'apartada';
	if (familia.consumo.length) return 'consumida';
	return 'liberada';
}

async function alcance_de(
	store: ImperiumStore,
	entrada: { almacen_id?: string; ubicacion_id?: string; scope?: WarehouseScope | null },
): Promise<WarehouseScope | null> {
	if (entrada.scope !== undefined) return entrada.scope;
	if (text(entrada.ubicacion_id)) {
		const id = text(entrada.ubicacion_id);
		const doc = store.has('inventory-internal-location')
			? await store.find_id('inventory-internal-location', id)
			: null;
		return { almacen: doc ?? ({ _id: id } as ImperiumDoc), ids: new Set([id]) };
	}
	if (text(entrada.almacen_id)) {
		const scope = await warehouse_scope(store, entrada.almacen_id);
		if (!scope) throw new Error('El almacén no existe');
		return scope;
	}
	return null;
}

function sin_existencia(
	cantidad: number,
	nombre: string,
	scope: WarehouseScope | null,
	libre: number,
): Error {
	const donde = scope
		? ` en ${text(scope.almacen.name) || text(scope.almacen.codigo) || 'el almacén'}`
		: '';
	return new Error(`No hay existencia libre para apartar ${cantidad} de ${nombre}${donde} (libre ${libre})`);
}

async function insertar_movimiento(
	store: ImperiumStore,
	registro: ImperiumDoc,
): Promise<void> {
	if (!store.has('inventory-movement')) return;
	await store.insert('inventory-movement', registro);
}

/**
 * Aparta existencia. Repetir la misma `dedupe_key` devuelve la reserva tal
 * como quedó, sin duplicar. Si no alcanza y los negativos están bloqueados,
 * lanza antes de escribir nada.
 */
export async function reservar(store: ImperiumStore, entrada: ReservaEntrada): Promise<ReservaResultado> {
	const dedupe_key = text(entrada.dedupe_key);
	const producto_id = text(entrada.producto_id);
	const cantidad = round_quantity(Number(entrada.cantidad ?? 0));
	if (!dedupe_key) throw new Error('La reserva requiere una dedupe_key');
	if (!producto_id) throw new Error('La reserva requiere un producto');
	if (!(cantidad > 0)) throw new Error('La reserva requiere una cantidad mayor a 0');
	return con_candado(producto_id, async () => {
		const previa = await movimientos_familia(store, dedupe_key, { producto_id });
		if (previa.reserva.length) {
			const neto = porciones_netas(previa);
			return {
				dedupe_key,
				producto_id,
				cantidad: round_quantity(neto.reduce((s, p) => s + p.cantidad, 0)),
				estado: estado_de(previa, neto),
				repetida: true,
				porciones: neto,
			};
		}
		const product = store.has('products') ? await store.find_id('products', producto_id) : null;
		if (!product) throw new Error('El producto no existe');
		const scope = await alcance_de(store, entrada);
		const nombre = text(product.name) || producto_id;
		const negativos = await allow_negative_stock(store);
		const con_quants =
			Boolean(scope) && store.has('inventory-stock-quant') && (await product_has_quants(store, producto_id));

		// Plan completo antes de escribir: si falta existencia se lanza sin tocar nada.
		const porciones: PorcionPlan[] = [];
		if (con_quants && scope) {
			if (text(entrada.lote) || text(entrada.lote_codigo)) {
				let restante = cantidad;
				const filas: ImperiumDoc[] = [];
				for (const ubicacion of scope.ids) filas.push(...(await quants_en(store, producto_id, ubicacion)));
				const del_lote = filas
					.filter(
						(row) =>
							(text(entrada.lote) && text(row.lote) === text(entrada.lote)) ||
							(text(entrada.lote_codigo) && text(row.lote_codigo) === text(entrada.lote_codigo)) ||
							(!text(entrada.lote_codigo) && text(entrada.lote) && text(row.lote_codigo) === text(entrada.lote)),
					)
					.sort((a, b) =>
						(text(a.fecha_caducidad) || '9999').localeCompare(text(b.fecha_caducidad) || '9999') ||
						text(a.lote_codigo).localeCompare(text(b.lote_codigo)),
					);
				for (const row of del_lote) {
					if (restante <= 0) break;
					const tomar = round_quantity(Math.min(Math.max(quant_libre(row), 0), restante));
					if (tomar <= 0) continue;
					porciones.push({
						ubicacion_id: text(row.ubicacion) || ref_id(row.ubicacion_id),
						ubicacion_codigo: text(row.ubicacion_codigo),
						lote: text(row.lote),
						lote_codigo: text(row.lote_codigo),
						fecha_caducidad: text(row.fecha_caducidad),
						cantidad: tomar,
						quant: true,
						fila_id: text(row._id),
					});
					restante = round_quantity(restante - tomar);
				}
				if (restante > 0) {
					if (!negativos) throw sin_existencia(cantidad, nombre, scope, round_quantity(cantidad - restante));
					porciones.push(porcion_desborde(scope, restante));
				}
			} else {
				// El pedido de FBA o Full aparta en su almacén virtual. Otro alcance
				// sigue sin surtir desde canal_externo.
				const incluir_canal_externo =
					es_canal_externo(scope.almacen) || (await es_canal_externo_en_arbol(store, scope.almacen));
				const route = await compute_picking_route(store, producto_id, cantidad, {
					ubicaciones: scope.ids,
					incluir_canal_externo,
				});
				const filas: ImperiumDoc[] = [];
				for (const renglon of route.renglones) {
					if (!filas.length) {
						for (const ubicacion of scope.ids) filas.push(...(await quants_en(store, producto_id, ubicacion)));
					}
					const fila = filas.find(
						(row) =>
							(text(row.ubicacion) || ref_id(row.ubicacion_id)) === renglon.ubicacion &&
							text(row.lote) === renglon.lote &&
							(!renglon.lote_codigo || text(row.lote_codigo) === renglon.lote_codigo),
					);
					porciones.push({
						ubicacion_id: renglon.ubicacion,
						ubicacion_codigo: renglon.ubicacion_codigo,
						lote: renglon.lote,
						lote_codigo: renglon.lote_codigo,
						fecha_caducidad: renglon.fecha_caducidad,
						cantidad: renglon.tomar,
						quant: true,
						fila_id: fila ? text(fila._id) : undefined,
					});
				}
				if (route.faltante > 0) {
					if (!negativos) throw sin_existencia(cantidad, nombre, scope, round_quantity(cantidad - route.faltante));
					porciones.push(porcion_desborde(scope, route.faltante));
				}
			}
		} else if (scope) {
			const libre = await scope_stock(store, product, scope, { libre: true });
			if (cantidad > libre && !negativos) throw sin_existencia(cantidad, nombre, scope, libre);
		} else {
			const libre = round_quantity(
				Number(product.existencia ?? 0) - Math.max(Number(product.existenciaApartada ?? 0), 0),
			);
			if (cantidad > libre && !negativos) throw sin_existencia(cantidad, nombre, null, libre);
		}
		if (!porciones.length) {
			const doc =
				scope?.almacen ??
				(store.has('inventory-internal-location') ? await find_warehouse_location(store) : null);
			porciones.push({
				ubicacion_id: doc?._id ? String(doc._id) : '',
				ubicacion_codigo: text(doc?.codigo) || text(doc?.name),
				lote: '',
				lote_codigo: '',
				fecha_caducidad: '',
				cantidad,
				quant: false,
			});
		}

		const previo = round_quantity(Math.max(Number(product.existenciaApartada ?? 0), 0));
		await store.update('products', producto_id, {
			existenciaApartada: round_quantity(previo + cantidad),
		});
		const total = round_quantity(Number(product.existencia ?? 0));
		let running = previo;
		for (const porcion of porciones) {
			if (porcion.quant) await sumar_apartada(store, product, porcion);
			const next = round_quantity(Math.max(running + porcion.cantidad, 0));
			const loc = porcion.ubicacion_id
				? store.has('inventory-internal-location')
					? await store.find_id('inventory-internal-location', porcion.ubicacion_id)
					: null
				: null;
			const lote_txt = porcion.lote_codigo || porcion.lote;
			await insertar_movimiento(store, {
				name: entrada.nombre_movimiento || `Apartado ${nombre}`,
				producto: producto_id,
				producto_id,
				producto_nombre: product.name,
				producto_codigo: product.codigo,
				tipo_movimiento: RESERVA_MOVIMIENTO,
				ubicacion_origen: porcion.ubicacion_id || loc?._id || undefined,
				ubicacion_origen_id: porcion.ubicacion_id || loc?._id || undefined,
				ubicacion_origen_nombre: loc?.name || porcion.ubicacion_codigo || undefined,
				...(porcion.lote
					? {
							lote: porcion.lote,
							lote_codigo: porcion.lote_codigo,
							...(porcion.fecha_caducidad ? { fecha_caducidad: porcion.fecha_caducidad } : {}),
						}
					: {}),
				documento_tipo: entrada.documento_tipo || 'reserva',
				documento_id: entrada.documento_id || dedupe_key,
				documento_modelo: entrada.documento_modelo || undefined,
				documento_nombre: entrada.documento_nombre || entrada.documento_referencia || undefined,
				documento_referencia: entrada.documento_referencia || undefined,
				description: entrada.descripcion || 'Existencia apartada por el servicio de reservas',
				cantidad: porcion.cantidad,
				stock_total_previo: total,
				stock_total_resultante: total,
				stock_apartado_previo: running,
				stock_apartado_resultante: next,
				fecha_movimiento: new Date().toISOString(),
				dedupe_key:
					porcion.quant && porcion.ubicacion_id
						? `${dedupe_key}@${porcion.ubicacion_id}${lote_txt ? `#${lote_txt}` : ''}`
						: dedupe_key,
			});
			running = next;
		}
		return {
			dedupe_key,
			producto_id,
			cantidad,
			estado: 'apartada' as ReservaEstado,
			porciones: porciones.map(({ fila_id: _fila, desborde: _desborde, ...p }) => p),
		};
	});
}

function porcion_desborde(scope: WarehouseScope, cantidad: number): PorcionPlan {
	return {
		ubicacion_id: String(scope.almacen._id ?? ''),
		ubicacion_codigo: text(scope.almacen.codigo) || text(scope.almacen.name),
		lote: '',
		lote_codigo: '',
		fecha_caducidad: '',
		cantidad,
		quant: true,
		desborde: true,
	};
}

/** Estado y porciones netas de una reserva, sin escribir nada. */
export async function consultar_reserva(
	store: ImperiumStore,
	dedupe_key: string,
	opts: { producto_id?: string; documento_id?: string } = {},
): Promise<ReservaResultado> {
	const key = text(dedupe_key);
	const familia = await movimientos_familia(store, key, opts);
	const neto = porciones_netas(familia);
	const producto_id =
		text(opts.producto_id) ||
		(familia.reserva[0] ? ref_id(familia.reserva[0].producto) || text(familia.reserva[0].producto_id) : '');
	return {
		dedupe_key: key,
		producto_id,
		cantidad: round_quantity(neto.reduce((s, p) => s + p.cantidad, 0)),
		estado: estado_de(familia, neto),
		porciones: neto,
	};
}

async function mover_reserva(
	store: ImperiumStore,
	dedupe_key: string,
	accion: 'liberar' | 'consumir',
	opts: MovimientoReservaOpciones,
): Promise<ReservaResultado> {
	const key = text(dedupe_key);
	if (!key) throw new Error('La reserva requiere una dedupe_key');
	let producto_id = text(opts.producto_id);
	if (!producto_id) {
		const familia0 = await movimientos_familia(store, key, { documento_id: opts.documento_id });
		const primera = familia0.reserva[0] ?? familia0.liberacion[0] ?? familia0.consumo[0];
		producto_id = primera ? ref_id(primera.producto) || text(primera.producto_id) : '';
	}
	if (!producto_id) {
		return { dedupe_key: key, producto_id: '', cantidad: 0, estado: 'sin_reserva', porciones: [] };
	}
	return con_candado(producto_id, async () => {
		const familia = await movimientos_familia(store, key, {
			producto_id,
			documento_id: opts.documento_id,
		});
		const neto = porciones_netas(familia);
		const product = store.has('products') ? await store.find_id('products', producto_id) : null;
		const scope = await alcance_de(store, opts).catch(() => null);
		const nombre = text(product?.name) || producto_id;
		const a_mover = round_quantity(
			Math.min(
				opts.cantidad != null ? Number(opts.cantidad) : Number.POSITIVE_INFINITY,
				neto.reduce((s, p) => s + p.cantidad, 0),
			),
		);

		if (!familia.reserva.length && !(opts.cantidad && Number(opts.cantidad) > 0)) {
			return { dedupe_key: key, producto_id, cantidad: 0, estado: 'sin_reserva', porciones: [] };
		}
		if (!familia.reserva.length && !product) {
			return { dedupe_key: key, producto_id, cantidad: 0, estado: 'sin_reserva', porciones: [] };
		}

		// Porciones finales: el neto conocido, o el reparto del alcance si la
		// reserva vieja no trae ubicación (apartados POS anteriores a 13.119).
		let porciones: PorcionPlan[] = [];
		if (familia.reserva.length) {
			let restante = a_mover;
			for (const p of neto) {
				if (restante <= 0) break;
				const tomar = round_quantity(Math.min(p.cantidad, restante));
				if (p.ubicacion_id) {
					porciones.push({ ...p, cantidad: tomar });
				} else if (scope) {
					let por_loc = tomar;
					for (const ubicacion of scope.ids) {
						if (por_loc <= 0) break;
						const rows = await quants_en(store, producto_id, ubicacion);
						const tiene = round_quantity(
							rows.reduce((s, row) => s + Math.max(Number(row.cantidad_apartada ?? 0), 0), 0),
						);
						const soltar = round_quantity(Math.min(tiene, por_loc));
						if (soltar <= 0) continue;
						const loc = await store.find_id('inventory-internal-location', ubicacion).catch(() => null);
						porciones.push({
							ubicacion_id: ubicacion,
							ubicacion_codigo: text(loc?.codigo),
							lote: '',
							lote_codigo: '',
							fecha_caducidad: '',
							cantidad: soltar,
							quant: true,
						});
						por_loc = round_quantity(por_loc - soltar);
					}
					// Lo que el alcance ya no tiene apartado no se toca en filas,
					// pero sí baja de `existenciaApartada` (comportamiento clásico).
					if (por_loc > 0) porciones.push({ ...p, cantidad: por_loc, quant: false });
				} else {
					porciones.push({ ...p, cantidad: tomar, quant: false });
				}
				restante = round_quantity(restante - tomar);
			}
		} else {
			// Sin movimientos de reserva (respaldo clásico del POS): solo baja
			// `existenciaApartada`; las filas por ubicación no se reescriben.
			const doc =
				scope?.almacen ??
				(store.has('inventory-internal-location') ? await find_warehouse_location(store) : null);
			porciones = [
				{
					ubicacion_id: doc?._id ? String(doc._id) : '',
					ubicacion_codigo: text(doc?.codigo) || text(doc?.name),
					lote: '',
					lote_codigo: '',
					fecha_caducidad: '',
					cantidad: round_quantity(Number(opts.cantidad ?? 0)),
					quant: false,
				},
			];
		}

		const previo = round_quantity(Math.max(Number(product?.existenciaApartada ?? 0), 0));
		const movido = round_quantity(porciones.reduce((s, p) => s + p.cantidad, 0));
		const negativos = product ? await allow_negative_stock(store) : true;
		const total_previo = round_quantity(Number(product?.existencia ?? 0));
		const salida_total =
			accion === 'consumir'
				? negativos
					? movido
					: round_quantity(Math.min(movido, Math.max(total_previo, 0)))
				: 0;
		if (product) {
			await store.update('products', producto_id, {
				existenciaApartada: round_quantity(Math.max(previo - movido, 0)),
				...(accion === 'consumir'
					? { existencia: round_quantity(total_previo - salida_total) }
					: {}),
			});
		}
		let running_apartado = previo;
		let running_total = total_previo;
		let salida_restante = salida_total;
		for (const porcion of porciones) {
			if (porcion.quant && porcion.ubicacion_id) {
				if (accion === 'liberar') {
					await soltar_apartada(
						store,
						producto_id,
						porcion.ubicacion_id,
						porcion.cantidad,
						porcion.lote,
						porcion.lote_codigo,
					);
				} else {
					await consumir_en_filas(store, producto_id, porcion, product);
				}
			}
			const lote_txt = porcion.lote_codigo || porcion.lote;
			const sufijo = porcion.ubicacion_id ? `@${porcion.ubicacion_id}${lote_txt ? `#${lote_txt}` : ''}` : '';
			const desde = familia.reserva[0];
			const next_apartado = round_quantity(Math.max(running_apartado - porcion.cantidad, 0));
			const baja_total =
				accion === 'consumir' ? round_quantity(Math.min(porcion.cantidad, salida_restante)) : 0;
			const next_total = round_quantity(running_total - baja_total);
			salida_restante = round_quantity(salida_restante - baja_total);
			await insertar_movimiento(store, {
				name:
					opts.nombre_movimiento ||
					`${accion === 'liberar' ? 'Liberación' : 'Consumo'} ${nombre}`,
				producto: producto_id,
				producto_id,
				producto_nombre: product?.name,
				producto_codigo: product?.codigo,
				tipo_movimiento: accion === 'liberar' ? LIBERACION_MOVIMIENTO : CONSUMO_MOVIMIENTO,
				ubicacion_origen: porcion.ubicacion_id || undefined,
				ubicacion_origen_id: porcion.ubicacion_id || undefined,
				ubicacion_origen_nombre: porcion.ubicacion_codigo || undefined,
				...(porcion.lote
					? {
							lote: porcion.lote,
							lote_codigo: porcion.lote_codigo,
							...(porcion.fecha_caducidad ? { fecha_caducidad: porcion.fecha_caducidad } : {}),
						}
					: {}),
				documento_tipo: opts.documento_tipo || desde?.documento_tipo || 'reserva',
				documento_id: opts.documento_id || desde?.documento_id || key,
				documento_modelo: opts.documento_modelo || desde?.documento_modelo || undefined,
				documento_nombre:
					opts.documento_nombre || opts.documento_referencia || desde?.documento_nombre || desde?.documento_referencia || undefined,
				documento_referencia: opts.documento_referencia || desde?.documento_referencia || undefined,
				description:
					opts.descripcion ||
					(accion === 'liberar'
						? 'Liberación de reserva de inventario'
						: 'Consumo de reserva de inventario'),
				cantidad: porcion.cantidad,
				stock_total_previo: running_total,
				stock_total_resultante: next_total,
				stock_apartado_previo: running_apartado,
				stock_apartado_resultante: next_apartado,
				fecha_movimiento: new Date().toISOString(),
				dedupe_key: `${key}:${accion === 'liberar' ? 'liberar' : 'consumir'}${sufijo}`,
			});
			running_apartado = next_apartado;
			running_total = next_total;
		}
		const despues = await movimientos_familia(store, key, { producto_id });
		const neto_despues = porciones_netas(despues);
		return {
			dedupe_key: key,
			producto_id,
			cantidad: movido,
			estado: estado_de(despues, neto_despues),
			...(movido <= 0 && familia.reserva.length ? { repetida: true } : {}),
			porciones: porciones.map(({ fila_id: _fila, desborde: _desborde, ...p }) => p),
		};
	});
}

async function consumir_en_filas(
	store: ImperiumStore,
	producto_id: string,
	porcion: PorcionPlan,
	product: ImperiumDoc | null,
): Promise<void> {
	const rows = await quants_en(store, producto_id, porcion.ubicacion_id);
	const fila =
		(porcion.fila_id ? rows.find((row) => text(row._id) === porcion.fila_id) : undefined) ??
		(porcion.lote || porcion.lote_codigo
			? rows.find(
					(row) =>
						(porcion.lote && text(row.lote) === porcion.lote) ||
						(porcion.lote_codigo && text(row.lote_codigo) === porcion.lote_codigo),
				)
			: undefined);
	if (fila) {
		const cantidad = round_quantity(Number(fila.cantidad ?? 0) - porcion.cantidad);
		const apartada = round_quantity(
			Math.max(Number(fila.cantidad_apartada ?? 0) - porcion.cantidad, 0),
		);
		await store.update('inventory-stock-quant', String(fila._id), {
			cantidad,
			cantidad_apartada: apartada,
			cantidad_disponible: round_quantity(cantidad - apartada),
		});
		return;
	}
	await soltar_apartada(store, producto_id, porcion.ubicacion_id, porcion.cantidad, porcion.lote, porcion.lote_codigo);
	await apply_quant_delta(store, {
		producto: producto_id,
		producto_nombre: text(product?.name),
		producto_codigo: text(product?.codigo),
		ubicacion: porcion.ubicacion_id,
		ubicacion_codigo: porcion.ubicacion_codigo,
		delta: -porcion.cantidad,
		...(porcion.lote
			? { lote: porcion.lote, lote_codigo: porcion.lote_codigo, fecha_caducidad: porcion.fecha_caducidad }
			: {}),
	});
}

/** Regresa lo apartado por la `dedupe_key` a las mismas ubicaciones y lotes. */
export async function liberar(
	store: ImperiumStore,
	dedupe_key: string,
	opts: MovimientoReservaOpciones = {},
): Promise<ReservaResultado> {
	return mover_reserva(store, dedupe_key, 'liberar', opts);
}

/** Consume la reserva: libera lo apartado y descuenta la existencia en su lugar. */
export async function consumir(
	store: ImperiumStore,
	dedupe_key: string,
	opts: MovimientoReservaOpciones = {},
): Promise<ReservaResultado> {
	return mover_reserva(store, dedupe_key, 'consumir', opts);
}
