import './crud.ts'; // Inicializa primero el grafo de importaciones circulares.
import { describe, expect, test } from 'bun:test';
import { ImperiumStore } from './store.ts';
import { con_consecutivo_vendedor } from './pedido-consecutivo-vendedor.ts';
import { list_instance_type, project_list_docs } from './list-projection.ts';
import { decorate_list_instance_type } from './list-headers.ts';
import { prepare_pedido_create, prepare_pedido_update } from './pedidos-flow.ts';
import type { ImperiumDoc } from './envelope.ts';

function tienda(columns: string[] = ['usuario', 'folio_interno', 'payload', 'created_by', 'created_at']) {
	const llamadas: { sql: string; params: unknown[] }[] = [];
	const fake: Record<string, unknown> = {
		has: () => true,
		column_names: () => new Set(columns),
		qt: () => 'pg_temp.pedidos_528',
		sql: {
			unsafe: async (sql: string, params: unknown[]) => {
				llamadas.push({ sql, params });
				return [
					{ id: 'a3', consecutivo: '2' },
					{ id: 'b1', consecutivo: 1 },
				];
			},
		},
	};
	fake.consecutivos_vendedor_pedidos = (ids: string[]) =>
		ImperiumStore.prototype.consecutivos_vendedor_pedidos.call(fake as unknown as ImperiumStore, ids);
	return { fake: fake as unknown as ImperiumStore, llamadas };
}

describe('consecutivo por vendedor (#528)', () => {
	test('agrega el consecutivo con una sola consulta y conserva el folio interno', async () => {
		const { fake, llamadas } = tienda();
		const input: ImperiumDoc[] = [
			{ _id: 'a3', folio_interno: 90 },
			{ _id: 'b1', folio_interno: 91 },
			{ _id: 'sin', folio_interno: 92 },
		];
		const out = await con_consecutivo_vendedor(fake, input);
		expect(llamadas.length).toBe(1);
		expect(JSON.parse(String(llamadas[0].params[0]))).toEqual(['a3', 'b1', 'sin']);
		expect(llamadas[0].sql).toContain('PARTITION BY b.vendedor');
		expect(out.map((r) => [r.folio_interno, r.consecutivo_vendedor])).toEqual([
			[90, 2],
			[91, 1],
			[92, undefined],
		]);
		expect(input[0].consecutivo_vendedor).toBeUndefined();
		expect(project_list_docs('pedidos-surtir', out)[0].consecutivo_vendedor).toBe(2);
	});

	test('lee los campos del payload si no son columnas y no consulta listas vacías', async () => {
		const { fake, llamadas } = tienda(['payload', 'created_at']);
		expect(await con_consecutivo_vendedor(fake, [])).toEqual([]);
		expect(llamadas.length).toBe(0);
		await con_consecutivo_vendedor(fake, [{ _id: 'a3' }]);
		expect(llamadas[0].sql).toContain("payload ->> 'usuario'");
	});

	test('la columna existe junto al folio interno en Pedidos y Por surtir', () => {
		for (const resource of ['pedidos', 'pedidos-surtir']) {
			const tipo = list_instance_type(resource) ?? {};
			const keys = Object.keys(tipo);
			expect(keys.indexOf('consecutivo_vendedor')).toBe(keys.indexOf('folio_interno') + 1);
			const out = decorate_list_instance_type(resource, tipo);
			expect(out.consecutivo_vendedor?.nombre_encabezado).toBe('Consecutivo del vendedor');
		}
	});

	test('el consecutivo enviado por el cliente no se guarda al crear ni al editar', async () => {
		let n = 10;
		const store = {
			has: () => false,
			async find_id() {
				return null;
			},
			async next_auto_increment() {
				return ++n;
			},
		} as unknown as ImperiumStore;
		const creado = await prepare_pedido_create(
			store,
			{ estado: 'borrador', articulos: [], consecutivo_vendedor: 999 },
			{ _id: '507f1f77bcf86cd799439011', name: 'Vendedora' },
		);
		expect(creado.consecutivo_vendedor).toBeUndefined();
		expect(creado.folio_interno).toBe(11);
		const editado = await prepare_pedido_update(
			store,
			{ consecutivo_vendedor: 5, observaciones: 'x' },
			{ ...creado, _id: 'p1' },
		);
		expect(editado.consecutivo_vendedor).toBeUndefined();
	});
});
