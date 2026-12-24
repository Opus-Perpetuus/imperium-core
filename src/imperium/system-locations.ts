/**
 * Ubicaciones del sistema (almacén general, logística, cliente, ajuste,
 * recepciones, en camino). En v12 las sembraba `module.data` del backend; una
 * base v13 que no las trae dejaba los movimientos sin origen ni destino (#385).
 * `system_location` las busca por `_ref`, luego por código, y si no existe la
 * crea con los mismos datos del seed original.
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const RESOURCE = 'inventory-internal-location';

export const SYSTEM_LOCATION_REFS = {
	warehouse: 'inventory-internal-location-warehouse',
	logistics: 'inventory-internal-location-logistics',
	customer: 'inventory-internal-location-customer',
	adjustment: 'inventory-internal-location-adjustment',
	receptions: 'inventory-internal-location-receptions',
	in_transit_in: 'inventory-internal-location-in-transit-in',
	maquila_in_transit: 'inventory-internal-location-in-transit-maquila',
} as const;

type SystemLocationSeed = {
	name: string;
	description: string;
	codigo: string;
	tipo: string;
	permite_almacenaje: boolean;
	secuencia_surtido: number;
};

export const SYSTEM_LOCATION_SEEDS: Record<string, SystemLocationSeed> = {
	[SYSTEM_LOCATION_REFS.warehouse]: {
		name: 'Almacén general',
		description: 'Existencia física disponible en almacén',
		codigo: 'ALMACEN',
		tipo: 'almacen',
		permite_almacenaje: false,
		secuencia_surtido: 0,
	},
	[SYSTEM_LOCATION_REFS.logistics]: {
		name: 'Logística',
		description: 'Material apartado para empaque, carga y preparación de entregas',
		codigo: 'LOGISTICA',
		tipo: 'logistica',
		permite_almacenaje: false,
		secuencia_surtido: 0,
	},
	[SYSTEM_LOCATION_REFS.customer]: {
		name: 'Cliente',
		description: 'Material entregado al cliente final',
		codigo: 'CLIENTE',
		tipo: 'cliente',
		permite_almacenaje: false,
		secuencia_surtido: 0,
	},
	[SYSTEM_LOCATION_REFS.adjustment]: {
		name: 'Ajuste',
		description: 'Ubicación técnica para ajustes y correcciones de inventario',
		codigo: 'AJUSTE',
		tipo: 'ajuste',
		permite_almacenaje: false,
		secuencia_surtido: 0,
	},
	[SYSTEM_LOCATION_REFS.receptions]: {
		name: 'Almacén de recepciones',
		description: 'Mercancía recibida pendiente de acomodar a ubicaciones internas',
		codigo: 'RECEPCIONES',
		tipo: 'almacen',
		permite_almacenaje: true,
		secuencia_surtido: 9000,
	},
	[SYSTEM_LOCATION_REFS.in_transit_in]: {
		name: 'En camino',
		description: 'Mercancía comprada aún no recibida (informativa; no almacena físicamente)',
		codigo: 'EN-CAMINO',
		tipo: 'transito',
		permite_almacenaje: false,
		secuencia_surtido: 0,
	},
	[SYSTEM_LOCATION_REFS.maquila_in_transit]: {
		name: 'Tránsito de maquila',
		description: 'Producto terminado en camino desde el maquilador (almacena hasta la recepción por peso)',
		codigo: 'TRANSITO-MAQ',
		tipo: 'transito',
		permite_almacenaje: true,
		secuencia_surtido: 0,
	},
};

/** Busca la ubicación del sistema por `_ref` (o `ref` legado), sin crearla. */
export async function find_system_location(store: ImperiumStore, ref: string): Promise<ImperiumDoc | null> {
	if (!store.has(RESOURCE)) return null;
	return (
		(await store.find_where(RESOURCE, { _ref: ref })) ??
		(await store.find_where(RESOURCE, { ref }))
	);
}

/**
 * La ubicación del sistema `ref`: la existente por `_ref`, la que ya use su
 * código (alta manual) o una nueva con el seed original. Idempotente.
 */
export async function system_location(store: ImperiumStore, ref: string): Promise<ImperiumDoc | null> {
	if (!store.has(RESOURCE)) return null;
	const found = await find_system_location(store, ref);
	if (found) return found;
	const seed = SYSTEM_LOCATION_SEEDS[ref];
	if (!seed) return null;
	const by_code = await store.find_where(RESOURCE, { codigo: seed.codigo });
	if (by_code) return by_code;
	return store.insert(RESOURCE, {
		_ref: ref,
		...seed,
		segmento_codigo: seed.codigo,
		parent: null,
		parent_codigo: null,
		nivel: 0,
		nivel_nombre: '',
		is_system: true,
	});
}

/** Siembra al arrancar las ubicaciones del sistema que falten. */
export async function ensure_system_locations(store: ImperiumStore): Promise<string[]> {
	if (!store.has(RESOURCE)) return [];
	const created: string[] = [];
	for (const ref of Object.keys(SYSTEM_LOCATION_SEEDS)) {
		const before = await find_system_location(store, ref);
		if (before) continue;
		const row = await system_location(store, ref);
		if (row && row._ref === ref) created.push(ref);
	}
	return created;
}
