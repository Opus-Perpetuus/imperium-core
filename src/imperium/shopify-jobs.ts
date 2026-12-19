import { secret_field, clasificar_topic, publicaciones_desde_jsonl, type PedidoShopify } from '@opus-perpetuus/imperium-core-kit';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { ingerir_pedido_externo } from './canales-pedidos.ts';
import { ingerir_pedido_shopify, redactar_cliente_shopify, redactar_tienda_shopify } from './shopify-ingesta.ts';

const MASIVO = 'shopify-masivo';
const MAPEO = 'mapeo-sku';
const PRODUCTO = 'products';
const PEDIDO = 'pedido-externo';
const ABIERTAS = new Set(['creada', 'corriendo', 'CREATED', 'RUNNING', 'CANCELING']);
const FALLIDAS = new Set(['FAILED', 'CANCELED', 'EXPIRED']);

export type LectorShopify = {
	leer_pedido?(cuenta: string, external_order_id: string): Promise<PedidoShopify>;
	fetch_order?(input: { cuenta: string; external_order_id: string }): Promise<{
		external_order_id: string;
		estado?: string;
		estado_canal?: string;
		comprador_min?: { nombre?: string; ciudad?: string; cp?: string };
		moneda?: string;
		total?: number;
		logistica?: string;
		lineas: Array<{ external_line_id: string; producto_id?: string; sku?: string; cantidad: number; precio: number }>;
	}>;
	marcar_desinstalada?(cuenta_id: string): void;
};

export function es_consultor_importacion(value: object): value is ConsultorImportacion {
	return 'consultar_operacion' in value && 'descargar_jsonl' in value;
}

export type ConsultorImportacion = {
	consultar_operacion(
		cuenta_id: string,
		job_id: string,
	): Promise<{ status: string; url: string | null; error: string | null }>;
	descargar_jsonl(url: string): Promise<string>;
};

export function evento_shopify_accionable(canal: string, topic: string): boolean {
	return canal === 'shopify' && clasificar_topic(topic) !== 'ignorar';
}

