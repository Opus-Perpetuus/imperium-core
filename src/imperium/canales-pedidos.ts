/**
 * Ingesta idempotente de pedidos externos (§3.4 y decisión de Rafa):
 * un pedido de Ventas con origen=canal y una reserva al recibirlo.
 * Cancelar libera. La `dedupe_key` es `canal:cuenta:pedido:linea`.
 */
import type { ImperiumDoc } from './envelope.ts';
import { liberar, reservar } from './inventory-reservation.ts';
import type { ImperiumStore } from './store.ts';
import { PRIORIDAD_ALTA } from './canales-outbox.ts';
import { encolar_stock_producto } from './canales-stock.ts';

export const PEDIDO_EXTERNO_RESOURCE = 'pedido-externo';
export const LINEA_RESOURCE = 'pedido-externo-linea';
export const RESERVA_RESOURCE = 'reserva-canal';
export const PEDIDOS_RESOURCE = 'pedidos';

export type LineaExterna = {
	external_line_id: string;
	producto_id: string;
	cantidad: number;
	precio: number;
	publicacion_id?: string;
};

export type PedidoExternoEntrada = {
	cuenta_id: string;
	external_order_id: string;
	estado?: string;
	estado_canal?: string;
	comprador_min?: { nombre?: string; ciudad?: string; cp?: string };
	moneda?: string;
	total?: number;
	logistica?: string;
	pack_id?: string;
	direccion_enc?: string;
	raw_enc?: string;
	lineas: LineaExterna[];
	almacen_id?: string;
};

export type PedidoIngerido = {
	creado: boolean;
	pedido_id: string;
	pedido_imperium_id: string;
	reservas: string[];
	liberado: boolean;
};

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

export function dedupe_reserva(cuenta_id: string, external_order_id: string, external_line_id: string): string {
	return `canal:${text(cuenta_id)}:${text(external_order_id)}:${text(external_line_id)}`;
}

async function filas(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const { rows } = await store.find_many(resource, { take: 5000, include_inactive: true });
	return rows;
}

async function pedido_de(
	store: ImperiumStore,
	cuenta_id: string,
	external_order_id: string,
): Promise<ImperiumDoc | null> {
	return (
		(await filas(store, PEDIDO_EXTERNO_RESOURCE)).find(
			(row) => text(row.cuenta_id) === cuenta_id && text(row.external_order_id) === external_order_id,
		) ?? null
	);
}

async function lineas_de(store: ImperiumStore, pedido_id: string): Promise<ImperiumDoc[]> {
	return (await filas(store, LINEA_RESOURCE)).filter((row) => text(row.pedido_id) === pedido_id);
}

async function almacenes_cuenta(store: ImperiumStore, cuenta_id: string): Promise<string[]> {
	if (!store.has('cuenta-canal')) return [];
	const cuenta = await store.find_id('cuenta-canal', cuenta_id);
	const raw = cuenta?.almacenes_origen;
	if (Array.isArray(raw)) return raw.map((item) => text(item)).filter(Boolean);
	return [];
}

