import {
	ConectorMercadoLibre,
	HttpKirletDataClient,
	MERCADOLIBRE_TECHNICAL_ID,
	MercadoLibreError,
	type FetchMl,
} from '@opus-perpetuus/imperium-core-kit';
import { print_console_log } from './debug-request-log.ts';
import type { ImperiumStore } from './store.ts';
import {
	registrar_conector_canal,
	type ConectorJob,
	type PedidoConector,
} from './canales-jobs.ts';

const EVENTO = 'evento-entrante';

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

export function conector_job_mercadolibre(ml: ConectorMercadoLibre): ConectorJob {
	return {
		health: (cuenta_id) => ml.health(cuenta_id),
		fetch_order: async (input) => {
			const leido = await ml.leer_pedido(input.cuenta, input.external_order_id);
			const pedido = leido.pedido;
			const normalizado: PedidoConector = {
				external_order_id: pedido.external_order_id,
				pack_id: pedido.pack_id,
				estado: pedido.estado,
				estado_canal: pedido.estado_canal,
				comprador_min: pedido.comprador_min,
				moneda: pedido.moneda,
				total: pedido.total,
				logistica: pedido.logistica,
				direccion_enc: leido.direccion_enc || undefined,
				lineas: pedido.lineas.map((linea) => ({
					external_line_id: linea.external_line_id,
					sku: linea.sku,
					producto_id: undefined,
					cantidad: linea.cantidad,
					precio: linea.precio,
				})),
			};
			return normalizado;
		},
		push_stock: async (input) => {
			const resultado = await ml.push_stock(input);
			return { ok: resultado.ok };
		},
		push_price: async (input) => {
			const resultado = await ml.push_price(input);
			return { ok: resultado.ok };
		},
		renovar_token: (cuenta_id) => ml.renovar_token(cuenta_id),
		aplicar_evento: (input) => ml.aplicar_evento(input),
		responder: async (input) => {
			if (input.pack_id) {
				return ml.responder_mensaje({
					cuenta: input.cuenta,
					pack_id: input.pack_id,
					buyer_id: text(input.buyer_id),
					texto: input.texto,
				});
			}
			return ml.responder_pregunta({
				cuenta: input.cuenta,
				question_id: text(input.question_id),
				texto: input.texto,
			});
		},
		ship: (input) => ml.ship({ cuenta: input.cuenta, pedido: input.pedido, etiqueta: input.etiqueta }),
		volcar_inbox: (store) => volcar_inbox_ml(ml, store),
		sincronizar_full: async (cuenta_id) => (await ml.sincronizar_stock_full(cuenta_id)).operaciones,
		leer_stock_full: (cuenta_id, inventory_id) => ml.leer_snapshot_full(cuenta_id, inventory_id),
	};
}

export async function volcar_inbox_ml(ml: ConectorMercadoLibre, store: ImperiumStore): Promise<number> {
	if (!store.has(EVENTO)) return 0;
	const { rows } = await store.find_many(EVENTO, { take: 5000, include_inactive: true });
	const llaves = new Set(rows.map((row) => text(row.dedupe_key)));
	let copiados = 0;
	for (const fila of await ml.eventos_pendientes()) {
		const dedupe_key = text(fila.dedupe_key);
		const id = text(fila.id);
		if (!dedupe_key || !id) continue;
		if (llaves.has(dedupe_key)) {
			await ml.marcar_evento(id, 'copiado');
			continue;
		}
		await store.insert(EVENTO, {
			conector: 'mercadolibre',
			cuenta_ext: text(fila.cuenta_ext),
			topic: text(fila.topic),
			resource: text(fila.resource),
			dedupe_key,
			estado: 'nuevo',
			intentos: 0,
			payload: text(fila.payload),
			is_active: true,
		});
		llaves.add(dedupe_key);
		await ml.marcar_evento(id, 'copiado');
		copiados += 1;
	}
	return copiados;
}

export type PlanoDatos = (technical_id: string, body: Record<string, unknown>) => Promise<unknown>;

function datos_del_nucleo(plano: PlanoDatos): HttpKirletDataClient {
	return new HttpKirletDataClient({
		baseUrl: 'http://nucleo',
		technicalId: MERCADOLIBRE_TECHNICAL_ID,
		gatewaySecret: '',
		fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) =>
			Response.json({
				data: await plano(MERCADOLIBRE_TECHNICAL_ID, JSON.parse(String(init?.body ?? '{}'))),
			})) as typeof fetch,
	});
}

export function registrar_mercadolibre_desde_entorno(
	env: Record<string, string | undefined>,
	plano: PlanoDatos,
	fetch: FetchMl = globalThis.fetch,
): ConectorJob | null {
	try {
		const ml = ConectorMercadoLibre.desde_entorno(env, { fetch, data: datos_del_nucleo(plano) });
		const job = conector_job_mercadolibre(ml);
		registrar_conector_canal('mercadolibre', job);
		return job;
	} catch (err) {
		if (!(err instanceof MercadoLibreError && err.code === 'env_incompleto')) {
			print_console_log('error', `Conector Mercado Libre sin registrar: ${err instanceof Error ? err.message : String(err)}`);
		}
		return null;
	}
}
