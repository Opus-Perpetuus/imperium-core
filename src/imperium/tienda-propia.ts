/**
 * Tienda propia: publica inventario, aparta el checkout 30 min y
 * confirma el pedido de Ventas sin reservar otra vez.
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { liberar, reservar } from './inventory-reservation.ts';
import {
	ingerir_pedido_externo,
	type PedidoExternoEntrada,
	type PedidoIngerido,
} from './canales-pedidos.ts';
import { PRIORIDAD_ALTA } from './canales-outbox.ts';
import {
	cantidad_publicable,
	disponible_de_cuenta,
	elegir_regla,
	encolar_stock_producto,
	exclusivo_ajeno,
	precio_de_canal,
	type ReglaReparto,
} from './canales-stock.ts';
import { encrypt_token, mask_secret_value, type TokenKeyring } from '@opus-perpetuus/imperium-core-kit';

export const TTL_CHECKOUT_MS = 30 * 60 * 1000;
export const RETENCION_DIRECCION_MS = 90 * 24 * 60 * 60 * 1000;
export const RFC_PUBLICO_EN_GENERAL = 'XAXX010101000';

export const RECURSO_CHECKOUT = 'reserva-checkout';
export const RECURSO_RESERVA = 'reserva-canal';
export const RECURSO_ENTREGA = 'entrega-tienda';
export const RECURSO_PEDIDO_TIENDA = 'pedido-tienda';
export const RECURSO_PUBLICACION_TIENDA = 'publicacion-tienda';

export type LlamadaTienda = (route: string, body?: unknown) => Promise<unknown>;

export type SeleccionPublicar = {
	cuenta_id: string;
	producto_id: string;
	sku: string;
	titulo: string;
	precio_lista: number;
	porcentaje: number;
	familia?: string;
	atributos?: Record<string, string>;
	destacado?: boolean;
	almacenes?: string[];
};

export type PublicacionHecha = {
	external_id: string;
	source: 'inventario';
	stock: number;
	precio: number;
	base_price_cents: number;
};

export type LineaCheckout = {
	linea_id: string;
	producto_id: string;
	cantidad: number;
	precio?: number;
	almacen_id?: string;
};

export type CheckoutEntrada = {
	cuenta_id: string;
	carrito_id: string;
	lineas: LineaCheckout[];
};

export function dedupe_checkout(cuenta_id: string, carrito_id: string, linea_id: string): string {
	return `tienda_propia:${text(cuenta_id)}:${text(carrito_id)}:${text(linea_id)}`;
}

export function modo_facturacion(pedido: { pide_factura?: boolean; rfc?: string }): {
	modo: 'individual' | 'global_publico_general';
	rfc: string;
} {
	const rfc = text(pedido.rfc).toUpperCase();
	if (pedido.pide_factura && rfc && rfc !== RFC_PUBLICO_EN_GENERAL) {
		return { modo: 'individual', rfc };
	}
	return { modo: 'global_publico_general', rfc: RFC_PUBLICO_EN_GENERAL };
}

export function validar_entrega(input: {
	modo: string;
	sucursal_id?: string;
	sucursales: readonly string[];
	envio_local: boolean;
}): { ok: true } | { ok: false; error: string } {
	if (input.modo === 'recoger_sucursal') {
		const sucursal = text(input.sucursal_id);
		if (!sucursal || !input.sucursales.map((item) => text(item)).includes(sucursal)) {
			return { ok: false, error: 'La sucursal no está en la cuenta.' };
		}
		return { ok: true };
	}
	if (input.modo === 'envio_local') {
		if (!input.envio_local) return { ok: false, error: 'El envío local no está habilitado.' };
		return { ok: true };
	}
	return { ok: false, error: 'Modo de entrega no reconocido.' };
}

export function direccion_visible(row: { direccion_enc?: unknown } | null): { direccion: 'configurado' | null } {
	return { direccion: mask_secret_value(row?.direccion_enc) };
}

export function vencio_retencion(cerrado_en: unknown, ahora: Date): boolean {
	const marca = Date.parse(text(cerrado_en));
	if (!Number.isFinite(marca)) return false;
	return ahora.getTime() >= marca + RETENCION_DIRECCION_MS;
}

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

async function filas(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const { rows } = await store.find_many(resource, { take: 5000, include_inactive: true });
	return rows;
}

async function reglas_de(store: ImperiumStore): Promise<ReglaReparto[]> {
	return (await filas(store, 'regla-reparto')).map(
		(row) =>
			({
				cuenta_id: text(row.cuenta_id),
				producto_id: text(row.producto_id) || undefined,
				familia: text(row.familia) || undefined,
				modo: (text(row.modo) || 'compartido') as ReglaReparto['modo'],
				valor: row.valor == null ? undefined : Number(row.valor),
				colchon: row.colchon == null ? undefined : Number(row.colchon),
				minimo_para_publicar: row.minimo_para_publicar == null ? undefined : Number(row.minimo_para_publicar),
				tope: row.tope == null || row.tope === '' ? null : Number(row.tope),
			}) satisfies ReglaReparto,
	);
}

async function almacenes_de(store: ImperiumStore, cuenta_id: string, propios?: string[]): Promise<string[]> {
	if (propios?.length) return propios.map((item) => text(item)).filter(Boolean);
	if (!store.has('cuenta-canal')) return [];
	const cuenta = await store.find_id('cuenta-canal', cuenta_id);
	const raw = cuenta?.almacenes_origen;
	return Array.isArray(raw) ? raw.map((item) => text(item)).filter(Boolean) : [];
}

export async function publicar_seleccion(
	store: ImperiumStore,
	item: SeleccionPublicar,
	enviar: LlamadaTienda,
	ahora: Date = new Date(),
): Promise<PublicacionHecha> {
	const reglas = await reglas_de(store);
	const familia = text(item.familia);
	const regla = elegir_regla(reglas, item.cuenta_id, item.producto_id, familia);
	const almacenes = await almacenes_de(store, item.cuenta_id, item.almacenes);
	const disponible = await disponible_de_cuenta(store, item.producto_id, almacenes, ahora);
	const cuentas = [...new Set(reglas.map((regla_cuenta) => regla_cuenta.cuenta_id).concat(item.cuenta_id))];
	const stock = cantidad_publicable(
		disponible,
		regla,
		exclusivo_ajeno(reglas, item.cuenta_id, item.producto_id, familia, cuentas),
	);
	const precio = precio_de_canal(item.precio_lista, item.porcentaje);
	const base_price_cents = precio * 100;
	const cuerpo = {
		source: 'inventario' as const,
		sku: item.sku,
		title: item.titulo,
		base_price_cents,
		stock,
		producto_id: item.producto_id,
		familia,
		atributos: item.atributos ?? {},
		is_published: true,
		destacado: Boolean(item.destacado),
	};
	const raw = (await enviar('POST /catalog/inventario', cuerpo)) as { id?: string; external_id?: string } | null;
	const external_id = text(raw?.external_id ?? raw?.id) || `tp-${item.sku}`;
	await store.insert(RECURSO_PUBLICACION_TIENDA, {
		cuenta_id: item.cuenta_id,
		producto_id: item.producto_id,
		external_id,
		sku: item.sku,
		stock,
		precio,
		source: 'inventario',
		destacado: Boolean(item.destacado),
		is_active: true,
	});
	await encolar_stock_producto(store, item.producto_id, { prioridad: PRIORIDAD_ALTA, ahora, familia });
	return { external_id, source: 'inventario', stock, precio, base_price_cents };
}

async function holds_de(store: ImperiumStore, cuenta_id: string, carrito_id: string): Promise<ImperiumDoc[]> {
	return (await filas(store, RECURSO_CHECKOUT)).filter(
		(row) => text(row.cuenta_id) === cuenta_id && text(row.carrito_id) === carrito_id,
	);
}

export async function apartar_checkout(
	store: ImperiumStore,
	entrada: CheckoutEntrada,
	ahora: Date = new Date(),
): Promise<{ dedupe_keys: string[]; expira_en: string }> {
	const cuenta_id = text(entrada.cuenta_id);
	const carrito_id = text(entrada.carrito_id);
	const expira_en = new Date(ahora.getTime() + TTL_CHECKOUT_MS).toISOString();
	const dedupe_keys: string[] = [];
	const almacenes = await almacenes_de(store, cuenta_id);
	for (const linea of entrada.lineas) {
		const dedupe_key = dedupe_checkout(cuenta_id, carrito_id, linea.linea_id);
		const reserva = await reservar(store, {
			dedupe_key,
			producto_id: linea.producto_id,
			cantidad: linea.cantidad,
			almacen_id: text(linea.almacen_id) || almacenes[0] || undefined,
			documento_tipo: 'checkout-tienda',
			documento_id: carrito_id,
			documento_modelo: RECURSO_CHECKOUT,
			descripcion: `Checkout ${carrito_id}`,
		});
		const previa = (await holds_de(store, cuenta_id, carrito_id)).find((row) => text(row.dedupe_key) === dedupe_key);
		if (!previa) {
			await store.insert(RECURSO_CHECKOUT, {
				cuenta_id,
				carrito_id,
				linea_id: linea.linea_id,
				producto_id: linea.producto_id,
				cantidad: reserva.cantidad,
				dedupe_key,
				estado: 'apartada',
				expira_en,
				is_active: true,
			});
			if (store.has(RECURSO_RESERVA)) {
				await store.insert(RECURSO_RESERVA, {
					linea_id: linea.linea_id,
					ubicacion_id: reserva.porciones[0]?.ubicacion_id ?? almacenes[0] ?? '',
					lote: reserva.porciones[0]?.lote ?? '',
					cantidad: reserva.cantidad,
					estado: 'apartada',
					dedupe_key,
					expira_en,
					is_active: true,
				});
			}
		}
		dedupe_keys.push(dedupe_key);
		await encolar_stock_producto(store, linea.producto_id, { prioridad: PRIORIDAD_ALTA, ahora });
	}
	return { dedupe_keys, expira_en };
}

async function soltar(store: ImperiumStore, row: ImperiumDoc, documento_id: string): Promise<void> {
	const dedupe_key = text(row.dedupe_key);
	await liberar(store, dedupe_key, {
		producto_id: text(row.producto_id),
		documento_tipo: 'checkout-tienda',
		documento_id,
	});
	await store.update(RECURSO_CHECKOUT, String(row._id), { estado: 'liberada', expira_en: null });
	if (store.has(RECURSO_RESERVA)) {
		const marca = (await filas(store, RECURSO_RESERVA)).find((item) => text(item.dedupe_key) === dedupe_key);
		if (marca) await store.update(RECURSO_RESERVA, String(marca._id), { estado: 'liberada', expira_en: null });
	}
	await encolar_stock_producto(store, text(row.producto_id), { prioridad: PRIORIDAD_ALTA });
}

export async function liberar_checkout(store: ImperiumStore, cuenta_id: string, carrito_id: string): Promise<string[]> {
	const activas = (await holds_de(store, text(cuenta_id), text(carrito_id))).filter((row) => text(row.estado) === 'apartada');
	const llaves: string[] = [];
	for (const row of activas) {
		await soltar(store, row, text(carrito_id));
		llaves.push(text(row.dedupe_key));
	}
	return llaves;
}

export async function vencer_reservas(store: ImperiumStore, ahora: Date = new Date()): Promise<string[]> {
	const vencidas = (await filas(store, RECURSO_CHECKOUT)).filter((row) => {
		if (text(row.estado) !== 'apartada') return false;
		const expira = Date.parse(text(row.expira_en));
		return Number.isFinite(expira) && expira <= ahora.getTime();
	});
	const llaves: string[] = [];
	for (const row of vencidas) {
		await soltar(store, row, text(row.carrito_id));
		llaves.push(text(row.dedupe_key));
	}
	return llaves;
}

async function marcar_confirmadas(store: ImperiumStore, holds: ImperiumDoc[]): Promise<void> {
	for (const row of holds) {
		if (text(row.estado) !== 'apartada') continue;
		await store.update(RECURSO_CHECKOUT, String(row._id), { estado: 'confirmada', expira_en: null });
		if (store.has(RECURSO_RESERVA)) {
			const marca = (await filas(store, RECURSO_RESERVA)).find((item) => text(item.dedupe_key) === text(row.dedupe_key));
			if (marca) await store.update(RECURSO_RESERVA, String(marca._id), { estado: 'confirmada', expira_en: null });
		}
	}
}

export async function confirmar_checkout(
	store: ImperiumStore,
	entrada: PedidoExternoEntrada & { carrito_id?: string; pide_factura?: boolean; rfc?: string; direccion_enc?: string },
	ahora: Date = new Date(),
): Promise<PedidoIngerido & { via: 'checkout' | 'ingesta' }> {
	const cuenta_id = text(entrada.cuenta_id);
	const carrito_id = text(entrada.carrito_id);
	const holds = carrito_id
		? (await holds_de(store, cuenta_id, carrito_id)).filter((row) => text(row.estado) === 'apartada')
		: [];
	if (!holds.length) {
		const ingerido = await ingerir_pedido_externo(store, entrada, () => ahora);
		await guardar_pedido_tienda(store, entrada, ahora);
		return { ...ingerido, via: 'ingesta' };
	}
	const previo = (await filas(store, 'pedido-externo')).find(
		(row) => text(row.cuenta_id) === cuenta_id && text(row.external_order_id) === text(entrada.external_order_id),
	);
	if (previo) {
		return {
			via: 'checkout',
			creado: false,
			pedido_id: String(previo._id),
			pedido_imperium_id: text(previo.pedido_imperium_id),
			reservas: holds.map((row) => text(row.dedupe_key)),
			liberado: false,
		};
	}
	await marcar_confirmadas(store, holds);
	const at = ahora.toISOString();
	const almacenes = await almacenes_de(store, cuenta_id);
	const almacen_id = text(entrada.almacen_id) || almacenes[0] || '';
	const pedido = await store.insert('pedido-externo', {
		cuenta_id,
		external_order_id: text(entrada.external_order_id),
		estado: text(entrada.estado) || 'pagado',
		estado_canal: text(entrada.estado_canal),
		comprador_min: entrada.comprador_min ?? null,
		direccion_enc: text(entrada.direccion_enc) || null,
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
		const hold = holds.find((row) => text(row.linea_id) === linea.external_line_id);
		const dedupe_key = hold
			? text(hold.dedupe_key)
			: dedupe_checkout(cuenta_id, carrito_id, linea.external_line_id);
		if (!hold) {
			await reservar(store, {
				dedupe_key,
				producto_id: linea.producto_id,
				cantidad: linea.cantidad,
				almacen_id: almacen_id || undefined,
				documento_tipo: 'checkout-tienda',
				documento_id: carrito_id,
				documento_modelo: RECURSO_CHECKOUT,
			});
		}
		await store.insert('pedido-externo-linea', {
			pedido_id,
			external_line_id: linea.external_line_id,
			publicacion_id: text(linea.publicacion_id),
			producto_id: linea.producto_id,
			cantidad: linea.cantidad,
			precio: linea.precio,
			dedupe_key,
			is_active: true,
		});
		reservas.push(dedupe_key);
		lineas_venta.push({ producto: linea.producto_id, cantidad: linea.cantidad, precio: linea.precio });
	}
	let pedido_imperium_id = '';
	if (store.has('pedidos')) {
		const ventas = await store.insert('pedidos', {
			origen: 'canal',
			cuenta_canal: cuenta_id,
			external_order_id: text(entrada.external_order_id),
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
		await store.update('pedido-externo', pedido_id, { pedido_imperium_id });
	}
	await guardar_pedido_tienda(store, entrada, ahora);
	return { via: 'checkout', creado: true, pedido_id, pedido_imperium_id, reservas, liberado: false };
}

async function guardar_pedido_tienda(
	store: ImperiumStore,
	entrada: { cuenta_id: string; external_order_id: string; pide_factura?: boolean; rfc?: string; direccion_enc?: string },
	ahora: Date,
): Promise<void> {
	const fiscal = modo_facturacion(entrada);
	const previa = (await filas(store, RECURSO_PEDIDO_TIENDA)).find(
		(row) => text(row.cuenta_id) === text(entrada.cuenta_id) && text(row.pedido_ext) === text(entrada.external_order_id),
	);
	const patch = {
		cuenta_id: text(entrada.cuenta_id),
		pedido_ext: text(entrada.external_order_id),
		modo_facturacion: fiscal.modo,
		rfc: fiscal.rfc,
		direccion_enc: text(entrada.direccion_enc) || null,
		is_active: true,
	};
	if (previa) await store.update(RECURSO_PEDIDO_TIENDA, String(previa._id), patch);
	else await store.insert(RECURSO_PEDIDO_TIENDA, { ...patch, cerrado_en: null, created_at: ahora.toISOString() });
}

export async function guardar_direccion(
	store: ImperiumStore,
	cuenta_id: string,
	pedido_ext: string,
	direccion: string,
	keyring: TokenKeyring,
): Promise<{ direccion: 'configurado' | null }> {
	const cifrado = encrypt_token(direccion, keyring);
	const previa = (await filas(store, RECURSO_PEDIDO_TIENDA)).find(
		(row) => text(row.cuenta_id) === text(cuenta_id) && text(row.pedido_ext) === text(pedido_ext),
	);
	if (previa) await store.update(RECURSO_PEDIDO_TIENDA, String(previa._id), { direccion_enc: cifrado });
	else {
		await store.insert(RECURSO_PEDIDO_TIENDA, {
			cuenta_id: text(cuenta_id),
			pedido_ext: text(pedido_ext),
			direccion_enc: cifrado,
			is_active: true,
		});
	}
	const row = (await filas(store, RECURSO_PEDIDO_TIENDA)).find(
		(item) => text(item.cuenta_id) === text(cuenta_id) && text(item.pedido_ext) === text(pedido_ext),
	);
	return direccion_visible(row ?? null);
}

export async function cerrar_pedido_tienda(store: ImperiumStore, cuenta_id: string, pedido_ext: string, ahora: Date): Promise<void> {
	const previa = (await filas(store, RECURSO_PEDIDO_TIENDA)).find(
		(row) => text(row.cuenta_id) === text(cuenta_id) && text(row.pedido_ext) === text(pedido_ext),
	);
	if (!previa) return;
	await store.update(RECURSO_PEDIDO_TIENDA, String(previa._id), { cerrado_en: ahora.toISOString() });
}

export async function purgar_direcciones(store: ImperiumStore, ahora: Date = new Date()): Promise<string[]> {
	const purgadas: string[] = [];
	for (const row of await filas(store, RECURSO_PEDIDO_TIENDA)) {
		if (!text(row.direccion_enc) || !vencio_retencion(row.cerrado_en, ahora)) continue;
		await store.update(RECURSO_PEDIDO_TIENDA, String(row._id), { direccion_enc: null });
		purgadas.push(String(row._id));
	}
	return purgadas;
}

export async function registrar_entrega(
	store: ImperiumStore,
	input: {
		cuenta_id: string;
		pedido_id: string;
		modo: string;
		sucursal_id?: string;
		sucursales: readonly string[];
		envio_local: boolean;
		guia?: string;
	},
	enviar?: LlamadaTienda,
): Promise<{ ok: true } | { ok: false; error: string }> {
	const chequeo = validar_entrega(input);
	if (!chequeo.ok) return chequeo;
	await store.insert(RECURSO_ENTREGA, {
		cuenta_id: input.cuenta_id,
		pedido_id: input.pedido_id,
		modo: input.modo,
		sucursal_id: text(input.sucursal_id),
		guia: text(input.guia),
		is_active: true,
	});
	if (enviar) {
		await enviar(`POST /orders/${encodeURIComponent(input.pedido_id)}/fulfillment`, {
			modo: input.modo,
			sucursal_id: text(input.sucursal_id) || null,
			guia: text(input.guia) || null,
		});
	}
	return { ok: true };
}
