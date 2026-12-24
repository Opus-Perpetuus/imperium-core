import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import type { ImperiumDoc } from './envelope.ts';
import {
	ImperiumStore,
	civil_day_bounds,
	civil_day_key,
	load_catalog_path,
	shift_civil_day,
} from './store.ts';

type Row = ImperiumDoc;

/**
 * Store en memoria con la forma que devuelve Postgres: el barrido de turnos
 * trae solo los ids de caja, servicios y tipo de usuario, sin poblar.
 */
function stats_store(seed: Record<string, Row[]>): ImperiumStore {
	const store = new ImperiumStore(null as unknown as Bun.SQL, load_catalog_path());
	store.has = (resource: string) => Object.hasOwn(seed, resource);
	store.count_by_created_day = (async (_resource: string, opts: { from_iso?: string } = {}) => {
		const counts = new Map<string, number>();
		const from_ms = opts.from_iso ? new Date(opts.from_iso).getTime() : Number.NEGATIVE_INFINITY;
		for (const row of seed['ticketing-system-turn'] ?? []) {
			if (row.is_active === false) continue;
			if (String(row.status ?? row.state ?? '') !== 'completado') continue;
			const created = new Date(String(row.createdAt ?? row.created_at ?? ''));
			if (Number.isNaN(created.getTime()) || created.getTime() < from_ms) continue;
			const key = civil_day_key(created);
			if (!key) continue;
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		return counts;
	}) as ImperiumStore['count_by_created_day'];
	store.scan = async function* (resource: string) {
		yield seed[resource] ?? [];
	} as ImperiumStore['scan'];
	store.find_many = (async (resource: string, opts: { ids?: string[] } = {}) => {
		let rows = seed[resource] ?? [];
		if (opts.ids?.length) {
			const wanted = new Set(opts.ids.map(String));
			rows = rows.filter((row) => wanted.has(String(row._id)));
		}
		return { rows, total: rows.length };
	}) as ImperiumStore['find_many'];
	return store;
}

const today = civil_day_key(new Date());
const at = (hh: string) => `${today}T${hh}:00.000Z`;
const at_cdmx = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00-06:00`).toISOString();

function seed(): Record<string, Row[]> {
	return {
		'ticketing-system-box-config': [
			{ _id: 'box-1', name: 'CAJA_PRUEBAS_1', is_active: true },
			{ _id: 'box-old', name: 'CAJA_VIEJA', is_active: false },
		],
		'ticketing-system-service-type': [
			{ _id: 'svc-actas', name: 'ACTAS', is_active: true },
			{ _id: 'svc-agua', name: 'AGUA POTABLE', is_active: true },
		],
		'ticketing-system-customer-type': [
			{ _id: 'type-1', name: 'General', is_active: true },
		],
		'ticketing-system-turn': [
			{
				_id: 't1',
				status: 'completado',
				assigned_box: 'box-1',
				services: ['svc-actas', 'svc-agua'],
				customer_type: 'type-1',
				time_box: [at('15:00'), at('15:04')],
				createdAt: at('14:59'),
			},
			{
				_id: 't2',
				status: 'completado',
				assigned_box: 'box-1',
				services: ['svc-actas'],
				customer_type: 'type-1',
				time_box: JSON.stringify([at('16:00'), at('16:06')]),
				createdAt: at('15:58'),
			},
			{
				_id: 't3',
				status: 'completado',
				assigned_box: 'box-old',
				services: ['svc-agua'],
				customer_type: 'type-1',
				time_box: [at('17:00'), at('17:02')],
				createdAt: at('16:59'),
			},
		],
	};
}

describe('Estadísticas de turnos (#185, subtarea 284)', () => {
	test('la dona y las líneas muestran el nombre de la caja, no «Sin nombre»', async () => {
		const stats = (await stats_store(seed()).turn_stats()) as Record<string, any>;
		const daily = stats.daily_stats as Array<Record<string, any>>;
		expect(daily.map((d) => [d.box_name, d.box_id.name, d.turns_attended]).sort()).toEqual([
			['CAJA_PRUEBAS_1', 'CAJA_PRUEBAS_1', 2],
			['CAJA_VIEJA', 'CAJA_VIEJA', 1],
		]);
		const seven = stats.seven_days_stats as Array<Record<string, any>>;
		const caja = seven.find((b) => b.box_name === 'CAJA_PRUEBAS_1')!;
		expect(caja.box_id.name).toBe('CAJA_PRUEBAS_1');
		const hoy = caja.daily_stats.find((d: any) => d.day === today);
		expect(hoy.total_turns).toBe(2);
		expect(hoy.avg_time_minutes).toBe(5);
		expect(JSON.stringify(stats)).not.toContain('Sin nombre');
	});

	test('servicios y tipos de usuario llevan nombre y cuentan cada servicio del turno', async () => {
		const stats = (await stats_store(seed()).turn_stats()) as Record<string, any>;
		const services = Object.fromEntries(
			(stats.services_stats as Array<Record<string, any>>).map((s) => [
				s.service_name,
				[s.turn_count, s.average_time_minutes],
			]),
		);
		expect(services).toEqual({ ACTAS: [2, 5], 'AGUA POTABLE': [2, 3] });
		const types = stats.customer_types_stats as Array<Record<string, any>>;
		expect(types.map((t) => [t.customer_type_name, t.turn_count, t.average_time_minutes])).toEqual([
			['General', 3, 4],
		]);
	});

	test('un turno archivado (prueba) no cuenta en las estadísticas (#183)', async () => {
		const data = seed();
		data['ticketing-system-turn'].push({
			_id: 't-prueba',
			name: 'G999',
			description: 'pruebaIMPERIUM',
			is_active: false,
			status: 'completado',
			assigned_box: 'box-1',
			services: ['svc-actas'],
			customer_type: 'type-1',
			time_box: [at('18:00'), at('18:30')],
			createdAt: at('17:59'),
		});
		const stats = (await stats_store(data).turn_stats()) as Record<string, any>;
		const caja = (stats.daily_stats as Array<Record<string, any>>).find(
			(d) => d.box_name === 'CAJA_PRUEBAS_1',
		)!;
		expect(caja.turns_attended).toBe(2);
		expect(JSON.stringify(stats)).not.toContain('t-prueba');
	});

	test('el día civil es America/Mexico_City, también a las 18:00', () => {
		const evening = new Date('2026-12-15T19:00:00-06:00');
		const at_six = new Date('2026-12-15T18:00:00-06:00');
		expect(at_six.toISOString()).toBe('2026-12-16T00:00:00.000Z');
		expect(evening.toISOString()).toBe('2026-12-16T01:00:00.000Z');
		expect(civil_day_key(at_six)).toBe('2026-12-15');
		expect(civil_day_key(evening)).toBe('2026-12-15');
		const bounds = civil_day_bounds('2026-12-15');
		expect(evening.toISOString() >= bounds.from && evening.toISOString() <= bounds.to).toBe(true);
		const next_morning = new Date('2026-12-16T00:30:00-06:00').toISOString();
		expect(next_morning > bounds.to).toBe(true);
		expect(civil_day_key(new Date(next_morning))).toBe('2026-12-16');
	});

	test('un turno después de las 18:00 CDMX cuenta en hoy y ref_key es hoy', async () => {
		const evening = at_cdmx(today, '19:00');
		expect(evening.slice(0, 10)).not.toBe(today);
		const data = seed();
		data['ticketing-system-turn'] = [
			{
				_id: 't-noche',
				status: 'completado',
				assigned_box: 'box-1',
				services: ['svc-actas'],
				customer_type: 'type-1',
				time_box: [evening, evening],
				createdAt: evening,
			},
		];
		const stats = (await stats_store(data).turn_stats()) as Record<string, any>;
		expect(stats.ref_key).toBe(today);
		expect(stats.ref_is_today).toBe(true);
		expect(stats.total_turns_today).toBe(1);
		const range = stats.__export_data.daily_turns_pie.metadata.query_date_range;
		expect(range).toEqual(civil_day_bounds(today));
		expect(evening >= range.from && evening <= range.to).toBe(true);
	});

	test('si hoy hay turnos, ref_key es el día civil y ref_is_today es verdadero', async () => {
		const stats = (await stats_store(seed()).turn_stats()) as Record<string, any>;
		expect(stats.ref_key).toBe(today);
		expect(stats.ref_is_today).toBe(true);
		expect(stats.total_turns_today).toBe(3);
	});

	test('si hoy está en 0, ref_key es el día con más turnos de los últimos 30 y no es hoy', async () => {
		const back = shift_civil_day(today, -3);
		const older = shift_civil_day(today, -40);
		const data = seed();
		data['ticketing-system-turn'] = [
			{
				_id: 't-back-1',
				status: 'completado',
				assigned_box: 'box-1',
				services: ['svc-actas'],
				customer_type: 'type-1',
				createdAt: at_cdmx(back, '11:00'),
			},
			{
				_id: 't-back-2',
				status: 'completado',
				assigned_box: 'box-1',
				services: ['svc-actas'],
				customer_type: 'type-1',
				createdAt: at_cdmx(back, '19:30'),
			},
			{
				_id: 't-viejo-1',
				status: 'completado',
				assigned_box: 'box-1',
				services: ['svc-actas'],
				customer_type: 'type-1',
				createdAt: at_cdmx(older, '12:00'),
			},
			{
				_id: 't-viejo-2',
				status: 'completado',
				assigned_box: 'box-1',
				services: ['svc-actas'],
				customer_type: 'type-1',
				createdAt: at_cdmx(older, '13:00'),
			},
			{
				_id: 't-viejo-3',
				status: 'completado',
				assigned_box: 'box-1',
				services: ['svc-actas'],
				customer_type: 'type-1',
				createdAt: at_cdmx(older, '14:00'),
			},
		];
		const stats = (await stats_store(data).turn_stats()) as Record<string, any>;
		expect(civil_day_key(new Date(at_cdmx(back, '19:30')))).toBe(back);
		expect(at_cdmx(back, '19:30').slice(0, 10)).not.toBe(back);
		expect(stats.ref_key).toBe(back);
		expect(stats.ref_is_today).toBe(false);
		expect(stats.total_turns_today).toBe(2);
	});

	test('sin turnos en 30 días el conteo es 0 y la referencia sigue siendo hoy', async () => {
		const data = seed();
		data['ticketing-system-turn'] = [];
		const stats = (await stats_store(data).turn_stats()) as Record<string, any>;
		expect(stats.total_turns_today).toBe(0);
		expect(stats.ref_key).toBe(today);
		expect(stats.ref_is_today).toBe(true);
		expect(stats.daily_stats).toEqual([]);
	});

	test('count_by_created_day agrupa en America/Mexico_City, no por el prefijo UTC', () => {
		const src = readFileSync(new URL('./store.ts', import.meta.url), 'utf8');
		const body = src.slice(src.indexOf('async count_by_created_day('), src.indexOf('\tasync count('));
		expect(body).toContain("AT TIME ZONE 'America/Mexico_City'");
		expect(body).not.toContain('LEFT(created_at, 10)');
	});
});
