/**
 * Cuerpos y lecturas de SP-API para el marketplace MX, región NA.
 * El `fetch` lo inyecta el conector: aquí no hay red.
 */
import { createHash, createHmac } from "node:crypto";
import type { PedidoNormalizado, ProductoNormalizado } from "./connector-contract.js";
import { AmazonCanalError } from "./amazon-lwa.js";
import { MARKETPLACE_AMAZON_MX } from "./amazon-schema.js";

export const ORDERS_INCLUDED = "FULFILLMENT,PROCEEDS,PACKAGES,TAX";
export const ORDERS_INCLUDED_SIN_TAX = "FULFILLMENT,PROCEEDS,PACKAGES";
export const AVISOS_SQS = [
  "ORDER_CHANGE",
  "LISTINGS_ITEM_STATUS_CHANGE",
  "FBA_INVENTORY_AVAILABILITY_CHANGES",
] as const;

/** Lista de la cuenta más el % del canal, redondeado a pesos. Misma fórmula que el hub. */
export function precio_publicado_mxn(lista: number, porcentaje: number): number {
  if (!Number.isFinite(lista) || lista <= 0) return 0;
  const pct = Number.isFinite(porcentaje) ? porcentaje : 0;
  return Math.max(0, Math.round(lista * (1 + pct / 100)));
}

export function parche_stock(cantidad: number): Record<string, unknown> {
  return {
    productType: "PRODUCT",
    patches: [
      {
        op: "merge",
        path: "/attributes/fulfillment_availability",
        value: [{ fulfillment_channel_code: "DEFAULT", quantity: cantidad }],
      },
    ],
  };
}

export function parche_precio(precio: number, marketplace_id = MARKETPLACE_AMAZON_MX): Record<string, unknown> {
  return {
    productType: "PRODUCT",
    patches: [
      {
        op: "merge",
        path: "/attributes/purchasable_offer",
        value: [
          {
            currency: "MXN",
            audience: "ALL",
            marketplace_id,
            our_price: [{ schedule: [{ value_with_tax: precio }] }],
          },
        ],
      },
    ],
  };
}

export function tema_variacion(atributos: Record<string, string> | undefined): "" | "SIZE" | "COLOR" | "SIZE/COLOR" {
  const talla = atributos?.talla || atributos?.size;
  const color = atributos?.color;
  if (talla && color) return "SIZE/COLOR";
  if (talla) return "SIZE";
  if (color) return "COLOR";
  return "";
}

export function sku_padre(producto: ProductoNormalizado): string {
  const familia = String(producto.familia ?? "").trim();
  return `PARENT-${familia || producto.sku}`;
}

export function cuerpo_listing(
  producto: ProductoNormalizado,
  parent: boolean,
  marketplace_id = MARKETPLACE_AMAZON_MX,
): Record<string, unknown> {
  const tema = tema_variacion(producto.atributos);
  const attributes: Record<string, unknown> = {
    item_name: [{ value: producto.titulo, marketplace_id }],
    fulfillment_availability: [
      { fulfillment_channel_code: "DEFAULT", quantity: parent ? 0 : producto.cantidad },
    ],
  };
  if (!parent) {
    attributes.purchasable_offer = [
      {
        currency: "MXN",
        audience: "ALL",
        marketplace_id,
        our_price: [{ schedule: [{ value_with_tax: producto.precio }] }],
      },
    ];
  }
  if (tema) {
    attributes.variation_theme = [{ name: tema }];
    attributes.parentage_level = [{ value: parent ? "parent" : "child" }];
    const talla = producto.atributos?.talla || producto.atributos?.size;
    const color = producto.atributos?.color;
    if (talla) attributes.size = [{ value: talla }];
    if (color) attributes.color = [{ value: color }];
    if (!parent) {
      attributes.child_parent_sku_relationship = [
        { child_relationship_type: "variation", parent_sku: sku_padre(producto) },
      ];
    }
  }
  return { productType: "PRODUCT", requirements: "LISTING", attributes };
}

