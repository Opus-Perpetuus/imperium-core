/**
 * Importación inicial con bulk operations. `import_listings` solo arranca la
 * operación y devuelve el id; bajar el JSONL es otro paso.
 */
import { errores_usuario, shopify_graphql, ShopifyApiError, type ShopifyFetch } from "./shopify-graphql.js";

export const BULK_PRODUCTOS = `{
  products {
    edges {
      node {
        id
        title
        variants {
          edges {
            node {
              id
              sku
              price
              inventoryItem { id }
            }
          }
        }
      }
    }
  }
}`;

export const MUTACION_BULK = `mutation Importar($query: String!) {
  bulkOperationRunQuery(query: $query) {
    bulkOperation { id status }
    userErrors { field message }
  }
}`;

type BulkData = {
  bulkOperationRunQuery?: {
    bulkOperation?: { id?: string; status?: string } | null;
    userErrors?: unknown;
  };
};

export const QUERY_OPERACION = `query Operacion($id: ID!) {
  node(id: $id) {
    ... on BulkOperation { id status url errorCode }
  }
}`;

type NodoOperacion = {
  node?: { id?: string; status?: string; url?: string | null; errorCode?: string | null } | null;
};

export async function consultar_operacion(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
  job_id: string;
}): Promise<{ status: string; url: string | null; error: string | null; rate: number | null }> {
  const resultado = await shopify_graphql<NodoOperacion>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: QUERY_OPERACION,
    variables: { id: opts.job_id },
  });
  const nodo = resultado.data.node;
  if (!nodo?.status) throw new ShopifyApiError("bulk", "Shopify no devolvió el estado de la operación.");
  return {
    status: nodo.status,
    url: nodo.url ? String(nodo.url) : null,
    error: nodo.errorCode ? String(nodo.errorCode) : null,
    rate: resultado.rate,
  };
}

export async function descargar_jsonl(opts: { url: string; fetch: ShopifyFetch }): Promise<string> {
  const url = new URL(opts.url);
  if (url.protocol !== "https:") throw new ShopifyApiError("jsonl", "La descarga de la importación no es https.");
  const response = await opts.fetch(url, { method: "GET", headers: { accept: "application/jsonl" } });
  if (!response.ok) throw new ShopifyApiError("jsonl", `La descarga respondió ${response.status}.`);
  return response.text();
}

export async function arrancar_importacion(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
}): Promise<{ job_id: string; rate: number | null }> {
  const resultado = await shopify_graphql<BulkData>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: MUTACION_BULK,
    variables: { query: BULK_PRODUCTOS },
  });
  const errores = errores_usuario(resultado.data.bulkOperationRunQuery);
  if (errores.length) throw new ShopifyApiError("bulk", errores.map((error) => error.message).join("; "));
  const job_id = resultado.data.bulkOperationRunQuery?.bulkOperation?.id;
  if (!job_id) throw new ShopifyApiError("bulk", "Shopify no devolvió la operación masiva.");
  return { job_id, rate: resultado.rate };
}

export type FilaImportada = {
  external_id: string;
  external_parent_id: string | null;
  sku: string;
  precio: number | null;
  inventory_item_gid: string | null;
  titulo: string | null;
};

export function publicaciones_desde_jsonl(texto: string): FilaImportada[] {
  const padres = new Map<string, string>();
  const filas: FilaImportada[] = [];
  for (const linea of texto.split("\n")) {
    const limpia = linea.trim();
    if (!limpia) continue;
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(limpia) as Record<string, unknown>;
    } catch {
      throw new ShopifyApiError("jsonl", "Una línea de la importación no es JSON.");
    }
    const id = typeof json.id === "string" ? json.id : "";
    if (!id) continue;
    if (id.includes("/Product/") && !id.includes("ProductVariant")) {
      padres.set(id, typeof json.title === "string" ? json.title : "");
      continue;
    }
    if (!id.includes("/ProductVariant/")) continue;
    const padre = typeof json.__parentId === "string" ? json.__parentId : null;
    const precio = json.price == null ? null : Number(json.price);
    const inventory = json.inventoryItem as { id?: string } | undefined;
    filas.push({
      external_id: id,
      external_parent_id: padre,
      sku: typeof json.sku === "string" ? json.sku : "",
      precio: precio != null && Number.isFinite(precio) ? precio : null,
      inventory_item_gid: inventory?.id ? String(inventory.id) : null,
      titulo: padre ? padres.get(padre) ?? null : null,
    });
  }
  return filas;
}
