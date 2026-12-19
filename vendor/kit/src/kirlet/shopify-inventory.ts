/**
 * inventorySetQuantities en 2026-10: `changeFromQuantity` y `@idempotent` son obligatorios.
 * Un `CHANGE_FROM_QUANTITY_STALE` relee el disponible y reintenta una vez.
 */
import {
  clave_idempotente,
  errores_usuario,
  shopify_graphql,
  ShopifyApiError,
  type ShopifyFetch,
} from "./shopify-graphql.js";

export const SHOPIFY_LOTE_MAX = 250;

export type CantidadShopify = {
  inventory_item_id: string;
  location_id: string;
  cantidad: number;
  change_from: number;
};

export const MUTACION_FIJAR_CANTIDADES = `mutation FijarCantidades($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    inventoryAdjustmentGroup { id }
    userErrors { field message code }
  }
}`;

export const QUERY_NIVEL = `query Nivel($item: ID!, $location: ID!) {
  inventoryItem(id: $item) {
    inventoryLevel(locationId: $location) {
      quantities(names: ["available"]) { name quantity }
    }
  }
}`;

export const QUERY_UBICACIONES = `query Ubicaciones {
  locations(first: 50) {
    nodes { id name isActive }
  }
}`;

export function entrada_cantidades(cuenta: string, items: CantidadShopify[]): Record<string, unknown> {
  if (items.length < 1) throw new ShopifyApiError("vacio", "No hay cantidades para publicar.");
  if (items.length > SHOPIFY_LOTE_MAX) {
    throw new ShopifyApiError("lote", `Shopify acepta hasta ${SHOPIFY_LOTE_MAX} cantidades por llamada.`);
  }
  return {
    name: "available",
    reason: "correction",
    referenceDocumentUri: `imperium://canal-shopify/${encodeURIComponent(cuenta)}`,
    quantities: items.map((item) => ({
      inventoryItemId: item.inventory_item_id,
      locationId: item.location_id,
      quantity: Math.max(0, Math.floor(item.cantidad)),
      changeFromQuantity: Math.floor(item.change_from),
    })),
  };
}

type NivelData = {
  inventoryItem?: {
    inventoryLevel?: { quantities?: Array<{ name?: string; quantity?: number }> } | null;
  } | null;
};

export async function leer_disponible(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
  inventory_item_id: string;
  location_id: string;
}): Promise<{ cantidad: number; rate: number | null }> {
  const resultado = await shopify_graphql<NivelData>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: QUERY_NIVEL,
    variables: { item: opts.inventory_item_id, location: opts.location_id },
  });
  const cantidades = resultado.data.inventoryItem?.inventoryLevel?.quantities ?? [];
  const disponible = cantidades.find((fila) => fila.name === "available") ?? cantidades[0];
  return { cantidad: Number(disponible?.quantity ?? 0), rate: resultado.rate };
}

type SetData = {
  inventorySetQuantities?: {
    inventoryAdjustmentGroup?: { id?: string } | null;
    userErrors?: unknown;
  };
};

export async function fijar_cantidades(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
  cuenta: string;
  items: CantidadShopify[];
  idempotency_key: string;
}): Promise<{ ok: boolean; stale: boolean; rate: number | null }> {
  const resultado = await shopify_graphql<SetData>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: MUTACION_FIJAR_CANTIDADES,
    variables: {
      idempotencyKey: clave_idempotente(opts.idempotency_key),
      input: entrada_cantidades(opts.cuenta, opts.items),
    },
  });
  const errores = errores_usuario(resultado.data.inventorySetQuantities);
  if (errores.some((error) => error.code === "CHANGE_FROM_QUANTITY_STALE")) {
    return { ok: false, stale: true, rate: resultado.rate };
  }
  if (errores.length) {
    throw new ShopifyApiError("user_error", errores.map((error) => error.message).join("; "));
  }
  return { ok: true, stale: false, rate: resultado.rate };
}

export type UbicacionShopify = { id: string; nombre: string; activa: boolean };

type UbicacionesData = {
  locations?: { nodes?: Array<{ id?: string; name?: string; isActive?: boolean }> };
};

export async function listar_ubicaciones(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
}): Promise<{ ubicaciones: UbicacionShopify[]; rate: number | null }> {
  const resultado = await shopify_graphql<UbicacionesData>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: QUERY_UBICACIONES,
  });
  const ubicaciones = (resultado.data.locations?.nodes ?? [])
    .filter((nodo) => nodo.id)
    .map((nodo) => ({
      id: String(nodo.id),
      nombre: String(nodo.name ?? ""),
      activa: nodo.isActive !== false,
    }));
  return { ubicaciones, rate: resultado.rate };
}
