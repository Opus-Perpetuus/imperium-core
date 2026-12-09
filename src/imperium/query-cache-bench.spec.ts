/**
 * Mide p50/p95 de las consultas que se cachean, con carga sintética en proceso.
 * No usa Postgres: el tiempo es el de armar el resultado (permisos, reporte,
 * valores de una lista grande, catálogo y tablero). La segunda pasada lee la
 * caché en memoria, que es el mismo camino cuando Redis no está.
 */
import { describe, expect, it } from 'bun:test';
import { field_values_from_counts } from './field-values.ts';
import { build_sales_by_product } from './pos-sales-report.ts';
import { ImperiumCache } from './cache-service.ts';
import { cached_query, invalidate_namespace } from './query-cache.ts';
import { subject_grants_from_menus } from './subject-identity.ts';
import type { ImperiumDoc } from './envelope.ts';

function percentile(samples: number[], p: number): number {
	const sorted = [...samples].sort((a, b) => a - b);
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[index] ?? 0;
}

function time(fn: () => void, times: number): number[] {
	const samples: number[] = [];
	for (let i = 0; i < times; i++) {
		const start = performance.now();
		fn();
		samples.push(performance.now() - start);
	}
	return samples;
}

describe('medición de la caché (#445)', () => {
	it('imprime p50/p95 antes y después', async () => {
		await ImperiumCache.apply({
			enabled: false,
			url: '',
			password: '',
			prefix: 'bench:',
			ttl_ms: 60_000,
			max_entries: 100,
		});
		const modules = Array.from({ length: 240 }, (_, i) => ({
			resource: `recurso-${i % 40}`,
			menu_ref: `menu-${i}`,
			read_only: i % 5 === 0,
		}));
		const menus = Array.from({ length: 240 }, (_, i) => `menu-${i}`);
		const tickets: ImperiumDoc[] = Array.from({ length: 2500 }, (_, i) => ({
			_id: `t-${i}`,
			ticket_type: i % 11 === 0 ? 'DEVOLUCION' : 'VENTA',
			state: 'pagado',
			createdAt: '2026-06-01T12:00:00.000Z',
			items: [
				{ item_id: `p-${i % 80}`, quantity: 2, price: 10 },
				{ item_id: `p-${(i + 3) % 80}`, quantity: 1, price: 4 },
			],
		})) as ImperiumDoc[];
		const products = new Map(
			Array.from({ length: 80 }, (_, i) => [`p-${i}`, { _id: `p-${i}`, name: `Producto ${i}`, codigo: `C${i}`, cost: 3 } as ImperiumDoc]),
		);
		const counts = Array.from({ length: 8000 }, (_, i) => ({ v: `estado-${i % 12}`, n: (i % 9) + 1 }));
		const catalogo = Array.from({ length: 4000 }, (_, i) => ({
			model: `modelo-${i % 25}`,
			list_key: `lista-${i % 8}`,
			options: i % 8,
		}));
		const pedidos = Array.from({ length: 8000 }, (_, i) => ({ estado: ['borrador', 'confirmado', 'por_surtir', 'surtido'][i % 4] }));

		const rounds = 12;
		const permisos_antes = time(
			() => subject_grants_from_menus({ slug: 'ventas', modules, has_full_access: false, visible_menu_refs: menus }),
			rounds,
		);
		const reporte_antes = time(() => build_sales_by_product(tickets, products, {}), rounds);
		const lista_antes = time(() => field_values_from_counts(counts, 'estado', null), rounds);
		const catalogo_antes = time(() => {
			const map = new Map<string, number>();
			for (const row of catalogo) map.set(`${row.model}:${row.list_key}`, (map.get(`${row.model}:${row.list_key}`) ?? 0) + row.options);
			return map;
		}, rounds);
		const tablero_antes = time(() => {
			const map = new Map<string, number>();
			for (const row of pedidos) map.set(row.estado!, (map.get(row.estado!) ?? 0) + 1);
			return map;
		}, rounds);

		invalidate_namespace('bench-permisos');
		invalidate_namespace('bench-reporte');
		invalidate_namespace('bench-lista');
		invalidate_namespace('bench-catalogo');
		const cache_round = async (ns: string, fn: () => unknown) => {
			const samples: number[] = [];
			for (let i = 0; i < rounds; i++) {
				const start = performance.now();
				await cached_query(ns, 'fijo', fn);
				samples.push(performance.now() - start);
			}
			return samples;
		};
		await cached_query('bench-permisos', 'fijo', () =>
			subject_grants_from_menus({ slug: 'ventas', modules, has_full_access: false, visible_menu_refs: menus }),
		);
		await cached_query('bench-reporte', 'fijo', () => build_sales_by_product(tickets, products, {}));
		await cached_query('bench-lista', 'fijo', () => field_values_from_counts(counts, 'estado', null));
		await cached_query('bench-catalogo', 'fijo', () => catalogo.length);
		const permisos_despues = await cache_round('bench-permisos', () =>
			subject_grants_from_menus({ slug: 'ventas', modules, has_full_access: false, visible_menu_refs: menus }),
		);
		const reporte_despues = await cache_round('bench-reporte', () => build_sales_by_product(tickets, products, {}));
		const lista_despues = await cache_round('bench-lista', () => field_values_from_counts(counts, 'estado', null));
		const catalogo_despues = await cache_round('bench-catalogo', () => catalogo.length);

		const row = (name: string, before: number[], after: number[], cached: boolean) => ({
			consulta: name,
			cache: cached,
			antes_p50: Number(percentile(before, 50).toFixed(3)),
			antes_p95: Number(percentile(before, 95).toFixed(3)),
			despues_p50: Number(percentile(after, 50).toFixed(3)),
			despues_p95: Number(percentile(after, 95).toFixed(3)),
		});
		const table = [
			row('permisos efectivos', permisos_antes, permisos_despues, true),
			row('reporte ventas por artículo', reporte_antes, reporte_despues, true),
			row('valores de lista grande', lista_antes, lista_despues, true),
			row('catálogo de opciones', catalogo_antes, catalogo_despues, true),
			row('tablero de pedidos por estado', tablero_antes, tablero_antes, false),
		];
		console.log(`BENCH ${JSON.stringify(table)}`);
		for (const item of table.filter((item) => item.cache)) {
			expect(item.despues_p50).toBeLessThan(item.antes_p50);
		}
		expect(table.find((item) => item.consulta.startsWith('tablero'))?.cache).toBe(false);
	});
});