function texto(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function pedido_id(resource: string): string {
	if (resource.startsWith('gid://')) return resource.split('/').filter(Boolean).at(-1) ?? resource;
	return resource;
}

function cliente_de_payload(payload: string): string {
	if (!payload) return '';
	try {
		const json = JSON.parse(payload) as {
			customer?: { id?: number | string; admin_graphql_api_id?: string };
		};
		if (json.customer?.admin_graphql_api_id) return String(json.customer.admin_graphql_api_id);
		if (json.customer?.id != null) return `gid://shopify/Customer/${json.customer.id}`;
	} catch {
		return '';
	}
	return '';
}

function cifrar_calle(calle: string | null, env: Record<string, string | undefined>): string | null {
	if (!calle) return null;
	if (!env.CANAL_SHOPIFY_TOKEN_KEY) return null;
	return secret_field({ slug: 'shopify', env }).encrypt(calle);
}

async function filas(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const { rows } = await store.find_many(resource, { take: 5000, include_inactive: true });
	return rows;
}

export async function aplicar_evento_shopify(
	store: ImperiumStore,
	evento: { cuenta_id: string; shop: string; topic: string; resource: string; payload: string },
	conector: LectorShopify,
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	const clase = clasificar_topic(evento.topic);
	if (clase === 'fetch_order' || clase === 'reembolso') {
		const external_order_id = pedido_id(evento.resource);
		if (!external_order_id) throw new Error('El evento no trae el pedido.');
		if (conector.leer_pedido) {
			const pedido = await conector.leer_pedido(evento.cuenta_id, external_order_id);
			const ingreso = await ingerir_pedido_shopify(store, pedido, {
				cuenta_id: evento.cuenta_id,
				direccion_enc: cifrar_calle(pedido.direccion_plana, env),
				pide_factura: pedido.pide_factura,
				cliente_id: pedido.cliente_id,
			});
			if (!ingreso.creado && pedido.estado === 'devuelto' && ingreso.pedido_id) {
				await store.update(PEDIDO, ingreso.pedido_id, {
					estado: 'devuelto',
					estado_canal: pedido.estado_canal,
				});
			}
			return;
		}
		if (!conector.fetch_order) throw new Error('El conector no lee pedidos.');
		const pedido = await conector.fetch_order({ cuenta: evento.cuenta_id, external_order_id });
		await ingerir_pedido_externo(store, {
			cuenta_id: evento.cuenta_id,
			external_order_id: pedido.external_order_id,
			estado: pedido.estado,
			estado_canal: pedido.estado_canal,
			comprador_min: pedido.comprador_min,
			moneda: pedido.moneda,
			total: pedido.total,
			logistica: pedido.logistica,
			lineas: pedido.lineas.map((linea) => ({
				external_line_id: linea.external_line_id,
				producto_id: texto(linea.producto_id),
				cantidad: linea.cantidad,
				precio: linea.precio,
			})),
		});
		return;
	}
	if (clase === 'cumplimiento') {
		if (evento.topic === 'customers/redact') {
			const cliente = cliente_de_payload(evento.payload);
			if (cliente) await redactar_cliente_shopify(store, evento.shop, cliente);
		} else if (evento.topic === 'shop/redact') {
			await redactar_tienda_shopify(store, evento.shop);
		}
		return;
	}
	if (clase === 'baja') {
		conector.marcar_desinstalada?.(evento.cuenta_id);
	}
}

async function vincular_skus(store: ImperiumStore, cuenta_id: string, texto_jsonl: string): Promise<number> {
	const productos = await filas(store, PRODUCTO);
	const mapas = await filas(store, MAPEO);
	let nuevos = 0;
	for (const fila of publicaciones_desde_jsonl(texto_jsonl)) {
		const sku = texto(fila.sku);
		if (!sku) continue;
		const ya = mapas.find((row) => texto(row.cuenta_id) === cuenta_id && texto(row.sku_externo) === sku);
		if (ya) continue;
		const producto = productos.find((row) => texto(row.codigo) === sku);
		if (!producto) continue;
		const guardado = await store.insert(MAPEO, {
			cuenta_id,
			sku_externo: sku,
			producto_id: texto(producto._id),
			factor: 1,
			origen: 'auto_codigo',
			is_active: true,
		});
		mapas.push(guardado);
		nuevos += 1;
	}
	return nuevos;
}

export async function correr_importacion_shopify(
	store: ImperiumStore,
	conector: ConsultorImportacion,
): Promise<{ vinculados: number; pendientes: number }> {
	let vinculados = 0;
	let pendientes = 0;
	for (const row of await filas(store, MASIVO)) {
		const estado = texto(row.estado);
		if (!ABIERTAS.has(estado)) continue;
		const id = texto(row._id);
		const cuenta_id = texto(row.cuenta_id);
		const job_id = texto(row.job_id);
		if (!id || !cuenta_id || !job_id) continue;
		try {
			const corrida = await conector.consultar_operacion(cuenta_id, job_id);
			if (FALLIDAS.has(corrida.status)) {
				await store.update(MASIVO, id, { estado: 'error', error: corrida.error });
				continue;
			}
			if (corrida.status !== 'COMPLETED') {
				await store.update(MASIVO, id, { estado: 'corriendo' });
				pendientes += 1;
				continue;
			}
			if (!corrida.url) throw new Error('La operación terminó sin archivo.');
			const cuerpo = await conector.descargar_jsonl(corrida.url);
			vinculados += await vincular_skus(store, cuenta_id, cuerpo);
			await store.update(MASIVO, id, { estado: 'lista', error: null });
		} catch (err) {
			await store.update(MASIVO, id, {
				estado: 'error',
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return { vinculados, pendientes };
}
