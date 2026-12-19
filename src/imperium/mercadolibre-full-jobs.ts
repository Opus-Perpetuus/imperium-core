import {
	BARRIDO_FULL_MS,
	toca_barrido,
	toca_snapshot,
	type OperacionFull,
	type SnapshotFull,
} from '@opus-perpetuus/imperium-core-kit';
import type { ImperiumDoc } from './envelope.ts';
import {
	aplicar_operaciones_full,
	asegurar_almacenes_full,
	cuadre_almacen_full,
} from './mercadolibre-full.ts';
import type { ImperiumStore } from './store.ts';

export const JOB_BARRIDO_FULL = 'full-barrido';
export const JOB_SNAPSHOT_FULL = 'full-snapshot';
export const EVERY_SNAPSHOT_FULL_MS = 60 * 60_000;
export const REF_BARRIDO_FULL = 'mercadolibre.full_barrido_ms';
export const REF_SNAPSHOT_FULL = 'mercadolibre.full_snapshot_en';

export const JOBS_FULL = [
	{ id: JOB_BARRIDO_FULL, every_ms: BARRIDO_FULL_MS },
	{ id: JOB_SNAPSHOT_FULL, every_ms: EVERY_SNAPSHOT_FULL_MS },
] as const;

const CONFIG = 'configuration';
const CUENTA = 'cuenta-canal';
const PUBLICACION = 'publicacion';
const BITACORA = 'bitacora-api';

export type PuenteFull = {
	barrer(cuenta_id: string): Promise<OperacionFull[]>;
	snapshot(cuenta_id: string, inventory_id: string): Promise<SnapshotFull>;
};

export type ConectorFull = {
	sincronizar_full?(cuenta_id: string): Promise<OperacionFull[]>;
	leer_stock_full?(cuenta_id: string, inventory_id: string): Promise<SnapshotFull>;
};

export function puente_full(conector: ConectorFull | null | undefined): PuenteFull | null {
	if (!conector?.sincronizar_full || !conector.leer_stock_full) return null;
	return {
		barrer: (cuenta_id) => conector.sincronizar_full!(cuenta_id),
		snapshot: (cuenta_id, inventory_id) => conector.leer_stock_full!(cuenta_id, inventory_id),
	};
}

export function jobs_full_del_catalogo(catalog: {
	subjects?: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
}): Array<{ id: string; every_ms: number }> {
	const sujeto = catalog.subjects?.find((item) => item.slug === 'canales');
	const ids = new Set<string>(JOBS_FULL.map((job) => job.id));
	return (sujeto?.jobs ?? [])
		.map((job) => ({ id: String(job.id ?? ''), every_ms: Number(job.every_ms) }))
		.filter((job) => ids.has(job.id) && Number.isFinite(job.every_ms) && job.every_ms > 0);
}

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

async function filas(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const { rows } = await store.find_many(resource, { take: 5000, include_inactive: true });
	return rows;
}

async function valor_config(store: ImperiumStore, ref: string): Promise<string> {
	const row = (await filas(store, CONFIG)).find((item) => text(item._ref) === ref);
	return text(row?.value);
}

async function guardar_config(store: ImperiumStore, ref: string, value: string): Promise<void> {
	if (!store.has(CONFIG)) return;
	const previa = (await filas(store, CONFIG)).find((item) => text(item._ref) === ref);
	if (previa) await store.update(CONFIG, text(previa._id), { value });
	else await store.insert(CONFIG, { _ref: ref, value, is_active: true });
}

function logistica_full(value: unknown): boolean {
	const logistica = text(value);
	return logistica === 'full' || logistica === 'full+flex';
}

type CuentaFull = { id: string; alias: string; origen_id: string };

