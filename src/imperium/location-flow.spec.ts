import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import {
	es_canal_externo,
	es_canal_externo_en_arbol,
	ids_en_canal_externo,
	prepare_location_write,
} from './location-flow.ts';
import type { ImperiumStore } from './store.ts';

const CANAL = '507f1f77bcf86cd799439028';
const CANAL_A1 = '507f1f77bcf86cd799439029';
const ALMACEN = '507f1f77bcf86cd799439022';
const TRANSITO = '507f1f77bcf86cd799439030';

function memory_store(ubicaciones: ImperiumDoc[] = []) {
	const data: Record<string, ImperiumDoc[]> = {
		'inventory-internal-location': ubicaciones.map((row) => ({ ...row })),
	};
	return {
		data,
		has: (resource: string) => Object.hasOwn(data, resource),
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async *scan(resource: string) {
			yield data[resource] ?? [];
		},
	} as unknown as ImperiumStore & { data: Record<string, ImperiumDoc[]> };
}

describe('tipo canal_externo', () => {
	test('prepare_location_write conserva canal_externo y normaliza el resto', async () => {
		const store = memory_store();
		const canal = await prepare_location_write(store, {
			name: 'ML Full · Cuenta 1',
			segmento_codigo: 'MLFULL1',
			tipo: 'CANAL_EXTERNO',
		});
		expect(canal.tipo).toBe('canal_externo');
		const transito = await prepare_location_write(store, {
			name: 'En tránsito a Full · Cuenta 1',
			segmento_codigo: 'TRFULL1',
			tipo: 'transito',
		});
		expect(transito.tipo).toBe('transito');
		const otro = await prepare_location_write(store, {
			name: 'Raro',
			segmento_codigo: 'RARO',
			tipo: 'donde_sea',
		});
		expect(otro.tipo).toBe('almacen');
	});

	test('es_canal_externo solo mira el tipo del doc', () => {
		expect(es_canal_externo({ tipo: 'canal_externo' })).toBe(true);
		expect(es_canal_externo({ tipo: 'CANAL_EXTERNO' })).toBe(true);
		expect(es_canal_externo({ tipo: 'transito' })).toBe(false);
		expect(es_canal_externo(null)).toBe(false);
	});

	test('en el árbol, una sububicación de un canal también es de canal', async () => {
		const store = memory_store([
			{ _id: CANAL, codigo: 'MLFULL1', tipo: 'canal_externo' },
			{ _id: CANAL_A1, codigo: 'MLFULL1-A1', tipo: 'almacen', parent: CANAL },
			{ _id: ALMACEN, codigo: 'CEN', tipo: 'almacen' },
			{ _id: TRANSITO, codigo: 'TRFULL1', tipo: 'transito' },
		]);
		expect(await es_canal_externo_en_arbol(store, CANAL_A1)).toBe(true);
		// El tránsito por cuenta es su propia ubicación: no es del canal.
		expect(await es_canal_externo_en_arbol(store, TRANSITO)).toBe(false);
		expect(await es_canal_externo_en_arbol(store, ALMACEN)).toBe(false);
		expect(await es_canal_externo_en_arbol(store, 'no-existe')).toBe(false);
		const ids = await ids_en_canal_externo(store, [CANAL_A1, ALMACEN, TRANSITO]);
		expect([...ids]).toEqual([CANAL_A1]);
	});
});
