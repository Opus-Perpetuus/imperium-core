import type { PedidoNormalizado, ProductoNormalizado } from "./connector-contract.js";

export const TOPICOS_ML = [
  "orders_v2",
  "items",
  "stock-locations",
  "shipments",
  "questions",
  "messages",
  "post_purchase",
  "fbm_stock_operations",
] as const;

export type TopicoMl = (typeof TOPICOS_ML)[number];

export const RETENCION_DIRECCION_DIAS = 90;
export const PDF_FACTURA_MAX = 1_000_000;

const TOPICOS = new Set<string>(TOPICOS_ML);

export type NotificacionMl = {
  _id?: string;
  resource: string;
  user_id: string;
  topic: string;
  application_id: string;
};

export type AtributoMl = { id?: string; value_name?: string };

export type VariacionMl = {
  id?: string | number;
  inventory_id?: string;
  seller_custom_field?: string;
  attributes?: AtributoMl[];
};

export type ItemMl = {
  id: string;
  seller_custom_field?: string;
  inventory_id?: string;
  user_product_id?: string;
  family_name?: string;
  price?: number;
  available_quantity?: number;
  tags?: string[];
  shipping?: { logistic_type?: string; tags?: string[] };
  attributes?: AtributoMl[];
  variations?: VariacionMl[];
};

export type ProductoLocal = {
  producto_id: string;
  codigo: string;
  gtin?: string;
};

export type VinculoMl = {
  external_id: string;
  producto_id: string;
  sku: string;
  gtin: string;
  inventory_id: string;
  user_product_id: string;
  family_name: string;
  logistica: string;
  origen: "auto_codigo" | "auto_gtin" | "sin_vincular";
};

export type DireccionPlana = {
  calle: string;
  numero: string;
  ciudad: string;
  cp: string;
};

export function notificacion_ml(body: unknown): NotificacionMl | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  const resource = texto(row.resource);
  const topic = texto(row.topic);
  const user_id = texto(row.user_id);
  const application_id = texto(row.application_id);
  if (!resource || !topic || !user_id || !application_id) return null;
  return {
    _id: texto(row._id) || undefined,
    resource,
    topic,
    user_id,
    application_id,
  };
}

export function topico_conocido(topic: string): topic is TopicoMl {
  return TOPICOS.has(topic);
}

export function precio_publicado_ml(lista: number, porcentaje: number): number {
  if (!Number.isFinite(lista) || lista <= 0) return 0;
  const pct = Number.isFinite(porcentaje) ? porcentaje : 0;
  return Math.max(0, Math.round(lista * (1 + pct / 100)));
}

export function modo_factura(comprador_pidio: boolean): "individual" | "global" {
  return comprador_pidio ? "individual" : "global";
}

export function direccion_vencida(cerrado_en: string, ahora: number, dias = RETENCION_DIRECCION_DIAS): boolean {
  const t = Date.parse(cerrado_en);
  if (!Number.isFinite(t)) return false;
  return ahora >= t + dias * 24 * 60 * 60 * 1000;
}

export function multiorigen_por_tags(tags: unknown): boolean {
  const lista = Array.isArray(tags) ? tags.map((tag) => texto(tag)) : [];
  return lista.includes("warehouse_management") || lista.includes("multiwarehouse");
}

function texto(value: unknown): string {
  return value == null ? "" : String(value).trim();
}

function atributo(attrs: AtributoMl[] | undefined, id: string): string {
  const fila = (attrs ?? []).find((attr) => texto(attr.id).toUpperCase() === id);
  return texto(fila?.value_name);
}

function sku_de(custom: string | undefined, attrs: AtributoMl[] | undefined): string {
  return texto(custom) || atributo(attrs, "SELLER_SKU");
}

function tags_de(item: ItemMl): string[] {
  return [...(item.tags ?? []), ...(item.shipping?.tags ?? [])].map((tag) => texto(tag));
}

function logistica_de(item: ItemMl): string {
  const tipo = texto(item.shipping?.logistic_type);
  const tags = tags_de(item);
  if (tipo === "fulfillment") {
    if (tags.includes("self_service_in") || tags.includes("flex")) return "full+flex";
    return "full";
  }
  if (tipo === "self_service") return "flex";
  return "me2";
}

export function inventarios_de_item(item: ItemMl): Array<{
  external_id: string;
  inventory_id: string;
  sku: string;
  logistica: string;
}> {
  const logistica = logistica_de(item);
  if (logistica !== "full" && logistica !== "full+flex") return [];
  return piezas_de(item).map((pieza) => ({
    external_id: pieza.external_id,
    inventory_id: texto(pieza.inventory_id),
    sku: sku_de(pieza.sku, pieza.attrs),
    logistica,
  }));
}

