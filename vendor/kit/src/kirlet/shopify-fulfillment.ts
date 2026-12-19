/**
 * fulfillmentCreate y refundCreate. Los llama el outbox, no el webhook.
 */
import { errores_usuario, shopify_graphql, ShopifyApiError, type ShopifyFetch } from "./shopify-graphql.js";
import { gid_orden } from "./shopify-orders.js";

export const QUERY_FULFILLMENT_ORDERS = `query OrdenesDeEntrega($id: ID!) {
  order(id: $id) {
    fulfillmentOrders(first: 20) { nodes { id status } }
  }
}`;

export const MUTACION_FULFILLMENT = `mutation CrearEntrega($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) {
    fulfillment { id status }
    userErrors { field message }
  }
}`;

export const MUTACION_REEMBOLSO = `mutation CrearReembolso($input: RefundInput!) {
  refundCreate(input: $input) {
    refund { id }
    userErrors { field message }
  }
}`;

export const MUTACION_FACTURA = `mutation Factura($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { id }
    userErrors { field message }
  }
}`;

type FulfillmentOrdersData = {
  order?: { fulfillmentOrders?: { nodes?: Array<{ id?: string; status?: string }> } } | null;
};

function exigir_ok(nodo: unknown, codigo: string): void {
  const errores = errores_usuario(nodo);
  if (errores.length) throw new ShopifyApiError(codigo, errores.map((error) => error.message).join("; "));
}

export async function crear_entrega(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
  external_order_id: string;
  guia?: string;
}): Promise<{ ok: true; rate: number | null }> {
  const orden = await shopify_graphql<FulfillmentOrdersData>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: QUERY_FULFILLMENT_ORDERS,
    variables: { id: gid_orden(opts.external_order_id) },
  });
  const nodos = orden.data.order?.fulfillmentOrders?.nodes ?? [];
  const abierta = nodos.find((nodo) => nodo.status === "OPEN" || nodo.status === "IN_PROGRESS") ?? nodos[0];
  if (!abierta?.id) throw new ShopifyApiError("sin_entrega", "El pedido no tiene una orden de entrega.");
  const fulfillment: Record<string, unknown> = {
    notifyCustomer: false,
    lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: abierta.id }],
  };
  if (opts.guia?.trim()) fulfillment.trackingInfo = { number: opts.guia.trim() };
  const creado = await shopify_graphql<{ fulfillmentCreate?: unknown }>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: MUTACION_FULFILLMENT,
    variables: { fulfillment },
  });
  exigir_ok(creado.data.fulfillmentCreate, "entrega");
  return { ok: true, rate: creado.rate ?? orden.rate };
}

export type LineaReembolso = { line_item_id: string; cantidad: number };

export async function crear_reembolso(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
  external_order_id: string;
  lineas: LineaReembolso[];
}): Promise<{ ok: true; rate: number | null }> {
  if (!opts.lineas.length) throw new ShopifyApiError("reembolso", "El reembolso no trae líneas.");
  const resultado = await shopify_graphql<{ refundCreate?: unknown }>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: MUTACION_REEMBOLSO,
    variables: {
      input: {
        orderId: gid_orden(opts.external_order_id),
        notify: false,
        refundLineItems: opts.lineas.map((linea) => ({
          lineItemId: linea.line_item_id,
          quantity: Math.max(1, Math.floor(linea.cantidad)),
          restockType: "CANCEL",
        })),
      },
    },
  });
  exigir_ok(resultado.data.refundCreate, "reembolso");
  return { ok: true, rate: resultado.rate };
}

export async function adjuntar_factura(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
  external_order_id: string;
  pdf_ref: string;
  xml_ref: string;
}): Promise<{ ok: true; rate: number | null }> {
  const ownerId = gid_orden(opts.external_order_id);
  const resultado = await shopify_graphql<{ metafieldsSet?: unknown }>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: MUTACION_FACTURA,
    variables: {
      metafields: [
        { ownerId, namespace: "imperium", key: "cfdi_pdf", type: "single_line_text_field", value: opts.pdf_ref },
        { ownerId, namespace: "imperium", key: "cfdi_xml", type: "single_line_text_field", value: opts.xml_ref },
      ],
    },
  });
  exigir_ok(resultado.data.metafieldsSet, "factura");
  return { ok: true, rate: resultado.rate };
}