export async function ingerir_pedido_externo(
	store: ImperiumStore,
	entrada: PedidoExternoEntrada,
	now: () => Date = () => new Date(),
): Promise<PedidoIngerido> {
	const cuenta_id = text(entrada.cuenta_id);
	const external_order_id = text(entrada.external_order_id);
	if (!cuenta_id || !external_order_id) {
		throw new Error('El pedido externo necesita cuenta y external_order_id.');
	}
	const at = now().toISOString();
	const cancelado = text(entrada.estado) === 'cancelado';
	const previo = await pedido_de(store, cuenta_id, external_order_id);
	if (previo && cancelado) {
		const reservas = await liberar_pedido(store, previo, cuenta_id, external_order_id);
		await store.update(PEDIDO_EXTERNO_RESOURCE, String(previo._id), {
			estado: 'cancelado',
			estado_canal: text(entrada.estado_canal) || text(previo.estado_canal),
			actualizado_canal_en: at,
		});
		const ventas_id = text(previo.pedido_imperium_id);
		if (ventas_id && store.has(PEDIDOS_RESOURCE)) {
			await store.update(PEDIDOS_RESOURCE, ventas_id, { estado: 'cancelado' });
		}
		return {
			creado: false,
			pedido_id: String(previo._id),
			pedido_imperium_id: ventas_id,
			reservas,
			liberado: true,
		};
	}
	if (previo) {
		const lineas = await lineas_de(store, String(previo._id));
		return {
			creado: false,
			pedido_id: String(previo._id),
			pedido_imperium_id: text(previo.pedido_imperium_id),
			reservas: lineas.map((linea) => text(linea.dedupe_key)).filter(Boolean),
			liberado: false,
		};
	}
	if (cancelado) {
		const row = await store.insert(PEDIDO_EXTERNO_RESOURCE, {
			cuenta_id,
			external_order_id,
			pack_id: text(entrada.pack_id) || null,
			estado: 'cancelado',
			estado_canal: text(entrada.estado_canal),
			comprador_min: entrada.comprador_min ?? null,
			moneda: text(entrada.moneda) || 'MXN',
			total: Number(entrada.total ?? 0),
			recibido_en: at,
			actualizado_canal_en: at,
			is_active: true,
		});
		return {
			creado: true,
			pedido_id: String(row._id),
			pedido_imperium_id: '',
			reservas: [],
			liberado: false,
		};
	}
	const almacenes = await almacenes_cuenta(store, cuenta_id);
	const almacen_id = text(entrada.almacen_id) || almacenes[0] || '';
	const pedido = await store.insert(PEDIDO_EXTERNO_RESOURCE, {
		cuenta_id,
		external_order_id,
		pack_id: text(entrada.pack_id) || null,
		estado: text(entrada.estado) || 'pagado',
		estado_canal: text(entrada.estado_canal),
		comprador_min: entrada.comprador_min ?? null,
		direccion_enc: text(entrada.direccion_enc) || null,
		raw_enc: text(entrada.raw_enc) || null,
		moneda: text(entrada.moneda) || 'MXN',
		total: Number(entrada.total ?? 0),
		logistica: text(entrada.logistica),
		recibido_en: at,
		actualizado_canal_en: at,
		is_active: true,
	});
	const pedido_id = String(pedido._id);
	const reservas: string[] = [];
	const lineas_venta: ImperiumDoc[] = [];
	for (const linea of entrada.lineas) {
		const dedupe_key = dedupe_reserva(cuenta_id, external_order_id, linea.external_line_id);
		const reserva = await reservar(store, {
			dedupe_key,
			producto_id: linea.producto_id,
			cantidad: linea.cantidad,
			almacen_id: almacen_id || undefined,
			documento_tipo: 'pedido-canal',
			documento_id: external_order_id,
			documento_modelo: 'pedido-externo',
			descripcion: `Canal ${cuenta_id}`,
		});
		const linea_row = await store.insert(LINEA_RESOURCE, {
			pedido_id,
			external_line_id: linea.external_line_id,
			publicacion_id: text(linea.publicacion_id),
			producto_id: linea.producto_id,
			cantidad: linea.cantidad,
			precio: linea.precio,
			dedupe_key,
			is_active: true,
		});
		if (store.has(RESERVA_RESOURCE)) {
			await store.insert(RESERVA_RESOURCE, {
				linea_id: String(linea_row._id),
				ubicacion_id: reserva.porciones[0]?.ubicacion_id ?? almacen_id,
				lote: reserva.porciones[0]?.lote ?? '',
				cantidad: reserva.cantidad,
				estado: 'apartada',
				dedupe_key,
				is_active: true,
			});
		}
		reservas.push(dedupe_key);
		lineas_venta.push({
			producto: linea.producto_id,
			cantidad: linea.cantidad,
			precio: linea.precio,
		});
		await encolar_stock_producto(store, linea.producto_id, { prioridad: PRIORIDAD_ALTA, ahora: now() });
	}
	let pedido_imperium_id = '';
	if (store.has(PEDIDOS_RESOURCE)) {
		const ventas = await store.insert(PEDIDOS_RESOURCE, {
			origen: 'canal',
			cuenta_canal: cuenta_id,
			external_order_id,
			almacen: almacen_id,
			estado: 'por_surtir',
			total: Number(entrada.total ?? 0),
			moneda: text(entrada.moneda) || 'MXN',
			contacto_nombre: text(entrada.comprador_min?.nombre),
			lineas: lineas_venta,
			is_active: true,
			created_at: at,
		});
		pedido_imperium_id = String(ventas._id);
		await store.update(PEDIDO_EXTERNO_RESOURCE, pedido_id, { pedido_imperium_id });
	}
	return { creado: true, pedido_id, pedido_imperium_id, reservas, liberado: false };
}

async function liberar_pedido(
	store: ImperiumStore,
	pedido: ImperiumDoc,
	cuenta_id: string,
	external_order_id: string,
): Promise<string[]> {
	const lineas = await lineas_de(store, String(pedido._id));
	const reservas: string[] = [];
	for (const linea of lineas) {
		const dedupe_key =
			text(linea.dedupe_key) ||
			dedupe_reserva(cuenta_id, external_order_id, text(linea.external_line_id));
		await liberar(store, dedupe_key, {
			producto_id: text(linea.producto_id),
			documento_tipo: 'pedido-canal',
			documento_id: external_order_id,
		});
		reservas.push(dedupe_key);
		if (store.has(RESERVA_RESOURCE)) {
			const marca = (await filas(store, RESERVA_RESOURCE)).find((row) => text(row.dedupe_key) === dedupe_key);
			if (marca) await store.update(RESERVA_RESOURCE, String(marca._id), { estado: 'liberada' });
		}
	}
	return reservas;
}
