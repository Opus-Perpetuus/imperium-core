import {
	alerta_sobreenvio,
	clase_operacion,
	cuadra_snapshot,
	dedupe_despacho_envio,
	dedupe_operacion,
	dedupe_reserva_envio,
	nombre_almacen_full,
	nombre_transito_full,
	type ClaseFull,
	type OperacionFull,
	type SnapshotFull,
} from '@opus-perpetuus/imperium-core-kit';
import { apply_quant_delta, recompute_product_existencia } from './delivery-return-flow.ts';
import type { ImperiumDoc } from './envelope.ts';
import { consumir, liberar, reservar } from './inventory-reservation.ts';
import { es_canal_externo, prepare_location_write } from './location-flow.ts';
import { sanitize_location_segment } from './location-path.ts';
import type { ImperiumStore } from './store.ts';
import { SYSTEM_LOCATION_REFS, system_location } from './system-locations.ts';

export type AlmacenesFull = {
	full_id: string;
	transito_id: string;
	origen_id: string;
	ajuste_id: string;
};

export type ResultadoOperacionFull = {
	operation_id: string;
	dedupe_key: string;
	repetida: boolean;
	omitida: boolean;
	clase: ClaseFull | null;
};

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function round_qty(value: number): number {
	return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

async function cantidad_en(store: ImperiumStore, producto: string, ubicacion: string): Promise<number> {
	if (!store.has('inventory-stock-quant')) return 0;
	const { rows } = await store.find_many('inventory-stock-quant', {
		where: { producto, ubicacion },
		take: 100,
		include_inactive: true,
		populate: false,
	});
	return round_qty(rows.reduce((sum, row) => sum + Number(row.cantidad ?? 0), 0));
}

async function ya_aplicada(store: ImperiumStore, dedupe_key: string): Promise<boolean> {
	if (!store.has('inventory-movement')) return false;
	const { rows } = await store.find_many('inventory-movement', {
		where: { dedupe_key },
		take: 1,
		include_inactive: true,
		populate: false,
	});
	return rows.length > 0;
}

async function asegurar_ubicacion(
	store: ImperiumStore,
	cmd: { description: string; name: string; tipo: string; segmento: string },
): Promise<ImperiumDoc> {
	const previa = await store.find_where('inventory-internal-location', { description: cmd.description });
	if (previa) return previa;
	const preparado = await prepare_location_write(store, {
		name: cmd.name,
		description: cmd.description,
		tipo: cmd.tipo,
		segmento_codigo: cmd.segmento,
		permite_almacenaje: true,
	});
	const creada = await store.insert('inventory-internal-location', preparado);
	if (!creada?._id) throw new Error(`No se pudo crear ${cmd.name}.`);
	return creada;
}

export async function asegurar_almacenes_full(
	store: ImperiumStore,
	cmd: { cuenta_id: string; alias: string; almacen_origen_id?: string },
): Promise<AlmacenesFull> {
	const cuenta = text(cmd.cuenta_id);
	if (!cuenta) throw new Error('La cuenta de Full no tiene id.');
	const segmento = sanitize_location_segment(cuenta).slice(0, 16) || 'CUENTA';
	const full = await asegurar_ubicacion(store, {
		description: `full:${cuenta}`,
		name: nombre_almacen_full(cmd.alias),
		tipo: 'canal_externo',
		segmento: `MLF${segmento}`,
	});
	const transito = await asegurar_ubicacion(store, {
		description: `transito-full:${cuenta}`,
		name: nombre_transito_full(cmd.alias),
		tipo: 'transito',
		segmento: `TRF${segmento}`,
	});
	if (!es_canal_externo(full)) throw new Error('El almacén de Full no quedó como canal externo.');
	let origen_id = text(cmd.almacen_origen_id);
	if (origen_id) {
		const origen = await store.find_id('inventory-internal-location', origen_id);
		if (!origen) throw new Error('No se encontró el almacén principal.');
	} else {
		const general = await system_location(store, SYSTEM_LOCATION_REFS.warehouse);
		origen_id = text(general?._id);
	}
	const ajuste = await system_location(store, SYSTEM_LOCATION_REFS.adjustment);
	if (!origen_id || !ajuste?._id) throw new Error('Faltan el almacén principal o el de ajuste.');
	return {
		full_id: String(full._id),
		transito_id: String(transito._id),
		origen_id,
		ajuste_id: String(ajuste._id),
	};
}

type Punto = { id: string; codigo: string; nombre: string };

async function punto(store: ImperiumStore, id: string): Promise<Punto> {
	const doc = await store.find_id('inventory-internal-location', id);
	return { id, codigo: text(doc?.codigo), nombre: text(doc?.name) || text(doc?.codigo) };
}

async function mover(
	store: ImperiumStore,
	producto_id: string,
	desde: Punto | null,
	hacia: Punto | null,
	cantidad: number,
): Promise<void> {
	const product = await store.find_id('products', producto_id);
	const nombre = text(product?.name);
	const codigo = text(product?.codigo);
	const base = {
		producto: producto_id,
		producto_nombre: nombre,
		producto_codigo: codigo,
	};
	if (desde && cantidad > 0) {
		await apply_quant_delta(store, { ...base, ubicacion: desde.id, ubicacion_codigo: desde.codigo, delta: -cantidad });
	}
	if (hacia && cantidad > 0) {
		await apply_quant_delta(store, { ...base, ubicacion: hacia.id, ubicacion_codigo: hacia.codigo, delta: cantidad });
	}
	if (product) await recompute_product_existencia(store, producto_id);
}

export async function aplicar_operacion_full(
	store: ImperiumStore,
	op: OperacionFull,
	ctx: AlmacenesFull & { cuenta_id: string; producto_por_inventory: Record<string, string> },
): Promise<ResultadoOperacionFull> {
	const dedupe_key = dedupe_operacion(op.operation_id);
	const clase = clase_operacion(op.tipo);
	if (await ya_aplicada(store, dedupe_key)) {
		return { operation_id: op.operation_id, dedupe_key, repetida: true, omitida: false, clase };
	}
	const producto_id = text(ctx.producto_por_inventory[op.inventory_id]);
	if (!producto_id || !clase || !(op.cantidad > 0)) {
		return { operation_id: op.operation_id, dedupe_key, repetida: false, omitida: true, clase };
	}
	const full = await punto(store, ctx.full_id);
	const transito = await punto(store, ctx.transito_id);
	const origen = await punto(store, ctx.origen_id);
	const ajuste = await punto(store, ctx.ajuste_id);
	let desde: Punto | null = null;
	let hacia: Punto | null = null;
	if (clase === 'ingreso') {
		desde = transito;
		hacia = full;
	} else if (clase === 'venta') {
		desde = full;
	} else if (clase === 'retiro_reserva') {
		desde = full;
		hacia = transito;
	} else if (clase === 'retiro_entrega') {
		desde = transito;
		hacia = origen;
	} else if (clase === 'ajuste') {
		desde = full;
		hacia = ajuste;
	}
	if (clase !== 'traslado_interno') await mover(store, producto_id, desde, hacia, op.cantidad);
	const doc: ImperiumDoc = {
		name: `Full ${op.tipo} ${op.operation_id}`,
		description: op.tipo,
		dedupe_key,
		tipo_movimiento: clase === 'venta' ? 'salida_full' : `full_${clase}`,
		via_sincronizacion: true,
		canal: 'mercadolibre',
		cuenta_canal: ctx.cuenta_id,
		documento_tipo: 'full',
		documento_referencia: op.operation_id,
		producto: producto_id,
		producto_id,
		cantidad: op.cantidad,
		ubicacion_origen: desde?.id,
		ubicacion_origen_id: desde?.id,
		ubicacion_origen_nombre: desde?.nombre ?? '',
		ubicacion_destino: hacia?.id,
		ubicacion_destino_id: hacia?.id,
		ubicacion_destino_nombre: hacia?.nombre ?? '',
		inbound_id: op.inbound_id || undefined,
		shipment_id: op.shipment_id || undefined,
		fecha_movimiento: op.fecha || new Date().toISOString(),
	};
	if (store.has('inventory-movement')) await store.insert('inventory-movement', doc);
	return { operation_id: op.operation_id, dedupe_key, repetida: false, omitida: false, clase };
}

export async function aplicar_operaciones_full(
	store: ImperiumStore,
	ops: OperacionFull[],
	ctx: AlmacenesFull & { cuenta_id: string; producto_por_inventory: Record<string, string> },
): Promise<ResultadoOperacionFull[]> {
	const salida: ResultadoOperacionFull[] = [];
	for (const op of ops) salida.push(await aplicar_operacion_full(store, op, ctx));
	return salida;
}

export async function cuadre_almacen_full(
	store: ImperiumStore,
	producto_id: string,
	lugares: Pick<AlmacenesFull, 'full_id' | 'ajuste_id'>,
	snapshot: Pick<SnapshotFull, 'available_quantity' | 'not_available_quantity'>,
) {
	const disponible = await cantidad_en(store, producto_id, lugares.full_id);
	const no_disponible = await cantidad_en(store, producto_id, lugares.ajuste_id);
	return { disponible, no_disponible, ...cuadra_snapshot(snapshot, { disponible, no_disponible }) };
}

export async function apartar_envio_full(
	store: ImperiumStore,
	cmd: {
		envio_id: string;
		origen_id: string;
		lineas: Array<{ producto_id: string; cantidad: number }>;
	},
): Promise<void> {
	for (const linea of cmd.lineas) {
		if (!(linea.cantidad > 0)) continue;
		await reservar(store, {
			dedupe_key: dedupe_reserva_envio(cmd.envio_id, linea.producto_id),
			producto_id: linea.producto_id,
			cantidad: linea.cantidad,
			almacen_id: cmd.origen_id,
			ubicacion_id: cmd.origen_id,
			documento_tipo: 'full',
			documento_id: cmd.envio_id,
			documento_nombre: 'Envío a Full',
		});
	}
}

export async function cancelar_apartado_full(
	store: ImperiumStore,
	cmd: { envio_id: string; lineas: Array<{ producto_id: string }> },
): Promise<void> {
	for (const linea of cmd.lineas) {
		await liberar(store, dedupe_reserva_envio(cmd.envio_id, linea.producto_id), {
			producto_id: linea.producto_id,
			documento_tipo: 'full',
			documento_id: cmd.envio_id,
		});
	}
}

export async function despachar_envio_full(
	store: ImperiumStore,
	cmd: {
		envio_id: string;
		cuenta_id: string;
		origen_id: string;
		transito_id: string;
		lineas: Array<{ producto_id: string; declarado: number; enviado: number }>;
	},
): Promise<{ estado: 'en_transito' }> {
	const alerta = alerta_sobreenvio(cmd.lineas);
	if (alerta.alerta) {
		throw new Error(
			`Hay sobreenvío (${alerta.exceso}): lo surtido supera lo declarado. Mercado Libre puede bloquear los envíos nuevos.`,
		);
	}
	const transito = await punto(store, cmd.transito_id);
	for (const linea of cmd.lineas) {
		if (!(linea.enviado > 0)) continue;
		const dedupe = dedupe_despacho_envio(cmd.envio_id, linea.producto_id);
		if (await ya_aplicada(store, dedupe)) continue;
		await consumir(store, dedupe_reserva_envio(cmd.envio_id, linea.producto_id), {
			producto_id: linea.producto_id,
			documento_tipo: 'full',
			documento_id: cmd.envio_id,
			documento_nombre: 'Despacho a Full',
		});
		await mover(store, linea.producto_id, null, transito, linea.enviado);
		if (store.has('inventory-movement')) {
			await store.insert('inventory-movement', {
				name: `Despacho Full ${cmd.envio_id}`,
				dedupe_key: dedupe,
				tipo_movimiento: 'traslado_transito_full',
				via_sincronizacion: true,
				canal: 'mercadolibre',
				cuenta_canal: cmd.cuenta_id,
				documento_tipo: 'full',
				documento_id: cmd.envio_id,
				producto: linea.producto_id,
				producto_id: linea.producto_id,
				cantidad: linea.enviado,
				ubicacion_origen: cmd.origen_id,
				ubicacion_destino: cmd.transito_id,
				fecha_movimiento: new Date().toISOString(),
			});
		}
	}
	return { estado: 'en_transito' };
}