export function proponer_vinculos(items: ItemMl[], productos: ProductoLocal[]): {
  vinculados: VinculoMl[];
  sin_vincular: VinculoMl[];
} {
  const por_codigo = new Map<string, ProductoLocal>();
  const por_gtin = new Map<string, ProductoLocal>();
  for (const producto of productos) {
    const codigo = texto(producto.codigo).toLowerCase();
    const gtin = texto(producto.gtin).toLowerCase();
    if (codigo) por_codigo.set(codigo, producto);
    if (gtin) por_gtin.set(gtin, producto);
  }
  const vinculados: VinculoMl[] = [];
  const sin_vincular: VinculoMl[] = [];
  for (const item of items) {
    const piezas = piezas_de(item);
    for (const pieza of piezas) {
      const sku = sku_de(pieza.sku, pieza.attrs);
      const gtin = atributo(pieza.attrs, "GTIN") || atributo(item.attributes, "GTIN");
      const base: VinculoMl = {
        external_id: pieza.external_id,
        producto_id: "",
        sku,
        gtin,
        inventory_id: texto(pieza.inventory_id),
        user_product_id: texto(item.user_product_id),
        family_name: texto(item.family_name),
        logistica: logistica_de(item),
        origen: "sin_vincular",
      };
      const por_sku = sku ? por_codigo.get(sku.toLowerCase()) : undefined;
      const por_codigo_universal = gtin ? por_gtin.get(gtin.toLowerCase()) : undefined;
      const producto = por_sku ?? por_codigo_universal;
      if (!producto) {
        sin_vincular.push(base);
        continue;
      }
      vinculados.push({
        ...base,
        producto_id: producto.producto_id,
        origen: por_sku ? "auto_codigo" : "auto_gtin",
      });
    }
  }
  return { vinculados, sin_vincular };
}

function piezas_de(item: ItemMl): Array<{
  external_id: string;
  sku?: string;
  inventory_id?: string;
  attrs?: AtributoMl[];
}> {
  const variaciones = item.variations ?? [];
  if (!variaciones.length) {
    return [
      {
        external_id: texto(item.id),
        sku: item.seller_custom_field,
        inventory_id: item.inventory_id,
        attrs: item.attributes,
      },
    ];
  }
  return variaciones.map((variacion) => ({
    external_id: `${texto(item.id)}:${texto(variacion.id)}`,
    sku: variacion.seller_custom_field,
    inventory_id: variacion.inventory_id ?? item.inventory_id,
    attrs: [...(item.attributes ?? []), ...(variacion.attributes ?? [])],
  }));
}

export function cuerpo_publicacion(input: {
  family_name: string;
  category_id: string;
  precio: number;
  cantidad: number;
  sku: string;
  gtin?: string;
  atributos?: Record<string, string>;
}): Record<string, unknown> {
  const atributos: Array<{ id: string; value_name: string }> = [];
  const vistos = new Set<string>();
  const agregar = (id: string, value: string | undefined) => {
    const clave = id.toUpperCase();
    const valor = texto(value);
    if (!valor || vistos.has(clave)) return;
    vistos.add(clave);
    atributos.push({ id: clave, value_name: valor });
  };
  agregar("SELLER_SKU", input.sku);
  agregar("GTIN", input.gtin);
  for (const [id, value] of Object.entries(input.atributos ?? {})) agregar(id, value);
  return {
    family_name: texto(input.family_name),
    category_id: texto(input.category_id),
    price: Math.max(0, Math.round(Number(input.precio) || 0)),
    currency_id: "MXN",
    available_quantity: Math.max(0, Math.floor(Number(input.cantidad) || 0)),
    buying_mode: "buy_it_now",
    listing_type_id: "gold_special",
    condition: "new",
    attributes: atributos,
  };
}

export function cuerpo_desde_producto(producto: ProductoNormalizado, category_id: string): Record<string, unknown> {
  return cuerpo_publicacion({
    family_name: texto(producto.familia) || texto(producto.titulo),
    category_id,
    precio: producto.precio,
    cantidad: producto.cantidad,
    sku: producto.sku,
    gtin: producto.gtin,
    atributos: producto.atributos,
  });
}

type OrdenMl = {
  id?: string | number;
  status?: string;
  pack_id?: string | number | null;
  currency_id?: string;
  total_amount?: number;
  buyer?: { first_name?: string; last_name?: string; nickname?: string };
  shipping?: { id?: string | number };
  order_items?: Array<{
    item?: { id?: string; seller_sku?: string; seller_custom_field?: string };
    quantity?: number;
    unit_price?: number;
  }>;
  payments?: Array<{ marketplace_fee?: number; shipping_cost?: number }>;
};