export function url_listings(host: string, seller_id: string, sku: string, marketplace_id = MARKETPLACE_AMAZON_MX): string {
  const base = host.replace(/\/$/, "");
  return `${base}/listings/2021-08-01/items/${encodeURIComponent(seller_id)}/${encodeURIComponent(sku)}?marketplaceIds=${encodeURIComponent(marketplace_id)}`;
}

export function url_pedido(host: string, order_id: string, included: string): string {
  const base = host.replace(/\/$/, "");
  const url = new URL(`${base}/orders/2026-01-01/orders/${encodeURIComponent(order_id)}`);
  url.searchParams.set("includedData", included);
  return url.toString();
}

export function url_busqueda_pedidos(
  host: string,
  filtro: { createdAfter?: string; lastUpdatedAfter?: string; paginationToken?: string },
  marketplace_id = MARKETPLACE_AMAZON_MX,
): string {
  const created = filtro.createdAfter?.trim() ?? "";
  const updated = filtro.lastUpdatedAfter?.trim() ?? "";
  if (Boolean(created) === Boolean(updated)) {
    throw new AmazonCanalError(
      "orders",
      "searchOrders lleva exactamente uno de createdAfter o lastUpdatedAfter.",
    );
  }
  const url = new URL(`${host.replace(/\/$/, "")}/orders/2026-01-01/orders`);
  url.searchParams.set("marketplaceIds", marketplace_id);
  if (created) url.searchParams.set("createdAfter", created);
  if (updated) url.searchParams.set("lastUpdatedAfter", updated);
  if (filtro.paginationToken) url.searchParams.set("paginationToken", filtro.paginationToken);
  return url.toString();
}

export function url_confirmacion_envio(host: string, order_id: string): string {
  return `${host.replace(/\/$/, "")}/orders/v0/orders/${encodeURIComponent(order_id)}/shipmentConfirmation`;
}

export function cuerpo_confirmacion_envio(opts: {
  marketplace_id?: string;
  guia: string;
  ship_date: string;
  items: Array<{ orderItemId: string; quantity: number }>;
}): Record<string, unknown> {
  return {
    marketplaceId: opts.marketplace_id ?? MARKETPLACE_AMAZON_MX,
    packageDetail: {
      packageReferenceId: "1",
      carrierCode: "Other",
      carrierName: "Otro",
      trackingNumber: opts.guia,
      shipDate: opts.ship_date,
      orderItems: opts.items.map((item) => ({
        orderItemId: item.orderItemId,
        quantity: item.quantity,
      })),
    },
  };
}

export function url_inventario_fba(host: string, marketplace_id = MARKETPLACE_AMAZON_MX): string {
  const url = new URL(`${host.replace(/\/$/, "")}/fba/inventory/v1/summaries`);
  url.searchParams.set("details", "true");
  url.searchParams.set("granularityType", "Marketplace");
  url.searchParams.set("granularityId", marketplace_id);
  url.searchParams.set("marketplaceIds", marketplace_id);
  return url.toString();
}

export function url_finanzas(host: string, posted_after: string, marketplace_id = MARKETPLACE_AMAZON_MX): string {
  const url = new URL(`${host.replace(/\/$/, "")}/finances/2024-06-19/transactions`);
  url.searchParams.set("postedAfter", posted_after);
  url.searchParams.set("marketplaceId", marketplace_id);
  return url.toString();
}

function numero(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    if ("currencyAmount" in row) return numero(row.currencyAmount);
    if ("amount" in row) return numero(row.amount);
  }
  return 0;
}

function texto(value: unknown): string {
  return value == null ? "" : String(value).trim();
}

export type PedidoAmazon = PedidoNormalizado & {
  facturacion: "individual" | "global";
};

