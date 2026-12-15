import { describe, expect, test } from 'bun:test';
import {
	ESTADO_ERROR,
	ESTADO_REINTENTO,
	MAX_INTENTOS,
	PRIORIDAD_ALTA,
	PRIORIDAD_NORMAL,
	backoff_ms,
	claim_trabajos,
	encolar_trabajo,
	reportar_trabajo,
} from './canales-outbox.ts';
import { memory_store } from './canales-memory-store.ts';

const ahora = () => new Date('2026-12-15T12:00:00.000Z');

describe('outbox de canales', () => {
	test('diez encolados con la misma coalesce_key dejan un solo push con el último valor', async () => {
		const store = memory_store({ 'trabajo-salida': [] });
		for (let n = 1; n <= 10; n++) {
			await encolar_trabajo(
				store,
				{
					tipo: 'push_stock',
					cuenta_id: 'c1',
					coalesce_key: 'stock:c1:p1',
					payload: { cuenta: 'c1', items: [{ publicacion: 'pub-1', cantidad: n }] },
				},
				ahora,
			);
		}
		expect(store.data['trabajo-salida']).toHaveLength(1);
		const payload = store.data['trabajo-salida'][0]?.payload as {
			items: Array<{ cantidad: number }>;
		};
		expect(payload.items[0]?.cantidad).toBe(10);
	});

	test('el push de un pedido sale antes que uno de rutina', async () => {
		const store = memory_store({ 'trabajo-salida': [] });
		await encolar_trabajo(
			store,
			{
				tipo: 'push_stock',
				cuenta_id: 'c1',
				coalesce_key: 'stock:c1:rutina',
				prioridad: PRIORIDAD_NORMAL,
				payload: { cuenta: 'c1', items: [] },
			},
			ahora,
		);
		await encolar_trabajo(
			store,
			{
				tipo: 'push_stock',
				cuenta_id: 'c1',
				coalesce_key: 'stock:c1:pedido',
				prioridad: PRIORIDAD_ALTA,
				payload: { cuenta: 'c1', items: [{ publicacion: 'pub-1', cantidad: 1 }] },
			},
			() => new Date('2026-12-15T12:05:00.000Z'),
		);
		const [primero] = await claim_trabajos(store, { worker_id: 'w1', max: 1 }, ahora);
		expect(primero?.prioridad).toBe(PRIORIDAD_ALTA);
		expect(primero?.coalesce_key).toBe('stock:c1:pedido');
	});

	test('fusionar un push de pedido sube la prioridad del trabajo abierto', async () => {
		const store = memory_store({ 'trabajo-salida': [] });
		await encolar_trabajo(
			store,
			{
				tipo: 'push_stock',
				cuenta_id: 'c1',
				coalesce_key: 'stock:c1:p1',
				prioridad: PRIORIDAD_NORMAL,
				payload: { cuenta: 'c1', items: [{ cantidad: 4 }] },
			},
			ahora,
		);
		const segundo = await encolar_trabajo(
			store,
			{
				tipo: 'push_stock',
				cuenta_id: 'c1',
				coalesce_key: 'stock:c1:p1',
				prioridad: PRIORIDAD_ALTA,
				payload: { cuenta: 'c1', items: [{ cantidad: 1 }] },
			},
			ahora,
		);
		expect(segundo.coalesced).toBe(true);
		expect(segundo.row.prioridad).toBe(PRIORIDAD_ALTA);
		expect(store.data['trabajo-salida']).toHaveLength(1);
	});

	test('el lease no entrega el mismo trabajo dos veces y el error reintenta con jitter', async () => {
		expect(backoff_ms(1, () => 0)).toBe(60_000);
		expect(backoff_ms(1, () => 0.5)).toBe(66_000);
		const store = memory_store({ 'trabajo-salida': [] });
		await encolar_trabajo(
			store,
			{ tipo: 'push_precio', cuenta_id: 'c1', payload: { cuenta: 'c1', items: [] } },
			ahora,
		);
		const [tomado] = await claim_trabajos(store, { worker_id: 'w1', max: 1 }, ahora);
		expect(tomado?.lease_worker).toBe('w1');
		const otra = await claim_trabajos(store, { worker_id: 'w2', max: 1 }, ahora);
		expect(otra).toHaveLength(0);
		const reportado = await reportar_trabajo(
			store,
			String(tomado?._id),
			{ worker_id: 'w1', resultado: 'error', reintentable: true, mensaje: '429' },
			ahora,
			() => 0,
		);
		expect(reportado.estado).toBe(ESTADO_REINTENTO);
		expect(Date.parse(String(reportado.proximo_intento))).toBe(ahora().getTime() + 60_000);
	});

	test('después de los reintentos el trabajo queda en error', async () => {
		const store = memory_store({ 'trabajo-salida': [] });
		await encolar_trabajo(
			store,
			{ tipo: 'push_stock', cuenta_id: 'c1', payload: { cuenta: 'c1', items: [] } },
			ahora,
		);
		let t = ahora().getTime();
		let estado = '';
		for (let i = 0; i < MAX_INTENTOS; i++) {
			const [job] = await claim_trabajos(store, { worker_id: 'w1', max: 1 }, () => new Date(t));
			const row = await reportar_trabajo(
				store,
				String(job?._id),
				{ worker_id: 'w1', resultado: 'error', reintentable: true, mensaje: 'fallo' },
				() => new Date(t),
				() => 0,
			);
			estado = String(row.estado);
			if (row.proximo_intento) t = Date.parse(String(row.proximo_intento));
		}
		expect(estado).toBe(ESTADO_ERROR);
	});
});
