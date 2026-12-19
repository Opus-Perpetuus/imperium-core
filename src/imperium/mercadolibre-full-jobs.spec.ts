import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BARRIDO_FULL_MS } from '@opus-perpetuus/imperium-core-kit';
import { memory_store } from './canales-memory-store.ts';
import {
	EVERY_SNAPSHOT_FULL_MS,
	JOBS_FULL,
	REF_BARRIDO_FULL,
	REF_SNAPSHOT_FULL,
	correr_barrido_full,
	correr_snapshot_full,
	jobs_full_del_catalogo,
	type PuenteFull,
} from './mercadolibre-full-jobs.ts';

const AHORA = new Date('2026-12-15T12:00:00.000Z');

function catalogo(relative: string) {
	return JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8')) as {
		subjects: Array<{ slug?: string; jobs?: Array<{ id?: string; every_ms?: number }> }>;
	};
}

function tienda() {
	return memory_store({
		configuration: [],
		products: [{ _id: 'p1', name: 'Codo', codigo: 'COD-1', existencia: 10, existenciaApartada: 0 }],
		'inventory-internal-location': [
			{ _id: 'loc-principal', codigo: 'PRIN', name: 'Almacén principal', tipo: 'almacen', segmento_codigo: 'PRIN', nivel: 0 },
		],
		'inventory-stock-quant': [],
		'inventory-movement': [],
		'cuenta-canal': [
			{
				_id: 'ml-1',
				canal: 'mercadolibre',
				alias: 'Raúl',
				full_activo: true,
				almacenes_origen: ['loc-principal'],
			},
			{ _id: 'shop', canal: 'shopify', alias: 'Otra', full_activo: true, almacenes_origen: ['loc-principal'] },
		],
		publicacion: [
			{
				_id: 'pub-1',
				cuenta_id: 'ml-1',
				producto_id: 'p1',
				external_id: 'MLM1',
				inventory_id: 'INV-1',
				logistica: 'full',
			},
		],
		'bitacora-api': [],
	});
}

describe('jobs de Mercado Libre Full', () => {
	test('los dos catálogos programan el barrido a 15 min y el snapshot cada hora', () => {
		const esperado = JOBS_FULL.map((job) => ({ id: job.id, every_ms: job.every_ms }));
		expect(esperado).toEqual([
			{ id: 'full-barrido', every_ms: BARRIDO_FULL_MS },
			{ id: 'full-snapshot', every_ms: EVERY_SNAPSHOT_FULL_MS },
		]);
		expect(BARRIDO_FULL_MS).toBe(15 * 60_000);
		expect(jobs_full_del_catalogo(catalogo('../../../catalog.json'))).toEqual(esperado);
		expect(jobs_full_del_catalogo(catalogo('../../catalog.json'))).toEqual(esperado);
	});

	test('el barrido aplica la operación y no repite dentro de los 15 min', async () => {
		const store = tienda();
		let llamadas = 0;
		const puente: PuenteFull = {
			barrer: async () => {
				llamadas += 1;
				return [
					{
						operation_id: 'OP1',
						tipo: 'transfer_reservation',
						inventory_id: 'INV-1',
						cantidad: 3,
						fecha: '2026-12-15T12:00:00.000Z',
						inbound_id: '',
						shipment_id: '',
					},
				];
			},
			snapshot: async () => {
				throw new Error('el barrido no pide snapshot');
			},
		};
		const primera = await correr_barrido_full(store, puente, AHORA);
		const segunda = await correr_barrido_full(store, puente, new Date(AHORA.getTime() + BARRIDO_FULL_MS - 1));
		expect(primera).toEqual({ cuentas: 1, operaciones: 1 });
		expect(segunda).toEqual({ cuentas: 0, operaciones: 0 });
		expect(llamadas).toBe(1);
		expect(store.data['inventory-movement']?.filter((row) => row.dedupe_key === 'ml-full:OP1')).toHaveLength(1);
		const tercera = await correr_barrido_full(store, puente, new Date(AHORA.getTime() + BARRIDO_FULL_MS));
		expect(llamadas).toBe(2);
		expect(tercera.operaciones).toBe(0);
		expect(store.data['inventory-movement']?.filter((row) => row.dedupe_key === 'ml-full:OP1')).toHaveLength(1);
		expect(store.data.configuration.find((row) => row._ref === REF_BARRIDO_FULL)?.value).toBe(
			String(AHORA.getTime() + BARRIDO_FULL_MS),
		);
	});

	test('el snapshot corre desde las 09:00 UTC, una vez al día, y avisa el descuadre', async () => {
		const store = tienda();
		const vistos: string[] = [];
		const puente: PuenteFull = {
			barrer: async () => [],
			snapshot: async (_cuenta, inventory_id) => {
				vistos.push(inventory_id);
				return {
					inventory_id,
					total: 4,
					available_quantity: 4,
					not_available_quantity: 1,
					not_available_detail: [{ status: 'damaged', quantity: 1 }],
				};
			},
		};
		const temprano = await correr_snapshot_full(store, puente, new Date('2026-12-15T08:00:00.000Z'));
		expect(temprano).toEqual({ inventarios: 0, descuadres: 0 });
		expect(vistos).toEqual([]);
		const noche = await correr_snapshot_full(store, puente, new Date('2026-12-15T09:00:00.000Z'));
		const otra = await correr_snapshot_full(store, puente, new Date('2026-12-15T18:00:00.000Z'));
		expect(noche).toEqual({ inventarios: 1, descuadres: 1 });
		expect(otra).toEqual({ inventarios: 0, descuadres: 0 });
		expect(vistos).toEqual(['INV-1']);
		expect(store.data['bitacora-api'][0]).toMatchObject({ endpoint: 'full-snapshot:INV-1', status: 'alerta' });
		const manana = await correr_snapshot_full(store, puente, new Date('2026-12-16T09:00:00.000Z'));
		expect(manana.inventarios).toBe(1);
		expect(vistos).toEqual(['INV-1', 'INV-1']);
		expect(store.data.configuration.find((row) => row._ref === REF_SNAPSHOT_FULL)?.value).toBe(
			'2026-12-16T09:00:00.000Z',
		);
	});
});