function estado_de(status: string): string {
  switch (status.toUpperCase()) {
    case "PENDING":
    case "PENDING_AVAILABILITY":
      return "pendiente_pago";
    case "UNSHIPPED":
    case "INVOICE_UNCONFIRMED":
      return "pagado";
    case "PARTIALLY_SHIPPED":
      return "por_surtir";
    case "SHIPPED":
      return "enviado";
    case "CANCELLED":
    case "CANCELED":
    case "UNFULFILLABLE":
      return "cancelado";
    default:
      return "pagado";
  }
}

function como_orden(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};
  const row = payload as Record<string, unknown>;
  const order = row.order ?? row.payload;
  if (order && typeof order === "object") return order as Record<string, unknown>;
  return row;
}

function comisiones_de(order: Record<string, unknown>): number {
  const proceeds = order.proceeds;
  if (!proceeds || typeof proceeds !== "object") return 0;
  const fees = (proceeds as Record<string, unknown>).fees;
  if (!Array.isArray(fees)) return 0;
  return fees.reduce((sum, fee) => {
    if (!fee || typeof fee !== "object") return sum;
    const tipo = texto((fee as Record<string, unknown>).type);
    if (!/fee|commission/i.test(tipo)) return sum;
    return sum + Math.abs(numero((fee as Record<string, unknown>).amount));
  }, 0);
}

export function mapear_pedido(payload: unknown, external_order_id: string): PedidoAmazon {
  const order = como_orden(payload);
  const buyer = (order.buyer ?? {}) as Record<string, unknown>;
  const recipient = (order.recipient ?? {}) as Record<string, unknown>;
  const address = (recipient.deliveryAddress ?? {}) as Record<string, unknown>;
  const fulfillment = (order.fulfillment ?? {}) as Record<string, unknown>;
  const tax = (order.tax ?? {}) as Record<string, unknown>;
  const invoicing = (tax.taxInvoicing ?? {}) as Record<string, unknown>;
  const total = order.orderTotal ?? order.order_total;
  const items = (order.orderItems ?? order.items ?? []) as unknown[];
  const lineas = items
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const row = item as Record<string, unknown>;
      return {
        external_line_id: texto(row.orderItemId || row.external_line_id),
        sku: texto(row.sellerSku || row.sku),
        cantidad: numero(row.quantityOrdered ?? row.cantidad) || 0,
        precio: numero(row.unitPrice ?? row.itemPrice ?? row.precio),
      };
    })
    .filter((linea) => linea.external_line_id);
  const fulfilled = texto(fulfillment.fulfilledBy).toUpperCase();
  const status = texto(order.orderStatus || order.order_status);
  const preferencia = texto(invoicing.buyerInvoicePreference).toUpperCase();
  const comisiones = comisiones_de(order);
  return {
    external_order_id: texto(order.orderId || order.amazonOrderId) || external_order_id,
    estado_canal: status,
    estado: estado_de(status),
    comprador_min: {
      nombre: texto(buyer.buyerName),
      ciudad: texto(address.city),
      cp: texto(address.postalCode || address.postal_code),
    },
    moneda: texto((total as Record<string, unknown> | undefined)?.currencyCode) || "MXN",
    total: numero(total),
    comisiones: comisiones || undefined,
    logistica: fulfilled === "AMAZON" ? "fba" : "mfn",
    facturacion: preferencia === "INDIVIDUAL" ? "individual" : "global",
    lineas,
  };
}

export type ResumenFba = { sku: string; fulfillable: number };

export function parsear_inventario_fba(payload: unknown): ResumenFba[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  const payload_node = (root.payload ?? root) as Record<string, unknown>;
  const rows = (payload_node.inventorySummaries ?? root.inventorySummaries ?? []) as unknown[];
  const out: ResumenFba[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const details = (item.inventoryDetails ?? {}) as Record<string, unknown>;
    const sku = texto(item.sellerSku);
    if (!sku) continue;
    const fulfillable = Number(details.fulfillableQuantity ?? item.fulfillableQuantity ?? 0);
    out.push({ sku, fulfillable: Number.isFinite(fulfillable) ? fulfillable : 0 });
  }
  return out;
}