type EnvioMl = {
  id?: string | number;
  status?: string;
  substatus?: string;
  mode?: string;
  logistic_type?: string;
  tags?: string[];
  receiver_address?: {
    street_name?: string;
    street_number?: string;
    zip_code?: string;
    city?: { name?: string };
  };
};

export function direccion_de_envio(envio: EnvioMl | null | undefined): DireccionPlana {
  const addr = envio?.receiver_address;
  return {
    calle: texto(addr?.street_name),
    numero: texto(addr?.street_number),
    ciudad: texto(addr?.city?.name),
    cp: texto(addr?.zip_code),
  };
}

export function normalizar_orden(orden: OrdenMl, envio?: EnvioMl | null): PedidoNormalizado {
  const direccion = direccion_de_envio(envio);
  const nombre = [orden.buyer?.first_name, orden.buyer?.last_name].filter(Boolean).join(" ").trim()
    || texto(orden.buyer?.nickname)
    || "Sin nombre";
  const comisiones = (orden.payments ?? []).reduce((sum, pago) => sum + Number(pago.marketplace_fee ?? 0), 0);
  const costo_envio = (orden.payments ?? []).reduce((sum, pago) => sum + Number(pago.shipping_cost ?? 0), 0);
  const lineas = (orden.order_items ?? []).map((linea, index) => ({
    external_line_id: `${texto(orden.id) || "orden"}-${index + 1}`,
    external_id: texto(linea.item?.id),
    sku: texto(linea.item?.seller_sku) || texto(linea.item?.seller_custom_field),
    cantidad: Number(linea.quantity ?? 0),
    precio: Number(linea.unit_price ?? 0),
  }));
  return {
    external_order_id: texto(orden.id),
    pack_id: orden.pack_id == null ? undefined : texto(orden.pack_id) || undefined,
    estado_canal: texto(orden.status),
    estado: estado_orden(texto(orden.status), envio),
    comprador_min: {
      nombre,
      ciudad: direccion.ciudad || "Sin ciudad",
      cp: direccion.cp || "00000",
    },
    moneda: texto(orden.currency_id) || "MXN",
    total: Number(orden.total_amount ?? 0),
    comisiones: comisiones || undefined,
    costo_envio: costo_envio || undefined,
    logistica: modo_etiqueta(envio ?? {}).modo,
    lineas,
  };
}

function estado_orden(status: string, envio?: EnvioMl | null): string {
  if (texto(envio?.status) === "delivered") return "entregado";
  if (texto(envio?.status) === "shipped") return "enviado";
  if (status === "paid" || status === "partially_paid") return "pagado";
  if (status === "cancelled" || status === "invalid") return "cancelado";
  return "pendiente_pago";
}

export type ModoEnvio = "me2" | "flex" | "full" | "otro";

export function modo_etiqueta(envio: {
  mode?: string;
  logistic_type?: string;
  status?: string;
  substatus?: string;
  tags?: string[];
}): { modo: ModoEnvio; imprime: boolean } {
  const tags = (envio.tags ?? []).map((tag) => texto(tag));
  const logistic = texto(envio.logistic_type);
  if (logistic === "fulfillment") return { modo: "full", imprime: false };
  if (logistic === "self_service" || tags.includes("flex")) return { modo: "flex", imprime: false };
  const me2 = texto(envio.mode) === "me2" || logistic === "drop_off" || logistic === "cross_docking" || logistic === "xd_drop_off";
  const imprime = me2 && texto(envio.status) === "ready_to_ship" && texto(envio.substatus) === "ready_to_print";
  return { modo: me2 ? "me2" : "otro", imprime };
}

export function estado_por_reclamo(tipo: string, status: string): "cancelado" | "devuelto" | "en_reclamo" {
  if (tipo === "cancel_purchase") return "cancelado";
  if (tipo === "return") return texto(status) === "closed" ? "devuelto" : "en_reclamo";
  return "en_reclamo";
}

export function aplicar_cantidad(
  locations: Array<{ store_id?: string; network_node_id?: string; type?: string; quantity?: number }>,
  cantidad: number,
): Array<{ store_id: string; network_node_id: string; quantity: number }> {
  const propias = locations.filter((loc) => texto(loc.type) !== "meli_facility");
  if (!propias.length) {
    throw new Error("El stock de Full no se escribe por API.");
  }
  const total = Math.max(0, Math.floor(cantidad));
  return propias.map((loc, index) => ({
    store_id: texto(loc.store_id),
    network_node_id: texto(loc.network_node_id),
    quantity: index === 0 ? total : 0,
  }));
}
