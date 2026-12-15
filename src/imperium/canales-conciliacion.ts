/**
 * Conciliación horaria (§3.4-8): si lo publicado o lo que reporta el canal
 * no es el publicable, encola la corrección y deja una alerta en la bitácora.
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { encolar_trabajo, PRIORIDAD_NORMAL } from './canales-outbox.ts';
import {
	cantidad_publicable,
	disponible_de_cuenta,
	elegir_regla,
	exclusivo_ajeno,
	type ReglaReparto,
	type ModoReparto,
} from './canales-stock.ts';

export const BITACORA_RESOURCE = 'bitacora-api';
export const RETENCION_BITACORA_DIAS = 30;

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function numero(value: unknown, fallback = 0): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

async function filas(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const { rows } = await store.find_many(resource, { take: 5000, include_inactive: true });
	return rows;
}

function reglas_de(rows: ImperiumDoc[]): ReglaReparto[] {
	return rows.map((row) => ({
		cuenta_id: text(row.cuenta_id),
		producto_id: text(row.producto_id) || undefined,
		familia: text(row.familia) || undefined,
		modo: (text(row.modo) || 'compartido') as ModoReparto,
		valor: row.valor == null ? undefined : numero(row.valor),
		colchon: row.colchon == null ? undefined : numero(row.colchon),
		minimo_para_publicar: row.minimo_para_publicar == null ? undefined : numero(row.minimo_para_publicar),
		tope: row.tope == null || row.tope === '' ? null : numero(row.tope),
	}));
}

function almacenes_de(cuenta: ImperiumDoc | undefined): string[] {
	const raw = cuenta?.almacenes_origen;
	if (!Array.isArray(raw)) return [];
	return raw.map((item) => text(item)).filter(Boolean);
}

export type ReporteCanal = {
	publicacion_id: string;
	stock_canal: number;
};

export type ConciliacionResultado = {
	corregidas: number;
	alertas: number;
	publicable: Record<string, number>;
};

export async function conciliar_publicaciones(
	store: ImperiumStore,
	reportes: readonly ReporteCanal[],
	ahora: Date = new Date(),
): Promise<ConciliacionResultado> {
	const publicaciones = await filas(store, 'publicacion');
	const cuentas = new Map((await filas(store, 'cuenta-canal')).map((row) => [String(row._id), row]));
	const reglas = reglas_de(await filas(store, 'regla-reparto'));
	const por_reporte = new Map(reportes.map((reporte) => [reporte.publicacion_id, reporte.stock_canal]));
	const publicable: Record<string, number> = {};
	let corregidas = 0;
	let alertas = 0;
	const cuentas_por_producto = new Map<string, string[]>();
	for (const publicacion of publicaciones) {
		const producto = text(publicacion.producto_id);
		const lista = cuentas_por_producto.get(producto) ?? [];
		const cuenta_id = text(publicacion.cuenta_id);
		if (cuenta_id && !lista.includes(cuenta_id)) lista.push(cuenta_id);
		cuentas_por_producto.set(producto, lista);
	}
	for (const publicacion of publicaciones) {
		const id = String(publicacion._id);
		const cuenta_id = text(publicacion.cuenta_id);
		const producto = text(publicacion.producto_id);
		const familia = text(publicacion.familia);
		const disponible = await disponible_de_cuenta(
			store,
			producto,
			almacenes_de(cuentas.get(cuenta_id)),
			ahora,
		);
		const regla = elegir_regla(reglas, cuenta_id, producto, familia);
		const cantidad = cantidad_publicable(
			disponible,
			regla,
			exclusivo_ajeno(reglas, cuenta_id, producto, familia, cuentas_por_producto.get(producto) ?? [cuenta_id]),
		);
		publicable[id] = cantidad;
		const publicado = numero(publicacion.stock_publicado, cantidad);
		const canal = por_reporte.has(id) ? numero(por_reporte.get(id)) : publicado;
		if (publicado === cantidad && canal === cantidad) continue;
		await encolar_trabajo(
			store,
			{
				tipo: 'push_stock',
				cuenta_id,
				recurso: producto,
				coalesce_key: `stock:${cuenta_id}:${producto}`,
				prioridad: PRIORIDAD_NORMAL,
				payload: {
					cuenta: cuenta_id,
					items: [{ publicacion: id, cantidad, version: text(publicacion.stock_version) }],
				},
			},
			() => ahora,
		);
		if (store.has(BITACORA_RESOURCE)) {
			await store.insert(BITACORA_RESOURCE, {
				cuenta_id,
				endpoint: `conciliacion:${id}`,
				status: 'alerta',
				ms: 0,
				ts: ahora.toISOString(),
				is_active: true,
			});
			alertas += 1;
		}
		corregidas += 1;
	}
	return { corregidas, alertas, publicable };
}

/** La bitácora se conserva 30 días. */
export function purgar_bitacora(rows: readonly ImperiumDoc[], ahora: Date, dias = RETENCION_BITACORA_DIAS): string[] {
	const corte = ahora.getTime() - dias * 86_400_000;
	return rows
		.filter((row) => {
			const ts = Date.parse(text(row.ts));
			return Number.isFinite(ts) && ts < corte;
		})
		.map((row) => String(row._id));
}