export type TransaccionFinanzas = {
  transaction_id: string;
  settlement_id: string;
  order_id: string;
  tipo: string;
  estado: string;
  moneda: string;
  total: number;
  comisiones: number;
  posted_en: string;
};

function id_relacionado(row: Record<string, unknown>, nombre: string): string {
  const related = row.relatedIdentifiers;
  if (!Array.isArray(related)) return "";
  for (const item of related) {
    if (!item || typeof item !== "object") continue;
    const rel = item as Record<string, unknown>;
    if (texto(rel.relatedIdentifierName) === nombre) return texto(rel.relatedIdentifierValue);
  }
  return "";
}

export function parsear_transacciones(payload: unknown): TransaccionFinanzas[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  const rows = (root.transactions ?? (root.payload as Record<string, unknown> | undefined)?.transactions ?? []) as unknown[];
  const out: TransaccionFinanzas[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const total = (item.totalAmount ?? {}) as Record<string, unknown>;
    let comisiones = 0;
    const breakdowns = item.breakdowns;
    if (Array.isArray(breakdowns)) {
      for (const part of breakdowns) {
        if (!part || typeof part !== "object") continue;
        const tipo = texto((part as Record<string, unknown>).breakdownType);
        if (!/fee|commission/i.test(tipo)) continue;
        const amount = (part as Record<string, unknown>).breakdownAmount;
        comisiones += Math.abs(numero(amount));
      }
    }
    out.push({
      transaction_id: texto(item.transactionId),
      settlement_id: id_relacionado(item, "SETTLEMENT_ID"),
      order_id: id_relacionado(item, "ORDER_ID"),
      tipo: texto(item.transactionType),
      estado: texto(item.transactionStatus),
      moneda: texto(total.currencyCode) || "MXN",
      total: numero(total.currencyAmount),
      comisiones,
      posted_en: texto(item.postedDate),
    });
  }
  return out.filter((row) => row.transaction_id);
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function hash_hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function encode_rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function firmar_sigv4(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  access_key: string;
  secret_key: string;
  region: string;
  service: string;
  amz_date: string;
}): { authorization: string; signed_headers: Record<string, string> } {
  const url = new URL(opts.url);
  const amz_date = opts.amz_date;
  const date_stamp = amz_date.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(opts.headers ?? {})) {
    headers[key.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  }
  headers.host = url.host;
  headers["x-amz-date"] = amz_date;
  const names = Object.keys(headers).sort();
  const canonical_headers = names.map((name) => `${name}:${headers[name]}\n`).join("");
  const signed = names.join(";");
  const pairs: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => pairs.push([key, value]));
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const canonical_query = pairs.map(([key, value]) => `${encode_rfc3986(key)}=${encode_rfc3986(value)}`).join("&");
  const canonical_uri = url.pathname
    .split("/")
    .map((part) => encode_rfc3986(decodeURIComponent(part)))
    .join("/");
  const payload_hash = hash_hex(opts.body ?? "");
  const canonical = [
    opts.method.toUpperCase(),
    canonical_uri || "/",
    canonical_query,
    canonical_headers,
    signed,
    payload_hash,
  ].join("\n");
  const scope = `${date_stamp}/${opts.region}/${opts.service}/aws4_request`;
  const string_to_sign = ["AWS4-HMAC-SHA256", amz_date, scope, hash_hex(canonical)].join("\n");
  const k_date = hmac(`AWS4${opts.secret_key}`, date_stamp);
  const k_region = hmac(k_date, opts.region);
  const k_service = hmac(k_region, opts.service);
  const k_signing = hmac(k_service, "aws4_request");
  const signature = createHmac("sha256", k_signing).update(string_to_sign, "utf8").digest("hex");
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${opts.access_key}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return {
    authorization,
    signed_headers: { host: headers.host, "x-amz-date": amz_date, Authorization: authorization },
  };
}
