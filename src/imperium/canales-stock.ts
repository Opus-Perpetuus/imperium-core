/**
 * Stock publicable del hub (§3.4) y el job stock-delta que lee el cursor
 * de producto tocado. El reparto por defecto es compartido al 100 % con
 * colchón de 1. El precio es la lista de la cuenta más un % redondeado a pesos.
 */
import type { ImperiumDoc } from './envelope.ts';
import { round_quantity } from './inventory-picking.ts';
import { leer_productos_tocados } from './inventory-touched.ts';
import { es_canal_externo, es_canal_externo_en_arbol, ids_en_canal_externo } from './location-flow.ts';
import type { ImperiumStore } from './store.ts';
import { scope_stock, warehouse_scope } from './warehouse-scope.ts';
import {
	PRIORIDAD_ALTA,
	PRIORIDAD_NORMAL,
	type PrioridadTrabajo,
	type TrabajoEncolado,
	encolar_trabajo,
} from './canales-outbox.ts';

export const MODOS_REPARTO = [
	'compartido',
	'porcentaje',
	'cuota_fija',
	'exclusivo',
	'no_publicar',
] as const;

export type ModoReparto = (typeof MODOS_REPARTO)[number];

export type ReglaReparto = {
	cuenta_id: string;
	producto_id?: string;
	familia?: string;
	modo: ModoReparto;
	valor?: number;
	colchon?: number;
	minimo_para_publicar?: number;
	tope?: number | null;
};

export const COLCHON_DEFAULT = 1;

const CUENTA_RESOURCE = 'cuenta-canal';
const PUBLICACION_RESOURCE = 'publicacion';
const REGLA_RESOURCE = 'regla-reparto';

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function ref_id(value: unknown): string {
	if (value == null || value === '') return '';
	if (typeof value === 'object') return String((value as { _id?: unknown })._id ?? '').trim();
	return String(value).trim();
}

function numero(value: unknown, fallback = 0): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

export function regla_por_defecto(cuenta_id: string): ReglaReparto {
	return {
		cuenta_id,
		modo: 'compartido',
		valor: 100,
		colchon: COLCHON_DEFAULT,
		minimo_para_publicar: 0,
		tope: null,
	};
}

function especificidad(regla: ReglaReparto, producto_id: string, familia: string): number {
	if (text(regla.producto_id)) return regla.producto_id === producto_id ? 3 : 0;
	if (text(regla.familia)) return regla.familia === familia ? 2 : 0;
	return 1;
}

/** La regla más específica de la cuenta gana. Sin regla: compartido, colchón 1. */
export function elegir_regla(
	reglas: readonly ReglaReparto[],
	cuenta_id: string,
	producto_id: string,
	familia = '',
): ReglaReparto {
	let mejor: ReglaReparto | null = null;
	let peso = 0;
	for (const regla of reglas) {
		if (regla.cuenta_id !== cuenta_id) continue;
		const peso_regla = especificidad(regla, producto_id, familia);
		if (peso_regla > peso) {
			mejor = regla;
			peso = peso_regla;
		}
	}
	return mejor ?? regla_por_defecto(cuenta_id);
}

/** Otra cuenta tiene exclusivo más específico (o el mismo, y su id ordena antes). */
export function exclusivo_ajeno(
	reglas: readonly ReglaReparto[],
	cuenta_id: string,
	producto_id: string,
	familia: string,
	cuentas: readonly string[],
): boolean {
	const mia = elegir_regla(reglas, cuenta_id, producto_id, familia);
	const mia_peso = mia.modo === 'exclusivo' ? especificidad(mia, producto_id, familia) : 0;
	for (const otra of cuentas) {
		if (otra === cuenta_id) continue;
		const regla = elegir_regla(reglas, otra, producto_id, familia);
		if (regla.modo !== 'exclusivo') continue;
		const peso = especificidad(regla, producto_id, familia);
		if (peso > mia_peso) return true;
		if (peso === mia_peso && peso > 0 && otra < cuenta_id) return true;
		if (mia.modo !== 'exclusivo') return true;
	}
	return false;
}

