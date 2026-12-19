/**
 * productSet agrupa por familia. Los atributos (tela, color, talla) son las opciones
 * y cada producto es una variante. El precio sale en pesos enteros.
 */
import type { ProductoNormalizado } from "./connector-contract.js";
import { errores_usuario, shopify_graphql, ShopifyApiError, type ShopifyFetch } from "./shopify-graphql.js";

const NOMBRES_OPCION: Record<string, string> = {
  tela: "Tela",
  color: "Color",
  talla: "Talla",
};

export function precio_a_pesos(precio: number): number {
  if (!Number.isFinite(precio)) throw new ShopifyApiError("precio", "El precio no es un número.");
  return Math.max(0, Math.round(precio));
}

function nombre_opcion(clave: string): string {
  const limpia = clave.trim().toLowerCase();
  if (NOMBRES_OPCION[limpia]) return NOMBRES_OPCION[limpia];
  if (!limpia) return "Variante";
  return limpia.charAt(0).toUpperCase() + limpia.slice(1);
}

export type ProductSetInput = {
  title: string;
  status: "ACTIVE";
  productOptions?: Array<{ name: string; values: Array<{ name: string }> }>;
  variants: Array<{
    sku: string;
    price: number;
    optionValues?: Array<{ optionName: string; name: string }>;
    inventoryItem: { sku: string; tracked: true };
  }>;
};

export function armar_product_set(productos: ProductoNormalizado[]): ProductSetInput {
  if (!productos.length) throw new ShopifyApiError("vacio", "No hay productos para publicar.");
  const titulo = productos.find((producto) => producto.familia?.trim())?.familia?.trim() || productos[0]!.titulo;
  const claves: string[] = [];
  for (const producto of productos) {
    for (const clave of Object.keys(producto.atributos ?? {})) {
      if (!claves.includes(clave)) claves.push(clave);
    }
  }
  const productOptions = claves
    .map((clave) => {
      const values = [
        ...new Set(
          productos
            .map((producto) => String(producto.atributos?.[clave] ?? "").trim())
            .filter(Boolean),
        ),
      ].map((name) => ({ name }));
      return { name: nombre_opcion(clave), values };
    })
    .filter((opcion) => opcion.values.length > 0);
  const variants = productos.map((producto) => {
    const optionValues = claves
      .map((clave) => {
        const name = String(producto.atributos?.[clave] ?? "").trim();
        return name ? { optionName: nombre_opcion(clave), name } : null;
      })
      .filter((valor): valor is { optionName: string; name: string } => valor != null);
    return {
      sku: producto.sku,
      price: precio_a_pesos(producto.precio),
      ...(optionValues.length ? { optionValues } : {}),
      inventoryItem: { sku: producto.sku, tracked: true as const },
    };
  });
  return {
    title: titulo,
    status: "ACTIVE",
    ...(productOptions.length ? { productOptions } : {}),
    variants,
  };
}

export const MUTACION_PRODUCT_SET = `mutation Publicar($input: ProductSetInput!) {
  productSet(synchronous: true, input: $input) {
    product {
      id
      variants(first: 100) { nodes { id sku inventoryItem { id } } }
    }
    userErrors { field message code }
  }
}`;

export type VariantePublicada = {
  product_gid: string;
  variant_gid: string;
  inventory_item_gid: string;
  sku: string;
};

type ProductSetData = {
  productSet?: {
    product?: {
      id?: string;
      variants?: { nodes?: Array<{ id?: string; sku?: string; inventoryItem?: { id?: string } | null }> };
    } | null;
    userErrors?: unknown;
  };
};

export async function publicar_product_set(opts: {
  shop: string;
  token: string;
  fetch: ShopifyFetch;
  input: ProductSetInput;
}): Promise<{ variantes: VariantePublicada[]; rate: number | null }> {
  const resultado = await shopify_graphql<ProductSetData>({
    shop: opts.shop,
    token: opts.token,
    fetch: opts.fetch,
    query: MUTACION_PRODUCT_SET,
    variables: { input: opts.input },
  });
  const errores = errores_usuario(resultado.data.productSet);
  if (errores.length) throw new ShopifyApiError("user_error", errores.map((error) => error.message).join("; "));
  const producto = resultado.data.productSet?.product;
  if (!producto?.id) throw new ShopifyApiError("sin_producto", "Shopify no devolvió el producto.");
  const variantes = (producto.variants?.nodes ?? [])
    .filter((nodo) => nodo.id)
    .map((nodo) => ({
      product_gid: String(producto.id),
      variant_gid: String(nodo.id),
      inventory_item_gid: String(nodo.inventoryItem?.id ?? ""),
      sku: String(nodo.sku ?? ""),
    }));
  if (!variantes.length) throw new ShopifyApiError("sin_variante", "Shopify no devolvió variantes.");
  return { variantes, rate: resultado.rate };
}
