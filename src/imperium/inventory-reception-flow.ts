/**
 * Recepciones de almacén: from-PO, faltante, acomodar y reservar
 * como el service original.
 */
import { as_array, as_object, type ImperiumDoc } from './envelope.ts';
import {
	apply_quant_delta,
	quant_total_for_pair,
	product_has_quants,
	recompute_product_existencia,
} from './delivery-return-flow.ts';
import { resolve_reception_location, supplier_display_name } from './purchase-order-flow.ts';
import { is_record_id } from './record-id.ts';
import { compute_picking_route } from './inventory-picking.ts';
import { es_canal_externo_en_arbol } from './location-flow.ts';
import { owning_warehouse, scope_stock, warehouse_scope } from './warehouse-scope.ts';
import {
	apartados_de_pedidos_por_almacen,
	apartados_pos_en_ubicaciones,
	type ApartadoDePedido,
} from './inventory-logistics-flow.ts';
import type { ImperiumStore } from './store.ts';

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function ref_id(value: unknown): string {
	if (value == null) return '';
	if (typeof value === 'object') return String((value as { _id?: unknown })._id ?? '').trim();
	return String(value).trim();
}

function round_qty(value: number): number {
	return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

function pending_of(item: ImperiumDoc): number {
	return round_qty(Number(item.cantidad_esperada ?? 0) - Number(item.cantidad_recibida ?? 0));
}

function reserved_of(item: ImperiumDoc): number {
	return round_qty(
		as_array(item.reservas).reduce((acc, raw) => acc + Number(as_object(raw).cantidad ?? 0), 0),
	);
}

const OPEN_STATES = new Set(['pendiente', 'parcial', 'PENDING', 'PARTIAL']);

function pending_lines_from_po(po: ImperiumDoc, strict_product: boolean) {
	return as_array(po.articulos)
		.map((raw, index) => {
			const item = as_object(raw);
			const producto = ref_id(item.producto ?? item.product_id);
			if (!producto || !is_record_id(producto)) {
				if (strict_product) {
					throw new Error(
						`La línea ${index + 1} de la recepción necesita un producto válido`,
					);
				}
				return null;
			}
			const cantidad_esperada = round_qty(
				Number(item.cantidad ?? item.cantidad_esperada ?? 0) -
					Number(item.cantidad_recibida ?? 0),
			);
			if (cantidad_esperada <= 0) return null;
			return {
				producto,
				producto_nombre: text(item.producto_nombre ?? item.name),
				producto_codigo: text(item.producto_codigo ?? item.codigo),
				codigo_proveedor: text(item.codigo_proveedor),
				cantidad_esperada,
				cantidad_recibida: 0,
				cantidad_acomodada: 0,
				costo_unitario: Number(item.costo_unitario ?? item.costo ?? 0),
				reservas: [],
			};
		})
		.filter((line): line is NonNullable<typeof line> => Boolean(line));
}

async function find_open_reception(store: ImperiumStore, po_id: string) {
	for (const field of ['purchase_order', 'orden_compra'] as const) {
		const { rows } = await store.find_many('inventory-reception', {
			where: { [field]: po_id, estado: { in: [...OPEN_STATES] } },
			take: 1,
			sort: 'created_at:desc',
			populate: false,
		});
		const open = rows.find(
			(row) => row.is_active !== false && OPEN_STATES.has(text(row.estado)),
		);
		if (open) return open;
	}
	return null;
}

async function insert_reception_from_po(
	store: ImperiumStore,
	po: ImperiumDoc,
	articulos: ReturnType<typeof pending_lines_from_po>,
	extra: ImperiumDoc = {},
) {
	return store.insert('inventory-reception', {
		name: `Recepción ${po.name}`,
		description: text(extra.description),
		estado: 'pendiente',
		purchase_order: po._id,
		orden_compra: po._id,
		purchase_order_nombre: po.name,
		purchase_order_folio: po.folio_interno,
		proveedor: po.proveedor,
		proveedor_nombre: await supplier_display_name(store, po.proveedor_nombre, po.proveedor),
		proveedor_rfc: po.proveedor_rfc ?? '',
		uuid_xml: text(extra.uuid_xml) || text(po.uuid_xml),
		referencia: text(extra.referencia) || text(po.referencia_origen),
		fecha_esperada: extra.fecha_esperada,
		articulos,
		total_esperado: articulos.reduce((sum, line) => sum + line.cantidad_esperada, 0),
		total_recibido: 0,
	});
}

/**
 * Co-crea (o reutiliza) la recepción pendiente al guardar una OC,
 * igual que `ensure_pending_reception_from_purchase_order` del original.
 */
export async function ensure_pending_reception_from_purchase_order(
	store: ImperiumStore,
	purchase_order: ImperiumDoc,
): Promise<ImperiumDoc | null> {
	const po_id = text(purchase_order?._id);
	if (!po_id || !is_record_id(po_id) || !store.has('inventory-reception')) return null;
	if (text(purchase_order.estado) === 'archivada') return null;
	const existing = await find_open_reception(store, po_id);
	if (existing) return existing;
	const articulos = pending_lines_from_po(purchase_order, false);
	if (!articulos.length) return null;
	return insert_reception_from_po(store, purchase_order, articulos);
}

/**
 * Confirmar la orden no pasa por la recepción: descuenta la abierta
 * para que en camino no vuelva a contar lo ya recibido.
 */
export async function apply_receipt_to_open_reception(
	store: ImperiumStore,
	po_id: string,
	lines: Array<{ producto: string; cantidad: number }>,
): Promise<void> {
	if (!store.has('inventory-reception')) return;
	const open = await find_open_reception(store, po_id);
	if (!open) return;
	const articulos = as_array(open.articulos).map(as_object);
	const by_product = new Map(articulos.map((item) => [ref_id(item.producto), item]));
	let touched = false;
	for (const line of lines) {
		if (!(line.cantidad > 0)) continue;
		const item = by_product.get(ref_id(line.producto));
		if (!item) continue;
		item.cantidad_recibida = round_qty(Number(item.cantidad_recibida ?? 0) + line.cantidad);
		touched = true;
	}
	if (!touched) return;
	const total_esperado = round_qty(
		articulos.reduce((sum, item) => sum + Number(item.cantidad_esperada ?? 0), 0),
	);
	const total_recibido = round_qty(
		articulos.reduce((sum, item) => sum + Number(item.cantidad_recibida ?? 0), 0),
	);
	let estado = text(open.estado);
	if (total_esperado > 0 && total_recibido + 1e-6 >= total_esperado) estado = 'recibida';
	else if (total_recibido > 0) estado = 'parcial';
	await store.update('inventory-reception', String(open._id), {
		articulos,
		total_esperado,
		total_recibido,
		estado,
		fecha_confirmacion: new Date().toISOString(),
	});
}

export async function create_reception_from_purchase_order(
	store: ImperiumStore,
	purchase_order_id: string,
	body: ImperiumDoc,
): Promise<ImperiumDoc> {
	const po_id = text(purchase_order_id);
	if (!po_id || !is_record_id(po_id)) {
		throw new Error('Se necesita el id de la orden de compra');
	}
	const po = await store.find_id('purchase-order', po_id);
	if (!po || po.is_active === false) {
		throw new Error('No se encontró la orden de compra indicada');
	}
	if (text(po.estado) === 'archivada') {
		throw new Error('No puedes crear recepciones de una orden de compra archivada');
	}
	const raw_lines = as_array(body.articulos);
	const source = raw_lines.length
		? raw_lines.map(as_object)
		: as_array(po.articulos).map((raw) => {
				const item = as_object(raw);
				return {
					producto: item.producto ?? item.product_id,
					producto_nombre: item.producto_nombre ?? item.name,
					producto_codigo: item.producto_codigo ?? item.codigo,
					codigo_proveedor: item.codigo_proveedor,
					cantidad_esperada: round_qty(
						Number(item.cantidad ?? 0) - Number(item.cantidad_recibida ?? 0),
					),
					costo_unitario: item.costo_unitario ?? item.costo,
				};
			});
	const articulos = source.map((line, index) => {
		const producto = ref_id(line.producto);
		if (!producto || !is_record_id(producto)) {
			throw new Error(`La línea ${index + 1} de la recepción necesita un producto válido`);
		}
		return {
			producto,
			producto_nombre: text(line.producto_nombre),
			producto_codigo: text(line.producto_codigo),
			codigo_proveedor: text(line.codigo_proveedor),
			cantidad_esperada: round_qty(Number(line.cantidad_esperada ?? 0)),
			cantidad_recibida: 0,
			cantidad_acomodada: 0,
			costo_unitario: Number(line.costo_unitario ?? 0),
			reservas: [],
		};
	}).filter((line) => line.cantidad_esperada > 0);
	if (!articulos.length) {
		throw new Error('La orden de compra no tiene cantidades pendientes por recibir');
	}
	const created = await store.insert('inventory-reception', {
		name: `Recepción ${po.name}`,
		description: text(body.description),
		estado: 'pendiente',
		purchase_order: po._id,
		orden_compra: po._id,
		purchase_order_nombre: po.name,
		purchase_order_folio: po.folio_interno,
		proveedor: po.proveedor,
		proveedor_nombre: await supplier_display_name(store, po.proveedor_nombre, po.proveedor),
		proveedor_rfc: po.proveedor_rfc ?? '',
		uuid_xml: text(body.uuid_xml) || text(po.uuid_xml),
		referencia: text(body.referencia) || text(po.referencia_origen),
		fecha_esperada: body.fecha_esperada,
		articulos,
		total_esperado: articulos.reduce((sum, line) => sum + line.cantidad_esperada, 0),
		total_recibido: 0,
	});
	return created;
}

export async function create_reception_backorder(
	store: ImperiumStore,
	reception_id: string,
): Promise<ImperiumDoc> {
	const id = text(reception_id);
	const record = await store.find_id('inventory-reception', id);
	if (!record || record.is_active === false) {
		throw new Error('No se encontró la recepción indicada');
	}
	if (!OPEN_STATES.has(text(record.estado))) {
		throw new Error('La recepción ya fue cerrada o cancelada');
	}
	const remaining = as_array(record.articulos)
		.map(as_object)
		.map((item) => ({
			producto: item.producto,
			producto_nombre: item.producto_nombre,
			producto_codigo: item.producto_codigo,
			codigo_proveedor: item.codigo_proveedor,
			cantidad_esperada: pending_of(item),
			cantidad_recibida: 0,
			cantidad_acomodada: 0,
			costo_unitario: item.costo_unitario,
			reservas: as_array(item.reservas),
		}))
		.filter((item) => item.cantidad_esperada > 0);
	if (!remaining.length) {
		throw new Error('La recepción no tiene cantidades faltantes');
	}
	const closed_articulos = as_array(record.articulos).map((raw) => {
		const item = as_object(raw);
		return {
			...item,
			cantidad_esperada: Number(item.cantidad_recibida ?? 0),
			reservas: [],
		};
	});
	const total_recibido = closed_articulos.reduce(
		(sum, item) => sum + Number(item.cantidad_recibida ?? 0),
		0,
	);
	await store.update('inventory-reception', id, {
		articulos: closed_articulos,
		total_esperado: total_recibido,
		total_recibido,
		estado: 'recibida',
	});
	return store.insert('inventory-reception', {
		name: `${record.name} (faltante)`,
		description: record.description,
		estado: 'pendiente',
		purchase_order: record.purchase_order,
		orden_compra: record.purchase_order ?? record.orden_compra,
		purchase_order_nombre: record.purchase_order_nombre,
		purchase_order_folio: record.purchase_order_folio,
		proveedor: record.proveedor,
		proveedor_nombre: record.proveedor_nombre,
		proveedor_rfc: record.proveedor_rfc,
		uuid_xml: record.uuid_xml,
		referencia: record.referencia,
		fecha_esperada: record.fecha_esperada,
		articulos: remaining,
		total_esperado: remaining.reduce((sum, item) => sum + Number(item.cantidad_esperada ?? 0), 0),
		total_recibido: 0,
	});
}

function allows_storage(loc: ImperiumDoc | null): boolean {
	if (!loc) return false;
	return Boolean(loc.permite_almacenaje) && loc.permite_almacenaje !== 'false';
}

async function location_by_codigo(store: ImperiumStore, codigo: string) {
	const wanted = text(codigo).toUpperCase();
	if (!wanted || !store.has('inventory-internal-location')) return null;
	const exact = await store.find_where('inventory-internal-location', { codigo: wanted });
	if (exact) return exact;
	for await (const page of store.scan('inventory-internal-location', {
		include_inactive: true,
		fields: ['codigo'],
	})) {
		const hit = page.find((row) => text(row.codigo).toUpperCase() === wanted);
		if (hit) return hit;
	}
	return null;
}

/** Disponible del producto en la ubicación: de un lote o de todos sus lotes. */
async function quant_disponible(
	store: ImperiumStore,
	producto: string,
	ubicacion: string,
	lote?: string,
) {
	if (!store.has('inventory-stock-quant')) return 0;
	const { rows } = await store.find_many('inventory-stock-quant', {
		where: { producto, ubicacion },
		take: 500,
		sort: 'id:asc',
		include_inactive: true,
		populate: false,
	});
	const selected = lote === undefined ? rows : rows.filter((row) => text(row.lote) === lote);
	return round_qty(
		selected.reduce((sum, row) => {
			if (row.cantidad_disponible != null) return sum + Number(row.cantidad_disponible);
			return sum + Number(row.cantidad ?? 0) - Number(row.cantidad_apartada ?? 0);
		}, 0),
	);
}

/**
 * Traslado entre ubicaciones o entre almacenes. Con `lote` mueve ese lote; sin
 * él toma lo que no tiene lote y luego los lotes por caducidad, y cada lote
 * llega igual al destino (un movimiento por lote). Si el origen es un almacén
 * que no guarda producto en sí mismo (o `desde_almacen`), toma de sus
 * sububicaciones en orden de surtido: un movimiento por ubicación y lote.
 */
async function transferencia_disponible(
	store: ImperiumStore,
	producto_id: string,
	origen: ImperiumDoc,
	destino: ImperiumDoc,
	lote: string | undefined,
	scope: Awaited<ReturnType<typeof warehouse_scope>> | null,
	desde_sububicaciones: boolean,
): Promise<number> {
	if (desde_sububicaciones && scope) {
		let total = 0;
		for (const id of scope.ids) {
			if (id === String(destino._id)) continue;
			total = round_qty(total + (await quant_disponible(store, producto_id, id, lote)));
		}
		return total;
	}
	return quant_disponible(store, producto_id, String(origen._id), lote);
}

export async function register_internal_transfer(
	store: ImperiumStore,
	params: {
		producto: string;
		ubicacion_origen: string;
		ubicacion_destino: string;
		cantidad?: number;
		lote?: string;
		desde_almacen?: boolean;
		/** Sin nada libre que mover devuelve 0 en vez de fallar. */
		omitir_sin_libre?: boolean;
		/**
		 * Solo el servicio de sincronización de un canal mueve existencia de
		 * o hacia una ubicación `canal_externo`; a mano está prohibido.
		 */
		via_sincronizacion?: boolean;
	},
): Promise<number> {
	let cantidad = round_qty(Number(params.cantidad ?? 0));
	const auto_todo = params.desde_almacen === true && !(cantidad > 0);
	if (!(cantidad > 0) && !auto_todo) throw new Error('La cantidad a trasladar debe ser mayor a cero');
	const producto_id = text(params.producto);
	if (!producto_id || !is_record_id(producto_id)) {
		throw new Error('Debes indicar un producto válido');
	}
	const origen = await store.find_id('inventory-internal-location', params.ubicacion_origen);
	const destino = await store.find_id('inventory-internal-location', params.ubicacion_destino);
	if (!origen || !destino) throw new Error('La ubicación de origen o destino no existe');
	if (!params.via_sincronizacion) {
		if (await es_canal_externo_en_arbol(store, origen)) {
			throw new Error(
				`No se puede trasladar a mano desde ${text(origen.name || origen.codigo)}: es una ubicación de canal externo y solo se mueve por sincronización`,
			);
		}
		if (await es_canal_externo_en_arbol(store, destino)) {
			throw new Error(
				`No se puede trasladar a mano hacia ${text(destino.name || destino.codigo)}: es una ubicación de canal externo y solo se mueve por sincronización`,
			);
		}
	}
	const lote = text(params.lote) || undefined;
	const scope =
		!lote && (params.desde_almacen || !allows_storage(origen))
			? await warehouse_scope(store, origen._id)
			: null;
	const desde_sububicaciones = Boolean(scope && scope.ids.size > 1);
	if (auto_todo) {
		cantidad = await transferencia_disponible(
			store,
			producto_id,
			origen,
			destino,
			lote,
			scope,
			desde_sububicaciones,
		);
		if (!(cantidad > 0)) {
			if (params.omitir_sin_libre) return 0;
			throw new Error(
				`No hay existencia disponible en ${text(origen.name || origen.codigo)}`,
			);
		}
	}
	if ((!desde_sububicaciones && !allows_storage(origen)) || !allows_storage(destino)) {
		throw new Error('Origen y destino deben ser ubicaciones que permiten almacenaje');
	}
	if (String(origen._id) === String(destino._id)) {
		throw new Error('El origen y el destino no pueden ser la misma ubicación');
	}
	const product = await store.find_id('products', producto_id);
	if (!product) throw new Error('No se encontró el producto indicado');
	const almacen_origen = await owning_warehouse(store, origen._id);
	const almacen_destino = await owning_warehouse(store, destino._id);
	const entre_almacenes =
		Boolean(almacen_origen && almacen_destino) &&
		String(almacen_origen?._id) !== String(almacen_destino?._id);
	const existencia_previa = round_qty(Number(product.existencia ?? 0));
	if (!(await product_has_quants(store, producto_id))) {
		// Sin filas por ubicación toda la existencia está en el almacén general.
		await recompute_product_existencia(store, producto_id, {
			sin_filas_previas: true,
			delta: 0,
			existencia_previa,
		});
	}
	if (entre_almacenes && almacen_origen) {
		const disponible = await libre_sin_apartado_de_pedidos(store, product, almacen_origen);
		if (disponible !== null && cantidad > disponible.libre) {
			if (auto_todo) cantidad = disponible.libre;
			if (!(cantidad > 0) && params.omitir_sin_libre) return 0;
			if (!(cantidad > 0) || !auto_todo) {
				const pide = auto_todo ? '' : `${round_qty(Number(params.cantidad))} de `;
				throw traslado_apartado_error(
					`No se puede trasladar ${pide}${text(product.name)}: en ${text(almacen_origen.name || almacen_origen.codigo)} hay ${disponible.libre} libre y ${disponible.apartado} apartado por ${pedidos_que_apartan(disponible.pedidos)}`,
				);
			}
		}
	}
	const fuentes: Array<{ ubicacion: ImperiumDoc; cantidad: number }> = [];
	if (desde_sububicaciones && scope) {
		const ruta = await compute_picking_route(store, producto_id, cantidad, {
			ubicaciones: scope.ids,
			incluir_canal_externo: params.via_sincronizacion,
		});
		if (ruta.faltante > 0) {
			throw new Error(
				`No hay existencia disponible suficiente en ${text(origen.name || origen.codigo)} (disponible ${round_qty(cantidad - ruta.faltante)})${await quienes_apartan(store, producto_id, scope.ids, almacen_origen)}`,
			);
		}
		const por_ubicacion = new Map<string, number>();
		for (const r of ruta.renglones) {
			if (r.ubicacion === String(destino._id)) continue;
			por_ubicacion.set(r.ubicacion, round_qty((por_ubicacion.get(r.ubicacion) ?? 0) + r.tomar));
		}
		const tomado = round_qty([...por_ubicacion.values()].reduce((a, b) => a + b, 0));
		if (tomado < cantidad) {
			throw new Error('El destino está dentro del almacén de origen; elige una ubicación de origen');
		}
		for (const [ubicacion_id, qty] of por_ubicacion) {
			const ubicacion = await store.find_id('inventory-internal-location', ubicacion_id);
			if (ubicacion) fuentes.push({ ubicacion, cantidad: qty });
		}
	} else {
		const disponible = await quant_disponible(store, producto_id, String(origen._id), lote);
		if (cantidad > disponible) {
			throw new Error(
				`No hay existencia disponible suficiente en ${text(origen.codigo)} (disponible ${disponible})${await quienes_apartan(store, producto_id, new Set([String(origen._id)]), almacen_origen)}`,
			);
		}
		fuentes.push({ ubicacion: origen, cantidad });
	}
	const base = {
		producto: producto_id,
		producto_nombre: text(product.name),
		producto_codigo: text(product.codigo),
	};
	const stock_total = round_qty(Number(product.existencia ?? existencia_previa));
	const stock_apartado = round_qty(Number(product.existenciaApartada ?? 0));
	let destino_saldo = await quant_total_for_pair(store, producto_id, String(destino._id), text(destino.codigo));
	for (const fuente of fuentes) {
		const desde = fuente.ubicacion;
		let origen_saldo = await quant_total_for_pair(store, producto_id, String(desde._id), text(desde.codigo));
		const portions = await apply_quant_delta(store, {
			...base,
			ubicacion: String(desde._id),
			ubicacion_codigo: text(desde.codigo),
			delta: -fuente.cantidad,
			lote,
		});
		const encabezado = entre_almacenes
			? `Traslado entre almacenes ${text(almacen_origen?.name || almacen_origen?.codigo)} → ${text(almacen_destino?.name || almacen_destino?.codigo)} (${text(desde.codigo)} → ${text(destino.codigo)})`
			: `Traslado interno ${text(desde.codigo)} → ${text(destino.codigo)}`;
		for (const portion of portions) {
			const por_ubicacion = {
				stock_ubicacion_origen_previo: origen_saldo,
				stock_ubicacion_origen_resultante: round_qty(origen_saldo - portion.cantidad),
				stock_ubicacion_destino_previo: destino_saldo,
				stock_ubicacion_destino_resultante: round_qty(destino_saldo + portion.cantidad),
			};
			origen_saldo = por_ubicacion.stock_ubicacion_origen_resultante;
			destino_saldo = por_ubicacion.stock_ubicacion_destino_resultante;
			const description = `${encabezado}. ${text(desde.codigo)}: ${por_ubicacion.stock_ubicacion_origen_previo} → ${por_ubicacion.stock_ubicacion_origen_resultante}; ${text(destino.codigo)}: ${por_ubicacion.stock_ubicacion_destino_previo} → ${por_ubicacion.stock_ubicacion_destino_resultante}`;
			const lote_fields = portion.lote
				? {
						lote: portion.lote,
						lote_codigo: portion.lote_codigo,
						fecha_caducidad: portion.fecha_caducidad,
					}
				: {};
			await apply_quant_delta(store, {
				...base,
				ubicacion: String(destino._id),
				ubicacion_codigo: text(destino.codigo),
				delta: portion.cantidad,
				...lote_fields,
			});
			if (!store.has('inventory-movement')) continue;
			await store.insert('inventory-movement', {
				name: `Traslado ${text(product.name)}`,
				...base,
				producto_id,
				tipo_movimiento: 'transferencia_interna',
				ubicacion_origen: String(desde._id),
				ubicacion_origen_id: String(desde._id),
				ubicacion_origen_nombre: text(desde.name),
				ubicacion_destino: String(destino._id),
				ubicacion_destino_id: String(destino._id),
				ubicacion_destino_nombre: text(destino.name),
				documento_tipo: 'traslado',
				description,
				cantidad: portion.cantidad,
				stock_total_previo: stock_total,
				stock_total_resultante: stock_total,
				stock_apartado_previo: stock_apartado,
				stock_apartado_resultante: stock_apartado,
				stock_disponible_resultante: round_qty(stock_total - stock_apartado),
				...por_ubicacion,
				fecha_movimiento: new Date().toISOString(),
				...lote_fields,
			});
		}
	}
	await recompute_product_existencia(store, producto_id);
	return cantidad;
}

/** El 400 de un traslado que tocaría lo apartado: la pantalla lo reconoce por `code`. */
function traslado_apartado_error(message: string): Error {
	return Object.assign(new Error(message), { code: 'traslado_apartado' });
}

function pedidos_que_apartan(pedidos: ApartadoDePedido[]): string {
	const lista = pedidos.map((p) => `${p.folio} (${p.cantidad})`).join(', ');
	return `${pedidos.length === 1 ? 'el pedido' : 'los pedidos'} ${lista}`;
}

/** «. Lo apartan: …» con los pedidos del almacén y los apartados POS de esas ubicaciones; vacío si nadie aparta. */
async function quienes_apartan(
	store: ImperiumStore,
	producto_id: string,
	ubicaciones: Set<string>,
	almacen: ImperiumDoc | null | undefined,
): Promise<string> {
	const pedidos = almacen
		? ((await apartados_de_pedidos_por_almacen(store, String(almacen._id))).get(producto_id) ?? [])
		: [];
	const pos = (await apartados_pos_en_ubicaciones(store, ubicaciones)).get(producto_id) ?? [];
	const todos = [...pedidos.map((p) => ({ ...p, folio: `pedido ${p.folio}` })), ...pos];
	if (!todos.length) return '';
	return `. Lo apartan: ${todos.map((p) => `${p.folio} (${p.cantidad})`).join(', ')}`;
}

/**
 * Lo que puede salir del almacén sin tocar lo apartado por sus pedidos (`libre`,
 * nunca negativo) y ese apartado; `null` si el producto no lleva existencia por
 * ubicación o no hay apartado ahí.
 */
async function libre_sin_apartado_de_pedidos(
	store: ImperiumStore,
	product: ImperiumDoc,
	almacen: ImperiumDoc,
): Promise<{ libre: number; apartado: number; pedidos: ApartadoDePedido[] } | null> {
	const producto_id = String(product._id);
	if (!(await product_has_quants(store, producto_id))) return null;
	const pedidos = (await apartados_de_pedidos_por_almacen(store, String(almacen._id))).get(producto_id) ?? [];
	const apartado = round_qty(pedidos.reduce((s, p) => s + p.cantidad, 0));
	if (!(apartado > 0)) return null;
	const scope = await warehouse_scope(store, almacen._id);
	if (!scope) return null;
	const libre = round_qty((await scope_stock(store, product, scope, { libre: true })) - apartado);
	return { libre: Math.max(libre, 0), apartado, pedidos };
}

/**
 * «Desde almacén completo» sin producto: traslada todo lo disponible de cada
 * producto del origen (y sus sububicaciones) al destino.
 */
export async function register_full_warehouse_transfer(
	store: ImperiumStore,
	params: { ubicacion_origen: string; ubicacion_destino: string; via_sincronizacion?: boolean },
): Promise<{ productos: number }> {
	const origen = await store.find_id('inventory-internal-location', params.ubicacion_origen);
	const destino = await store.find_id('inventory-internal-location', params.ubicacion_destino);
	if (!origen || !destino) throw new Error('La ubicación de origen o destino no existe');
	if (!params.via_sincronizacion) {
		if (await es_canal_externo_en_arbol(store, origen)) {
			throw new Error(
				`No se puede trasladar a mano desde ${text(origen.name || origen.codigo)}: es una ubicación de canal externo y solo se mueve por sincronización`,
			);
		}
		if (await es_canal_externo_en_arbol(store, destino)) {
			throw new Error(
				`No se puede trasladar a mano hacia ${text(destino.name || destino.codigo)}: es una ubicación de canal externo y solo se mueve por sincronización`,
			);
		}
	}
	if (String(origen._id) === String(destino._id)) {
		throw new Error('El origen y el destino no pueden ser la misma ubicación');
	}
	const scope = await warehouse_scope(store, origen._id);
	const productos = new Set<string>();
	if (scope && store.has('inventory-stock-quant')) {
		for await (const page of store.scan('inventory-stock-quant', { include_inactive: true })) {
			for (const row of page) {
				const ubicacion = text(row.ubicacion);
				if (!scope.ids.has(ubicacion) || ubicacion === String(destino._id)) continue;
				const libre =
					row.cantidad_disponible != null
						? Number(row.cantidad_disponible)
						: Number(row.cantidad ?? 0) - Number(row.cantidad_apartada ?? 0);
				const producto = text(row.producto);
				if (producto && libre > 0) productos.add(producto);
			}
		}
	}
	let movidos = 0;
	for (const producto of productos) {
		const movido = await register_internal_transfer(store, {
			producto,
			ubicacion_origen: String(origen._id),
			ubicacion_destino: String(destino._id),
			cantidad: 0,
			desde_almacen: true,
			omitir_sin_libre: true,
			via_sincronizacion: params.via_sincronizacion,
		});
		if (movido > 0) movidos += 1;
	}
	if (!movidos) {
		const donde = text(origen.name || origen.codigo);
		if (!productos.size) throw new Error(`No hay existencia disponible en ${donde}`);
		const almacen = await owning_warehouse(store, origen._id);
		const detalle: string[] = [];
		const detalle_pos: string[] = [];
		for (const producto of productos) {
			const product = await store.find_id('products', producto);
			const disponible = product && almacen
				? await libre_sin_apartado_de_pedidos(store, product, almacen)
				: null;
			if (product && disponible) {
				detalle.push(
					`${text(product.name)}: ${disponible.libre} libre y ${disponible.apartado} apartado por ${pedidos_que_apartan(disponible.pedidos)}`,
				);
			} else if (product) {
				const quienes = await quienes_apartan(store, producto, scope?.ids ?? new Set([String(origen._id)]), null);
				if (quienes) detalle_pos.push(`${text(product.name)}${quienes}`);
			}
		}
		const por = detalle.length || !detalle_pos.length ? ' por pedidos' : '';
		const todo = [...detalle, ...detalle_pos];
		throw traslado_apartado_error(
			`Lo disponible en ${donde} está apartado${por}${todo.length ? `. ${todo.join('; ')}` : ''}`,
		);
	}
	return { productos: movidos };
}

export async function acomodar_reception(
	store: ImperiumStore,
	reception_id: string,
	body: ImperiumDoc,
): Promise<ImperiumDoc> {
	const id = text(reception_id);
	const producto_id = text(body.producto);
	let codigo = text(body.ubicacion_destino_codigo).toUpperCase();
	const cantidad = round_qty(Number(body.cantidad ?? 0));
	if (!producto_id || !is_record_id(producto_id)) {
		throw new Error('Se necesita un producto válido');
	}
	if (!(cantidad > 0)) throw new Error('La cantidad a acomodar debe ser mayor que cero');
	if (!codigo) {
		const product = await store.find_id('products', producto_id);
		codigo = text(product?.ubicacion_preferida_codigo).toUpperCase();
	}
	if (!codigo) {
		throw new Error(
			'Escanea o captura el código de la ubicación destino (o define ubicación preferida en el producto)',
		);
	}
	const record = await store.find_id('inventory-reception', id);
	if (!record || record.is_active === false) throw new Error('No se encontró la recepción indicada');
	const articulos = as_array(record.articulos).map(as_object);
	const item = articulos.find((line) => ref_id(line.producto) === producto_id);
	if (!item) throw new Error('El producto no pertenece a esta recepción');
	const por_acomodar = round_qty(
		Number(item.cantidad_recibida ?? 0) - Number(item.cantidad_acomodada ?? 0),
	);
	if (cantidad > por_acomodar) {
		throw new Error(`Solo hay ${por_acomodar} por acomodar de ${item.producto_nombre}`);
	}
	const origen = await resolve_reception_location(store);
	if (!origen) throw new Error('No hay ubicación de recepciones configurada como origen');
	const destino = await location_by_codigo(store, codigo);
	if (!destino) throw new Error(`No existe una ubicación con el código ${codigo}`);
	await register_internal_transfer(store, {
		producto: producto_id,
		ubicacion_origen: origen.id,
		ubicacion_destino: String(destino._id),
		cantidad,
	});
	item.cantidad_acomodada = round_qty(Number(item.cantidad_acomodada ?? 0) + cantidad);
	const updated = await store.update('inventory-reception', id, { articulos });
	if (!updated) throw new Error('No se encontró la recepción indicada');
	return updated;
}

export async function reservar_reception(
	store: ImperiumStore,
	reception_id: string,
	body: ImperiumDoc,
): Promise<ImperiumDoc> {
	const id = text(reception_id);
	const producto_id = text(body.producto);
	const cantidad = round_qty(Number(body.cantidad ?? 0));
	const documento_tipo = text(body.documento_tipo);
	const documento_id = text(body.documento_id);
	const documento_nombre = text(body.documento_nombre);
	if (!producto_id || !is_record_id(producto_id)) {
		throw new Error('Se necesita un producto válido');
	}
	if (!(cantidad > 0)) throw new Error('La cantidad a reservar debe ser mayor que cero');
	if (!documento_tipo || !documento_id) {
		throw new Error('Se necesita el documento que reserva la mercancía');
	}
	const record = await store.find_id('inventory-reception', id);
	if (!record || record.is_active === false) throw new Error('No se encontró la recepción indicada');
	const articulos = as_array(record.articulos).map(as_object);
	const item = articulos.find((line) => ref_id(line.producto) === producto_id);
	if (!item) throw new Error('El producto no pertenece a esta recepción');
	const disponible = round_qty(pending_of(item) - reserved_of(item));
	if (cantidad > disponible) {
		throw new Error(`Solo hay ${disponible} en camino disponible de ${item.producto_nombre}`);
	}
	item.reservas = [
		...as_array(item.reservas),
		{ documento_tipo, documento_id, documento_nombre, cantidad },
	];
	const updated = await store.update('inventory-reception', id, { articulos });
	if (!updated) throw new Error('No se encontró la recepción indicada');
	return updated;
}

export async function in_transit_for_product(
	store: ImperiumStore,
	producto_id: string,
): Promise<ImperiumDoc> {
	const id = text(producto_id);
	if (!id || !is_record_id(id)) throw new Error('Se necesita el id del producto');
	let en_camino = 0;
	let recepciones = 0;
	for await (const page of store.scan('inventory-reception', {
		where: { estado: { in: ['pendiente', 'parcial'] } },
		include_inactive: false,
	})) {
		for (const record of page) {
			if (record.is_active === false) continue;
			if (!['pendiente', 'parcial'].includes(text(record.estado))) continue;
			const item = as_array(record.articulos)
				.map(as_object)
				.find((line) => ref_id(line.producto) === id);
			if (!item) continue;
			recepciones += 1;
			en_camino += Math.max(0, round_qty(pending_of(item) - reserved_of(item)));
		}
	}
	return {
		producto: id,
		en_camino: round_qty(en_camino),
		recepciones,
	};
}

export async function list_pending_for_product(
	store: ImperiumStore,
	producto_id: string,
): Promise<ImperiumDoc[]> {
	const id = text(producto_id);
	if (!id || !is_record_id(id)) throw new Error('Se necesita el id del producto');
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan('inventory-reception', {
		where: { estado: { in: ['pendiente', 'parcial'] } },
		include_inactive: false,
	})) {
		for (const record of page) {
			if (record.is_active === false) continue;
			if (!['pendiente', 'parcial'].includes(text(record.estado))) continue;
			const item = as_array(record.articulos)
				.map(as_object)
				.find((line) => ref_id(line.producto) === id);
			if (!item) continue;
			const disponible = round_qty(pending_of(item) - reserved_of(item));
			if (!(disponible > 0)) continue;
			out.push({
				_id: record._id,
				name: record.name,
				purchase_order_nombre: record.purchase_order_nombre ?? record.orden_compra_nombre,
				disponible,
			});
		}
	}
	return out;
}

/**
 * El original proyecta `purchase_order_id` = `$toString($purchase_order)` y
 * `producto_id` = ids de `articulos.producto` para los smart buttons.
 * En SQL esos campos son columnas vacías; el id vive en `purchase_order`.
 */
export function decorate_inventory_reception_list(rows: ImperiumDoc[]): ImperiumDoc[] {
	return rows.map((row) => {
		const purchase_order_id =
			text(row.purchase_order_id) ||
			ref_id(row.purchase_order) ||
			ref_id(row.orden_compra);
		const producto_id = as_array(row.articulos)
			.map((raw) => {
				const line = as_object(raw);
				return ref_id(line.producto ?? line.producto_id);
			})
			.filter(Boolean);
		return {
			...row,
			purchase_order_id: purchase_order_id || row.purchase_order_id,
			producto_id: producto_id.length ? producto_id : row.producto_id,
		};
	});
}