/**
 * max(0, floor(min(tope, f(regla) · (disponible − colchón)))).
 * `cuota_fija` usa el valor y no pasa del neto. Por debajo del mínimo se publica 0.
 */
export function cantidad_publicable(
	disponible: number,
	regla: ReglaReparto,
	exclusivo_de_otra: boolean,
): number {
	if (exclusivo_de_otra || regla.modo === 'no_publicar') return 0;
	const colchon = numero(regla.colchon, regla.modo === 'compartido' ? COLCHON_DEFAULT : 0);
	const neto = Math.max(0, numero(disponible) - colchon);
	let raw = 0;
	if (regla.modo === 'cuota_fija') raw = Math.min(neto, Math.max(0, numero(regla.valor)));
	else if (regla.modo === 'porcentaje') raw = neto * (numero(regla.valor, 100) / 100);
	else raw = neto;
	if (regla.tope != null && Number.isFinite(Number(regla.tope))) raw = Math.min(raw, Math.max(0, Number(regla.tope)));
	const qty = Math.max(0, Math.floor(raw + 1e-9));
	const minimo = numero(regla.minimo_para_publicar, 0);
	return qty < minimo ? 0 : qty;
}

/** Lista de la cuenta más el % del canal, redondeado a pesos. */
export function precio_de_canal(lista: number, porcentaje: number): number {
	if (!Number.isFinite(lista) || lista <= 0) return 0;
	const pct = Number.isFinite(porcentaje) ? porcentaje : 0;
	return Math.max(0, Math.round(lista * (1 + pct / 100)));
}

function dia_inicio(raw: unknown): number | null {
	const value = text(raw);
	if (!value) return null;
	const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
	if (Number.isNaN(date.getTime())) return null;
	date.setHours(0, 0, 0, 0);
	return date.getTime();
}

function libre_de(row: ImperiumDoc): number {
	if (row.cantidad_disponible != null && row.cantidad_disponible !== '') return numero(row.cantidad_disponible);
	return numero(row.cantidad) - numero(row.cantidad_apartada);
}

function almacenes_de(cuenta: ImperiumDoc): string[] {
	const raw = cuenta.almacenes_origen;
	if (Array.isArray(raw)) return raw.map((item) => ref_id(item) || text(item)).filter(Boolean);
	return text(raw)
		.split(',')
		.map((item) => item.trim())
		.filter(Boolean);
}

/**
 * Disponible de la cuenta: `scope_stock` libre de sus almacenes, sin
 * `canal_externo` y sin lotes ya caducados.
 */
export async function disponible_de_cuenta(
	store: ImperiumStore,
	producto_id: string,
	almacenes: readonly string[],
	hoy: Date = new Date(),
): Promise<number> {
	const producto = text(producto_id);
	if (!producto || !store.has('products')) return 0;
	const product = await store.find_id('products', producto);
	if (!product) return 0;
	const hoy_inicio = dia_inicio(hoy.toISOString()) ?? hoy.getTime();
	let total = 0;
	for (const almacen_id of almacenes) {
		const scope = await warehouse_scope(store, almacen_id);
		if (!scope) continue;
		if (es_canal_externo(scope.almacen) || (await es_canal_externo_en_arbol(store, scope.almacen))) continue;
		const bruto = await scope_stock(store, product, scope, { libre: true });
		let vencido = 0;
		if (store.has('inventory-stock-quant')) {
			const { rows } = await store.find_many('inventory-stock-quant', {
				where: { producto },
				take: 2000,
				include_inactive: true,
			});
			const canal = await ids_en_canal_externo(
				store,
				rows.map((row) => ref_id(row.ubicacion)),
			);
			for (const row of rows) {
				const ubicacion = ref_id(row.ubicacion);
				if (!scope.ids.has(ubicacion) || canal.has(ubicacion)) continue;
				const caduca = dia_inicio(row.fecha_caducidad);
				if (caduca == null || caduca >= hoy_inicio) continue;
				vencido += Math.max(0, libre_de(row));
			}
		}
		total += bruto - vencido;
	}
	return round_quantity(Math.max(0, total));
}

