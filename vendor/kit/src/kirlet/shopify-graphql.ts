/**
 * Cliente de Admin GraphQL 2026-10. `fetch` se inyecta: los specs no salen a la red.
 */
import { normalizar_shop, SHOPIFY_API_VERSION, type ShopifyFetch } from "./shopify-env.js";

export type { ShopifyFetch };

export class ShopifyApiError extends Error {
  readonly codigo: string;

  constructor(codigo: string, message: string) {
    super(message);
    this.name = "ShopifyApiError";
    this.codigo = codigo;
  }
}

export type ErrorUsuario = { code?: string; message: string; field?: unknown };

export type ResultadoGraphql<T> = {
  data: T;
  rate: number | null;
  status: number;
};

export function url_graphql(shop: string, version = SHOPIFY_API_VERSION): string {
  return `https://${normalizar_shop(shop)}/admin/api/${version}/graphql.json`;
}

export function errores_usuario(nodo: unknown): ErrorUsuario[] {
  if (!nodo || typeof nodo !== "object") return [];
  const lista = (nodo as { userErrors?: unknown }).userErrors;
  if (!Array.isArray(lista)) return [];
  return lista
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const row = item as { code?: unknown; message?: unknown; field?: unknown };
      return {
        code: typeof row.code === "string" ? row.code : undefined,
        message: typeof row.message === "string" ? row.message : "Error de Shopify",
        field: row.field,
      };
    });
}

export function clave_idempotente(clave: string): string {
  const limpia = String(clave ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(limpia)) {
    throw new ShopifyApiError("clave_invalida", "La llave de idempotencia no es válida.");
  }
  return limpia;
}

type CuerpoGraphql = {
  data?: unknown;
  errors?: Array<{ message?: string }>;
  extensions?: { cost?: { throttleStatus?: { currentlyAvailable?: number } } };
};

export async function shopify_graphql<T>(opts: {
  shop: string;
  token: string;
  query: string;
  variables?: Record<string, unknown>;
  fetch: ShopifyFetch;
  version?: string;
}): Promise<ResultadoGraphql<T>> {
  const response = await opts.fetch(url_graphql(opts.shop, opts.version), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "x-shopify-access-token": opts.token,
    },
    body: JSON.stringify({ query: opts.query, variables: opts.variables ?? {} }),
  });
  const texto = await response.text();
  let cuerpo: CuerpoGraphql = {};
  if (texto.trim()) {
    try {
      cuerpo = JSON.parse(texto) as CuerpoGraphql;
    } catch {
      throw new ShopifyApiError("respuesta_invalida", "Shopify no devolvió JSON.");
    }
  }
  if (!response.ok) {
    throw new ShopifyApiError("http", `Shopify respondió ${response.status}.`);
  }
  if (cuerpo.errors?.length) {
    throw new ShopifyApiError("graphql", cuerpo.errors.map((item) => item.message ?? "Error de GraphQL").join("; "));
  }
  const rate = cuerpo.extensions?.cost?.throttleStatus?.currentlyAvailable;
  return {
    data: (cuerpo.data ?? {}) as T,
    rate: typeof rate === "number" ? rate : null,
    status: response.status,
  };
}