async function cuentas_full(store: ImperiumStore): Promise<CuentaFull[]> {
	const publicaciones = await filas(store, PUBLICACION);
	const salida: CuentaFull[] = [];
	for (const cuenta of await filas(store, CUENTA)) {
		if (text(cuenta.canal) !== 'mercadolibre') continue;
		if (cuenta.full_activo === false) continue;
		const id = text(cuenta._id);
		const tiene_publicacion = publicaciones.some(
			(row) => text(row.cuenta_id) === id && logistica_full(row.logistica),
		);
		if (cuenta.full_activo !== true && !tiene_publicacion) continue;
		const origen = cuenta.almacenes_origen;
		const origen_id = Array.isArray(origen) ? text(origen[0]) : text(origen);
		salida.push({ id, alias: text(cuenta.alias) || id, origen_id });
	}
	return salida;
}

async function mapa_inventario(store: ImperiumStore, cuenta_id: string): Promise<Record<string, string>> {
	const mapa: Record<string, string> = {};
	for (const row of await filas(store, PUBLICACION)) {
		if (text(row.cuenta_id) !== cuenta_id) continue;
		const inventory_id = text(row.inventory_id);
		const producto_id = text(row.producto_id);
		if (inventory_id && producto_id) mapa[inventory_id] = producto_id;
	}
	return mapa;
}

export async function correr_barrido_full(
	store: ImperiumStore,
	puente: PuenteFull | null,
	ahora: Date = new Date(),
): Promise<{ cuentas: number; operaciones: number }> {
	const crudo = await valor_config(store, REF_BARRIDO_FULL);
	const ultimo = crudo ? Number(crudo) : null;
	if (!toca_barrido(Number.isFinite(ultimo) ? ultimo : null, ahora.getTime())) {
		return { cuentas: 0, operaciones: 0 };
	}
	if (!puente) return { cuentas: 0, operaciones: 0 };
	const cuentas = await cuentas_full(store);
	let operaciones = 0;
	for (const cuenta of cuentas) {
		const lugares = await asegurar_almacenes_full(store, {
			cuenta_id: cuenta.id,
			alias: cuenta.alias,
			almacen_origen_id: cuenta.origen_id || undefined,
		});
		const ops = await puente.barrer(cuenta.id);
		const aplicadas = await aplicar_operaciones_full(store, ops, {
			...lugares,
			cuenta_id: cuenta.id,
			producto_por_inventory: await mapa_inventario(store, cuenta.id),
		});
		operaciones += aplicadas.filter((item) => !item.omitida && !item.repetida).length;
	}
	await guardar_config(store, REF_BARRIDO_FULL, String(ahora.getTime()));
	return { cuentas: cuentas.length, operaciones };
}

export async function correr_snapshot_full(
	store: ImperiumStore,
	puente: PuenteFull | null,
	ahora: Date = new Date(),
): Promise<{ inventarios: number; descuadres: number }> {
	const ultimo = (await valor_config(store, REF_SNAPSHOT_FULL)) || null;
	if (!toca_snapshot(ultimo, ahora)) return { inventarios: 0, descuadres: 0 };
	if (!puente) return { inventarios: 0, descuadres: 0 };
	let inventarios = 0;
	let descuadres = 0;
	for (const cuenta of await cuentas_full(store)) {
		const lugares = await asegurar_almacenes_full(store, {
			cuenta_id: cuenta.id,
			alias: cuenta.alias,
			almacen_origen_id: cuenta.origen_id || undefined,
		});
		const mapa = await mapa_inventario(store, cuenta.id);
		for (const [inventory_id, producto_id] of Object.entries(mapa)) {
			const snapshot = await puente.snapshot(cuenta.id, inventory_id);
			const cuadre = await cuadre_almacen_full(store, producto_id, lugares, snapshot);
			inventarios += 1;
			if (cuadre.cuadra) continue;
			descuadres += 1;
			if (!store.has(BITACORA)) continue;
			await store.insert(BITACORA, {
				cuenta_id: cuenta.id,
				endpoint: `full-snapshot:${inventory_id}`,
				status: 'alerta',
				ms: 0,
				ts: ahora.toISOString(),
				is_active: true,
			});
		}
	}
	await guardar_config(store, REF_SNAPSHOT_FULL, ahora.toISOString());
	return { inventarios, descuadres };
}