async function todas(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const { rows } = await store.find_many(resource, { take: 5000, include_inactive: true });
	return rows;
}

export async function encolar_stock_producto(
	store: ImperiumStore,
	producto_id: string,
	opts: { prioridad?: PrioridadTrabajo; ahora?: Date; familia?: string } = {},
): Promise<TrabajoEncolado[]> {
	const producto = text(producto_id);
	const prioridad = opts.prioridad === PRIORIDAD_ALTA ? PRIORIDAD_ALTA : PRIORIDAD_NORMAL;
	const publicaciones = (await todas(store, PUBLICACION_RESOURCE)).filter(
		(row) => text(row.producto_id) === producto || ref_id(row.producto) === producto,
	);
	if (!publicaciones.length) return [];
	const reglas = (await todas(store, REGLA_RESOURCE)).map(
		(row) =>
			({
				cuenta_id: text(row.cuenta_id),
				producto_id: text(row.producto_id) || undefined,
				familia: text(row.familia) || undefined,
				modo: (text(row.modo) || 'compartido') as ModoReparto,
				valor: row.valor == null ? undefined : numero(row.valor),
				colchon: row.colchon == null ? undefined : numero(row.colchon),
				minimo_para_publicar:
					row.minimo_para_publicar == null ? undefined : numero(row.minimo_para_publicar),
				tope: row.tope == null || row.tope === '' ? null : numero(row.tope),
			}) satisfies ReglaReparto,
	);
	const cuentas = await todas(store, CUENTA_RESOURCE);
	const por_id = new Map(cuentas.map((row) => [String(row._id), row]));
	const cuentas_del_producto = [
		...new Set(publicaciones.map((row) => text(row.cuenta_id)).filter(Boolean)),
	];
	const familia = text(opts.familia);
	const ahora = opts.ahora ?? new Date();
	const items_por_cuenta = new Map<string, Array<{ publicacion: string; cantidad: number; version: string }>>();
	for (const publicacion of publicaciones) {
		const cuenta_id = text(publicacion.cuenta_id);
		const cuenta = por_id.get(cuenta_id);
		const almacenes = cuenta ? almacenes_de(cuenta) : [];
		const disponible = await disponible_de_cuenta(store, producto, almacenes, ahora);
		const regla = elegir_regla(reglas, cuenta_id, producto, familia || text(publicacion.familia));
		const ajeno = exclusivo_ajeno(
			reglas,
			cuenta_id,
			producto,
			familia || text(publicacion.familia),
			cuentas_del_producto,
		);
		const cantidad = cantidad_publicable(disponible, regla, ajeno);
		const lista = items_por_cuenta.get(cuenta_id) ?? [];
		lista.push({
			publicacion: String(publicacion._id),
			cantidad,
			version: text(publicacion.stock_version),
		});
		items_por_cuenta.set(cuenta_id, lista);
	}
	const encolados: TrabajoEncolado[] = [];
	for (const [cuenta_id, items] of items_por_cuenta) {
		encolados.push(
			await encolar_trabajo(
				store,
				{
					tipo: 'push_stock',
					cuenta_id,
					recurso: producto,
					coalesce_key: `stock:${cuenta_id}:${producto}`,
					prioridad,
					payload: { cuenta: cuenta_id, items },
				},
				() => ahora,
			),
		);
	}
	return encolados;
}

/** Lee el cursor de producto tocado y encola un push por cuenta y producto. */
export async function correr_stock_delta(
	store: ImperiumStore,
	cursor = '',
	ahora: Date = new Date(),
): Promise<{ cursor: string; productos: string[]; trabajos: number }> {
	const lectura = await leer_productos_tocados(store, cursor);
	let trabajos = 0;
	for (const producto_id of lectura.productos) {
		const encolados = await encolar_stock_producto(store, producto_id, {
			prioridad: PRIORIDAD_NORMAL,
			ahora,
		});
		trabajos += encolados.length;
	}
	return { cursor: lectura.cursor, productos: lectura.productos, trabajos };
}
