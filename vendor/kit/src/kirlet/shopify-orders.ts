/**
 * Pedido de Shopify → pedido normalizado del contrato. La calle no entra en
 * `comprador_min`: se devuelve aparte para cifrarla antes de guardarla.
 */
import type { PedidoNormalizado } from "./connector-contract.js";
import { shopify_graphql, ShopifyApiError, type ShopifyFetch } from "./shopify-graphql.js";

export type PedidoShopify = PedidoNormalizado & {
  direccion_plana: string | null;
  pide_factura: boolean;
  cliente_id: string | null;
};

type Atributo = { key?: string; value?: string };
type LineaShopify = {
  id?: string;
  sku?: string;
  quantity?: number;
  originalUnitPriceSet?: { shopMoney?: { amount?: string } };
};
type OrdenShopify = {
  id?: string;
  name?: string;
  displayFinancialStatus?: string;
  displayFulfillmentStatus?: string;
  cancelledAt?: string | null;
  currencyCode?: string;
  currentTotalPriceSet?: { shopMoney?: { amount?: string; currencyCode?: string } };
  totalShippingPriceSet?: { shopMoney?: { amount?: string } };
  shippingAddress?: { name?: string; city?: string; zip?: string; address1?: string; address2?: string } | null;
  customer?: { id?: string; displayName?: string } | null;
  customAttributes?: Atributo[];
  lineItems?: { nodes?: LineaShopify[] };
};

export const QUERY_ORDEN = `query Orden($id: ID!) {
  order(id: $id) {
    id
    name
    displayFinancialStatus
    displayFulfillmentStatus
    cancelledAt
    currencyCode
    currentTotalPriceSet { shopMoney { amount currencyCode } }
    totalShippingPriceSet { shopMoney { amount } }
    shippingAddress { name city zip address1 address2 }
    customer { id displayName }
    customAttributes { key value }
    lineItems(first: 50) {
      nodes { id sku quantity originalUnitPriceSet { shopMoney { amount } } }
    }
  }
}`;

export function gid_orden(external_order_id: string): string {
  const id = String(external_order_id ?? "").trim();
  if (!id) throw new ShopifyApiError("orden", "Falta el id del pedido.");
  if (id.startsWith("gid://")) return id;
  return `gid://shopify/Order/${id}`;
}

export function estado_pedido_shopify(orden: OrdenShopify): { estado: string; estado_canal: string } {
  if (orden.cancelledAt) return { estado: "cancelado", estado_canal: "cancelled" };
  const financiero = String(orden.displayFinancialStatus ?? "").toUpperCase();
  const entrega = String(orden.displayFulfillmentStatus ?? "").toUpperCase();
  if (financiero === "REFUNDED" || financiero === "PARTIALLY_REFUNDED") {
    return { estado: "devuelto", estado_canal: financiero.toLowerCase() };
  }
  if (entrega === "FULFILLED") return { estado: "enviado", estado_canal: "fulfilled" };
  if (financiero === "PAID") return { estado: "pagado", estado_canal: "paid" };
  return { estado: "pendiente_pago", estado_canal: financiero.toLowerCase() || "pending" };
}

export function pide_factura_shopify(orden: OrdenShopify): boolean {
  for (const atributo of orden.customAttributes ?? []) {
    if (String(atributo.key ?? "").toLowerCase() !== "factura") continue;
    if (/^(1|si|sí|true|yes)$/i.test(String(atributo.value ?? "").trim())) return true;
  }
  return false;
}

export function modo_facturacion_shopify(pide_factura: boolean): "individual" | "global" {
  return pide_factura ? "individual" : "global";
}

function dinero(amount: string | undefined): number {
  const valor = Number(amount ?? "0");
  return Number.isFinite(valor) ? valor : 0;
}

export function normalizar_pedido_shopify(orden: OrdenShopify, external_order_id: string): PedidoShopify {
  const gid = String(orden.id ?? "");
  const pedido = external_order_id.trim();
  if (gid && !gid.endsWith(`/${pedido}`) && gid !== pedido && !String(orden.name ?? "").includes(pedido)) {
    throw new ShopifyApiError("orden_distinta", "Shopify devolvió un pedido distinto al solicitado.");
  }
  const direccion = orden.shippingAddress;
  const nombre = String(direccion?.name || orden.customer?.displayName || "").trim();
  const ciudad = String(direccion?.city ?? "").trim();
  const cp = String(direccion?.zip ?? "").trim();
  if (!nombre || !ciudad || !cp) {
    throw new ShopifyApiError("comprador", "El pedido no trae nombre, ciudad y código postal.");
  }
  const lineas = (orden.lineItems?.nodes ?? []).map((linea, indice) => ({
    external_line_id: String(linea.id ?? `${pedido}-${indice + 1}`),
    sku: linea.sku ? String(linea.sku) : undefined,
    cantidad: Number(linea.quantity ?? 0),
    precio: dinero(linea.originalUnitPriceSet?.shopMoney?.amount),
  }));
  if (!lineas.length || lineas.some((linea) => !linea.external_line_id || linea.cantidad <= 0)) {
    throw new ShopifyApiError("lineas", "El pedido no trae líneas con cantidad.");
  }
  const { estado, estado_canal } = estado_pedido_shopify(orden);
  const calle = [direccion?.address1, direccion?.address2].map((parte) => String(parte ?? "").trim()).filter(Boolean);
  return {
    external_order_id: pedido,
    estado,
    estado_canal,
    comprador_min: { nombre, ciudad, cp },
    moneda: String(orden.currentTotalPriceSet?.shopMoney?.currencyCode || orden.currencyCode || "MXN"),
    total: dinero(orden.currentTotalPriceSet?.shopMoney?.amount),
    costo_envio: dinero(orden.totalShippingPriceSet?.shopMoney?.amount),
    logistica: "shopify",
    lineas,
    direccion_plana: calle.length ? calle.join(", ") : null,
    pide_factura: pide_factura_shopify(orden),
    cliente_id: orden.customer?.id ? String(orden.customer.id) : null,
  };
}

type OrdenData = { order?: OrdenShopify | null };

export async function leer_orden(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
  external_order_id: string;
}): Promise<{ pedido: PedidoShopify; rate: number | null }> {
  const resultado = await shopify_graphql<OrdenData>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: QUERY_ORDEN,
    variables: { id: gid_orden(opts.external_order_id) },
  });
  if (!resultado.data.order) throw new ShopifyApiError("sin_orden", "Shopify no tiene ese pedido.");
  return { pedido: normalizar_pedido_shopify(resultado.data.order, opts.external_order_id), rate: resultado.rate };
}
