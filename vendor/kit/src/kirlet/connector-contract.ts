/**
 * Contrato de conector (§3.5). El hub llama estas operaciones con
 * `call_subject`; cada una cabe en el corte de 12 s.
 */

export const RUTAS_CONECTOR = {
  capabilities: "GET /connector/capabilities",
  start_oauth: "POST /connector/accounts/:id/start-oauth",
  health: "GET /connector/accounts/:id/health",
  import_listings: "POST /connector/accounts/:id/import-listings",
  push_stock: "POST /connector/push-stock",
  push_price: "POST /connector/push-price",
  publish: "POST /connector/publish",
  fetch_order: "POST /connector/fetch-order",
  ship: "POST /connector/ship",
  invoice: "POST /connector/invoice",
} as const;

/** Una app de la tienda por cliente: el tenant registra la suya. Sin broker. */
export const OAUTH_CANAL = "app_por_cliente" as const;

export type CapacidadesConector = {
  multi_account: boolean;
  variants: boolean;
  multi_location: boolean;
  webhooks: boolean;
  fulfillment_types: string[];
  invoices: boolean;
  messages: boolean;
};

export type CompradorMinimo = {
  nombre: string;
  ciudad: string;
  cp: string;
};

export type LineaNormalizada = {
  external_line_id: string;
  external_id?: string;
  sku?: string;
  cantidad: number;
  precio: number;
};

export type PedidoNormalizado = {
  external_order_id: string;
  pack_id?: string;
  estado_canal: string;
  estado: string;
  comprador_min: CompradorMinimo;
  moneda: string;
  total: number;
  comisiones?: number;
  costo_envio?: number;
  logistica?: string;
  lineas: LineaNormalizada[];
};

export type ProductoNormalizado = {
  producto_id: string;
  sku: string;
  titulo: string;
  precio: number;
  cantidad: number;
  familia?: string;
  gtin?: string;
  atributos?: Record<string, string>;
};

export type ItemStock = {
  publicacion: string;
  cantidad: number;
  version?: string | number | null;
};

export type ItemPrecio = {
  publicacion: string;
  precio: number;
};

export type ResultadoPush = {
  ok: boolean;
  /** La misma `idempotency_key` ya se había aplicado. */
  repetido?: boolean;
};

export type ConectorCanal = {
  capabilities(): Promise<CapacidadesConector> | CapacidadesConector;
  start_oauth(cuenta_id: string): Promise<{ authorize_url: string }>;
  health(cuenta_id: string): Promise<{
    token_ok: boolean;
    expira_en: string | null;
    webhooks_ok: boolean;
    rate: number | null;
  }>;
  import_listings(cuenta_id: string): Promise<{ job_id: string }>;
  push_stock(input: {
    cuenta: string;
    items: ItemStock[];
    idempotency_key?: string;
  }): Promise<ResultadoPush>;
  push_price(input: {
    cuenta: string;
    items: ItemPrecio[];
    idempotency_key?: string;
  }): Promise<ResultadoPush>;
  publish(input: { cuenta: string; producto: ProductoNormalizado }): Promise<{
    ok: boolean;
    external_id: string;
  }>;
  fetch_order(input: { cuenta: string; external_order_id: string }): Promise<PedidoNormalizado>;
  ship(input: { cuenta: string; pedido: string; guia?: string; etiqueta?: string }): Promise<{
    ok: boolean;
  }>;
  invoice(input: {
    cuenta: string;
    pedido: string;
    pdf_ref: string;
    xml_ref: string;
  }): Promise<{ ok: boolean }>;
};
