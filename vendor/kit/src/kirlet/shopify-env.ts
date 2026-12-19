/**
 * App de Shopify del cliente: client id y client secret solo salen del
 * entorno del contenedor del conector. No hay broker ni fila donde guardarlos.
 */

export const SHOPIFY_API_VERSION = "2026-10";
export const SHOPIFY_CLIENT_ID_ENV = "SHOPIFY_CLIENT_ID";
export const SHOPIFY_CLIENT_SECRET_ENV = "SHOPIFY_CLIENT_SECRET";
export const SHOPIFY_REDIRECT_URI_ENV = "SHOPIFY_REDIRECT_URI";
export const SHOPIFY_SCOPES_ENV = "SHOPIFY_SCOPES";

export const SHOPIFY_SCOPES_DEFAULT = [
  "read_products",
  "write_products",
  "read_inventory",
  "write_inventory",
  "read_locations",
  "read_orders",
  "write_orders",
  "read_fulfillments",
  "write_fulfillments",
  "read_merchant_managed_fulfillment_orders",
  "write_merchant_managed_fulfillment_orders",
].join(",");

export type ShopifyAppEnv = {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  scopes: string;
};

export type ShopifyFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

const SUBDOMINIO = /^[a-z0-9][a-z0-9-]*$/;

export class ShopifyShopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyShopError";
  }
}

/** Admin API: solo `*.myshopify.com`. Un dominio ajeno (broker, tienda propia) no pasa. */
export function normalizar_shop(input: string): string {
  let raw = String(input ?? "")
    .trim()
    .toLowerCase();
  raw = raw.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
  if (!raw) throw new ShopifyShopError("El dominio de la tienda está vacío.");
  if (raw.endsWith(".myshopify.com")) {
    const sub = raw.slice(0, -".myshopify.com".length);
    if (!SUBDOMINIO.test(sub)) throw new ShopifyShopError("El subdominio de Shopify no es válido.");
    return `${sub}.myshopify.com`;
  }
  if (raw.includes(".")) {
    throw new ShopifyShopError("La Admin API solo habla con un dominio *.myshopify.com.");
  }
  if (!SUBDOMINIO.test(raw)) throw new ShopifyShopError("El subdominio de Shopify no es válido.");
  return `${raw}.myshopify.com`;
}

export class ShopifyConfigError extends Error {
  readonly variable: string;

  constructor(variable: string) {
    super(
      `Falta ${variable} en el entorno del conector (la app del cliente no se guarda en la base ni en el código).`,
    );
    this.name = "ShopifyConfigError";
    this.variable = variable;
  }
}

export function shopify_app_env(env: Record<string, string | undefined>): ShopifyAppEnv {
  const client_id = String(env[SHOPIFY_CLIENT_ID_ENV] ?? "").trim();
  const client_secret = String(env[SHOPIFY_CLIENT_SECRET_ENV] ?? "").trim();
  const redirect_uri = String(env[SHOPIFY_REDIRECT_URI_ENV] ?? "").trim();
  if (!client_id) throw new ShopifyConfigError(SHOPIFY_CLIENT_ID_ENV);
  if (!client_secret) throw new ShopifyConfigError(SHOPIFY_CLIENT_SECRET_ENV);
  if (!redirect_uri) throw new ShopifyConfigError(SHOPIFY_REDIRECT_URI_ENV);
  let parsed: URL;
  try {
    parsed = new URL(redirect_uri);
  } catch {
    throw new ShopifyConfigError(SHOPIFY_REDIRECT_URI_ENV);
  }
  if (parsed.protocol !== "https:") throw new ShopifyConfigError(SHOPIFY_REDIRECT_URI_ENV);
  const scopes = String(env[SHOPIFY_SCOPES_ENV] ?? "").trim() || SHOPIFY_SCOPES_DEFAULT;
  return { client_id, client_secret, redirect_uri, scopes };
}
