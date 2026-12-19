import { describe, expect, test } from "bun:test";
import { assert_connector_conformance } from "./connector-conformance.js";
import { ConectorShopify } from "./shopify-connector.js";
import { normalizar_shop, ShopifyConfigError, ShopifyShopError, type ShopifyFetch } from "./shopify-env.js";
import { armar_product_set, precio_a_pesos } from "./shopify-products.js";
import { publicaciones_desde_jsonl } from "./shopify-bulk.js";
import { CAMPOS_SECRETOS_SHOPIFY, tablas_shopify } from "./shopify-schema.js";
import { ShopifyOAuthError } from "./shopify-oauth.js";

const SECRETO = "secreto-de-prueba";
const TOKEN = "token-acceso-prueba";

const ENV: Record<string, string> = {
  SHOPIFY_CLIENT_ID: "app-cliente-prueba",
  SHOPIFY_CLIENT_SECRET: SECRETO,
  SHOPIFY_REDIRECT_URI: "https://tenant.example/canal-shopify/oauth/callback",
  CANAL_SHOPIFY_TOKEN_KEY: "material-de-prueba",
};

function respuesta(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function orden(id: string) {
  return {
    id: `gid://shopify/Order/${id}`,
    name: `#${id}`,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "UNFULFILLED",
    cancelledAt: null,
    currencyCode: "MXN",
    currentTotalPriceSet: { shopMoney: { amount: "199.00", currencyCode: "MXN" } },
    totalShippingPriceSet: { shopMoney: { amount: "0.00" } },
    shippingAddress: {
      name: "Ana Pérez",
      city: "Guadalajara",
      zip: "44100",
      address1: "Calle 1",
      address2: "",
    },
    customer: { id: "gid://shopify/Customer/7", displayName: "Ana Pérez" },
    customAttributes: [],
    lineItems: {
      nodes: [
        {
          id: `gid://shopify/LineItem/${id}-1`,
          sku: "SKU-1",
          quantity: 1,
          originalUnitPriceSet: { shopMoney: { amount: "199.00" } },
        },
      ],
    },
  };
}

type Llamada = { url: string; body: string; token: string | null };

function doble(opts: { stale?: boolean; expires_in?: number } = {}): { fetch: ShopifyFetch; llamadas: Llamada[] } {
  const llamadas: Llamada[] = [];
  let sets = 0;
  const fetch: ShopifyFetch = async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    const headers = new Headers(init?.headers);
    llamadas.push({ url, body, token: headers.get("x-shopify-access-token") });
    if (url.includes("/oauth/access_token")) {
      const params = new URLSearchParams(body);
      if (params.get("grant_type") === "refresh_token") {
        return respuesta({
          access_token: "token-renovado",
          refresh_token: "refresh-nuevo",
          expires_in: 7200,
          scope: "read_orders",
        });
      }
      return respuesta({
        access_token: TOKEN,
        refresh_token: "refresh-prueba",
        expires_in: opts.expires_in ?? 3600,
        scope: "read_orders",
      });
    }
    const query = (JSON.parse(body) as { query: string }).query;
    if (query.includes("bulkOperationRunQuery")) {
      return respuesta({
        data: {
          bulkOperationRunQuery: {
            bulkOperation: { id: "gid://shopify/BulkOperation/job-1", status: "CREATED" },
            userErrors: [],
          },
        },
        extensions: { cost: { throttleStatus: { currentlyAvailable: 900 } } },
      });
    }
    if (query.includes("locations(")) {
      return respuesta({
        data: { locations: { nodes: [{ id: "gid://shopify/Location/1", name: "Bodega", isActive: true }] } },
      });
    }
    if (query.includes("query Nivel")) {
      const cantidad = opts.stale ? 7 : 4;
      return respuesta({
        data: { inventoryItem: { inventoryLevel: { quantities: [{ name: "available", quantity: cantidad }] } } },
      });
    }
    if (query.includes("inventorySetQuantities")) {
      sets += 1;
      if (opts.stale && sets === 1) {
        return respuesta({
          data: {
            inventorySetQuantities: {
              inventoryAdjustmentGroup: null,
              userErrors: [{ code: "CHANGE_FROM_QUANTITY_STALE", message: "stale" }],
            },
          },
        });
      }
      return respuesta({
        data: {
          inventorySetQuantities: {
            inventoryAdjustmentGroup: { id: "gid://shopify/InventoryAdjustmentGroup/1" },
            userErrors: [],
          },
        },
      });
    }
    if (query.includes("productSet")) {
      const variables = (JSON.parse(body) as { variables: { input: { variants: Array<{ sku: string }> } } }).variables;
      const sku = variables.input.variants[0]?.sku ?? "SKU-1";
      return respuesta({
        data: {
          productSet: {
            product: {
              id: "gid://shopify/Product/1",
              variants: { nodes: [{ id: "gid://shopify/ProductVariant/9", sku, inventoryItem: { id: "gid://shopify/InventoryItem/9" } }] },
            },
            userErrors: [],
          },
        },
      });
    }
    if (query.includes("fulfillmentOrders")) {
      return respuesta({
        data: { order: { fulfillmentOrders: { nodes: [{ id: "gid://shopify/FulfillmentOrder/1", status: "OPEN" }] } } },
      });
    }
    if (query.includes("query Orden(")) {
      const id = String((JSON.parse(body) as { variables: { id: string } }).variables.id);
      return respuesta({ data: { order: orden(id.split("/").pop() ?? "ORD-1") } });
    }
    if (query.includes("fulfillmentCreate")) {
      return respuesta({
        data: { fulfillmentCreate: { fulfillment: { id: "gid://shopify/Fulfillment/1", status: "SUCCESS" }, userErrors: [] } },
      });
    }
    if (query.includes("refundCreate")) {
      return respuesta({ data: { refundCreate: { refund: { id: "gid://shopify/Refund/1" }, userErrors: [] } } });
    }
    if (query.includes("metafieldsSet")) {
      return respuesta({ data: { metafieldsSet: { metafields: [{ id: "gid://shopify/Metafield/1" }], userErrors: [] } } });
    }
    if (query.includes("webhookSubscriptionCreate")) {
      return respuesta({
        data: { webhookSubscriptionCreate: { webhookSubscription: { id: "gid://shopify/WebhookSubscription/1" }, userErrors: [] } },
      });
    }
    throw new Error(`consulta sin doble: ${query.slice(0, 80)}`);
  };
  return { fetch, llamadas };
}

async function conectar(envio = doble(), ahora: () => Date = () => new Date("2026-12-15T12:00:00.000Z")) {
  const conector = new ConectorShopify({ env: ENV, fetch: envio.fetch, ahora });
  const { authorize_url } = await conector.start_oauth("cuenta-prueba");
  const state = new URL(authorize_url).searchParams.get("state") ?? "";
  const vista = await conector.completar_oauth({
    shop: "cuenta-prueba.myshopify.com",
    code: "codigo-prueba",
    state,
  });
  return { conector, authorize_url, vista, llamadas: envio.llamadas };
}

describe("app de Shopify por cliente", () => {
  test("sin client secret en el entorno no arranca y el mensaje no incluye un valor", () => {
    expect(() => new ConectorShopify({ env: { SHOPIFY_CLIENT_ID: "app" }, fetch: doble().fetch })).toThrow(ShopifyConfigError);
    try {
      new ConectorShopify({ env: { SHOPIFY_CLIENT_ID: "app" }, fetch: doble().fetch });
    } catch (error) {
      expect(String(error)).toContain("SHOPIFY_CLIENT_SECRET");
      expect(String(error)).not.toContain(SECRETO);
    }
  });

  test("construido solo con env, como en server.ts, usa el fetch global", () => {
    const conector = new ConectorShopify({ env: ENV });
    expect(conector.fetch).toBe(globalThis.fetch);
  });

  test("el dominio tiene que ser *.myshopify.com", () => {
    expect(normalizar_shop("MiTienda")).toBe("mitienda.myshopify.com");
    expect(normalizar_shop("https://mitienda.myshopify.com/admin")).toBe("mitienda.myshopify.com");
    expect(() => normalizar_shop("canales.codice-progressio.online")).toThrow(ShopifyShopError);
  });

  test("la URL de autorización lleva PKCE y no el secreto ni el verifier", async () => {
    const { authorize_url, conector } = await conectar();
    const url = new URL(authorize_url);
    expect(url.protocol).toBe("https:");
    expect(url.host).toBe("cuenta-prueba.myshopify.com");
    expect(url.pathname).toBe("/admin/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("app-cliente-prueba");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("client_secret")).toBeNull();
    expect(url.searchParams.get("code_verifier")).toBeNull();
    expect(authorize_url).not.toContain(SECRETO);
    const challenge = url.searchParams.get("code_challenge") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const nonce = JSON.parse(Buffer.from(state.split(".")[1] ?? "", "base64url").toString("utf8")).nonce as string;
    const cifrado = conector.credenciales.pendiente_cifrado(nonce);
    expect(cifrado).toBeNull();
    expect(challenge.length).toBeGreaterThan(10);
  });

  test("el canje guarda el token cifrado y la vista no lo devuelve", async () => {
    const { vista, conector, llamadas } = await conectar();
    expect(vista.access_token_enc).toBe("configurado");
    expect(vista.refresh_token_enc).toBe("configurado");
    expect(JSON.stringify(vista)).not.toContain(TOKEN);
    expect(JSON.stringify(vista)).not.toContain(SECRETO);
    expect(JSON.stringify(vista)).not.toContain("enc:v1:");
    const guardada = conector.credenciales.leer("cuenta-prueba");
    expect(guardada?.access_token_enc?.startsWith("enc:v1:")).toBe(true);
    expect(JSON.stringify(guardada)).not.toContain(TOKEN);
    expect(JSON.stringify(guardada)).not.toContain(SECRETO);
    const canje = llamadas.find((llamada) => llamada.url.includes("/oauth/access_token"));
    expect(new URLSearchParams(canje?.body).get("code_verifier")).toBeTruthy();
    expect(conector.credenciales.token_en_claro("cuenta-prueba")).toBe(TOKEN);
  });

  test("desinstalar borra el token sin llamar a la API", async () => {
    const envio = doble();
    const { conector } = await conectar(envio);
    const antes = envio.llamadas.length;
    conector.marcar_desinstalada("cuenta-prueba");
    expect(envio.llamadas.length).toBe(antes);
    expect(conector.vista("cuenta-prueba")?.access_token_enc).toBeNull();
    expect((await conector.health("cuenta-prueba")).token_ok).toBe(false);
    expect(JSON.stringify(conector.vista("cuenta-prueba"))).not.toContain(TOKEN);
  });

  test("un state vencido o alterado no canjea el código", async () => {
    let ahora = new Date("2026-12-15T12:00:00.000Z");
    const conector = new ConectorShopify({ env: ENV, fetch: doble().fetch, ahora: () => ahora });
    const { authorize_url } = await conector.start_oauth("cuenta-prueba");
    const state = new URL(authorize_url).searchParams.get("state") ?? "";
    ahora = new Date("2026-12-15T12:11:00.000Z");
    await expect(
      conector.completar_oauth({ shop: "cuenta-prueba.myshopify.com", code: "codigo-prueba", state }),
    ).rejects.toBeInstanceOf(ShopifyOAuthError);
    const fresco = new ConectorShopify({ env: ENV, fetch: doble().fetch, ahora: () => new Date("2026-12-15T12:00:00.000Z") });
    const alta = await fresco.start_oauth("cuenta-prueba");
    const otro = new URL(alta.authorize_url).searchParams.get("state") ?? "";
    const partes = otro.split(".");
    partes[2] = `${partes[2]}x`;
    await expect(
      fresco.completar_oauth({ shop: "cuenta-prueba.myshopify.com", code: "codigo-prueba", state: partes.join(".") }),
    ).rejects.toBeInstanceOf(ShopifyOAuthError);
  });

  test("dos renovaciones de la misma cuenta hacen un solo refresh", async () => {
    const envio = doble({ expires_in: 60 });
    const { conector } = await conectar(envio);
    await Promise.all([conector.renovar_token_cuenta("cuenta-prueba"), conector.renovar_token_cuenta("cuenta-prueba")]);
    const refrescos = envio.llamadas.filter((llamada) => llamada.body.includes("grant_type=refresh_token"));
    expect(refrescos).toHaveLength(1);
    expect(conector.vista("cuenta-prueba")?.access_token_enc).toBe("configurado");
    expect(JSON.stringify(conector.vista("cuenta-prueba"))).not.toContain("token-renovado");
  });
});

describe("contrato y Admin GraphQL", () => {
  test("el conector pasa la suite y no manda el secreto en GraphQL", async () => {
    const envio = doble();
    const { conector } = await conectar(envio);
    await assert_connector_conformance(conector);
    const graphql = envio.llamadas.filter((llamada) => llamada.url.includes("/graphql.json"));
    expect(graphql.length).toBeGreaterThan(0);
    for (const llamada of graphql) {
      expect(llamada.url).toContain("/admin/api/2026-10/graphql.json");
      expect(llamada.body).not.toContain(SECRETO);
      expect(llamada.token).toBe(TOKEN);
    }
    const stock = graphql.find((llamada) => llamada.body.includes("inventorySetQuantities"));
    expect(stock?.body).toContain("@idempotent(key: $idempotencyKey)");
    expect(stock?.body).toContain("changeFromQuantity");
    expect(stock?.body).toContain("stock-prueba-1");
    const repetido = graphql.filter((llamada) => llamada.body.includes("stock-prueba-1"));
    expect(repetido).toHaveLength(1);
  });

  test("un CAS viejo relee y reintenta con otra llave", async () => {
    const envio = doble({ stale: true });
    const { conector } = await conectar(envio);
    conector.mapear_ubicacion("cuenta-prueba", "gid://shopify/Location/9", "CEN", "Bodega");
    const puesto = await conector.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "pub-1", cantidad: 4, version: 4 }],
      idempotency_key: "stock-cas-1",
    });
    expect(puesto.ok).toBe(true);
    const sets = envio.llamadas.filter((llamada) => llamada.body.includes("inventorySetQuantities"));
    expect(sets).toHaveLength(2);
    const primero = JSON.parse(sets[0]!.body) as { variables: { idempotencyKey: string; input: { quantities: Array<{ changeFromQuantity: number; locationId: string }> } } };
    const segundo = JSON.parse(sets[1]!.body) as { variables: { idempotencyKey: string; input: { quantities: Array<{ changeFromQuantity: number }> } } };
    expect(primero.variables.idempotencyKey).toBe("stock-cas-1");
    expect(primero.variables.input.quantities[0]?.changeFromQuantity).toBe(4);
    expect(primero.variables.input.quantities[0]?.locationId).toBe("gid://shopify/Location/9");
    expect(segundo.variables.idempotencyKey).toBe("stock-cas-1:cas");
    expect(segundo.variables.input.quantities[0]?.changeFromQuantity).toBe(7);
  });

  test("productSet arma variantes desde la familia y redondea a pesos", () => {
    const input = armar_product_set([
      {
        producto_id: "p1",
        sku: "SM-M",
        titulo: "Sportoc Marino M",
        precio: 99.4,
        cantidad: 2,
        familia: "Sportoc Marino",
        atributos: { tela: "Algodón", color: "Azul", talla: "M" },
      },
      {
        producto_id: "p2",
        sku: "SM-L",
        titulo: "Sportoc Marino L",
        precio: 99.6,
        cantidad: 1,
        familia: "Sportoc Marino",
        atributos: { tela: "Algodón", color: "Azul", talla: "L" },
      },
    ]);
    expect(input.title).toBe("Sportoc Marino");
    expect(input.productOptions?.map((opcion) => opcion.name)).toEqual(["Tela", "Color", "Talla"]);
    expect(input.productOptions?.find((opcion) => opcion.name === "Talla")?.values).toEqual([{ name: "M" }, { name: "L" }]);
    expect(input.variants.map((variante) => variante.price)).toEqual([99, 100]);
    expect(precio_a_pesos(10.4)).toBe(10);
  });

  test("la importación devuelve el job sin descargar el JSONL", async () => {
    const envio = doble();
    const { conector } = await conectar(envio);
    const job = await conector.import_listings("cuenta-prueba");
    expect(job.job_id).toBe("gid://shopify/BulkOperation/job-1");
    const bulks = envio.llamadas.filter((llamada) => llamada.body.includes("bulkOperationRunQuery"));
    expect(bulks).toHaveLength(1);
    expect(bulks[0]?.body).not.toContain("currentBulkOperation");
    const filas = publicaciones_desde_jsonl(
      [
        '{"id":"gid://shopify/Product/1","title":"Playera"}',
        '{"id":"gid://shopify/ProductVariant/2","sku":"SKU-1","price":"120.00","__parentId":"gid://shopify/Product/1","inventoryItem":{"id":"gid://shopify/InventoryItem/3"}}',
      ].join("\n"),
    );
    expect(filas).toEqual([
      {
        external_id: "gid://shopify/ProductVariant/2",
        external_parent_id: "gid://shopify/Product/1",
        sku: "SKU-1",
        precio: 120,
        inventory_item_gid: "gid://shopify/InventoryItem/3",
        titulo: "Playera",
      },
    ]);
  });

  test("el envío manda la guía y el reembolso no va en el webhook", async () => {
    const envio = doble();
    const { conector } = await conectar(envio);
    await conector.ship({ cuenta: "cuenta-prueba", pedido: "ORD-1", guia: "GUIA-1" });
    await conector.reembolsar({
      cuenta: "cuenta-prueba",
      pedido: "ORD-1",
      lineas: [{ line_item_id: "gid://shopify/LineItem/1", cantidad: 1 }],
    });
    const entrega = envio.llamadas.find((llamada) => llamada.body.includes("fulfillmentCreate"));
    expect(entrega?.body).toContain("GUIA-1");
    const reembolso = envio.llamadas.find((llamada) => llamada.body.includes("refundCreate"));
    expect(reembolso?.body).toContain("CANCEL");
  });

  test("suscribe los tópicos con uri y marca los webhooks", async () => {
    const envio = doble();
    const { conector } = await conectar(envio);
    await conector.suscribir_webhooks("cuenta-prueba", "https://tenant.example/api/p/m/subject-canal-shopify/webhooks");
    const altas = envio.llamadas.filter((llamada) => llamada.body.includes("webhookSubscriptionCreate"));
    expect(altas.length).toBe(10);
    expect(altas[0]?.body).toContain("ORDERS_CREATE");
    expect(altas[0]?.body).toContain("\"uri\"");
    expect(altas.some((llamada) => llamada.body.includes("CUSTOMERS_REDACT"))).toBe(true);
    expect((await conector.health("cuenta-prueba")).webhooks_ok).toBe(true);
  });

  test("dos tiendas no comparten host", async () => {
    const envio = doble();
    const conector = new ConectorShopify({ env: ENV, fetch: envio.fetch, ahora: () => new Date("2026-12-15T12:00:00.000Z") });
    for (const [cuenta, shop] of [
      ["norte", "norte.myshopify.com"],
      ["sur", "sur.myshopify.com"],
    ] as const) {
      conector.registrar_shop(cuenta, shop);
      const { authorize_url } = await conector.start_oauth(cuenta);
      await conector.completar_oauth({
        shop,
        code: `codigo-${cuenta}`,
        state: new URL(authorize_url).searchParams.get("state") ?? "",
      });
    }
    await conector.import_listings("norte");
    await conector.import_listings("sur");
    const hosts = envio.llamadas.filter((llamada) => llamada.url.includes("/graphql.json")).map((llamada) => new URL(llamada.url).host);
    expect(hosts).toEqual(["norte.myshopify.com", "sur.myshopify.com"]);
  });

  test("el esquema cifra los tokens y no tiene columna para el secreto de la app", () => {
    const credencial = tablas_shopify().find((tabla) => tabla.name === "credencial_cuenta");
    const nombres = credencial?.columns.map((columna) => columna.name) ?? [];
    expect(nombres).toContain("access_token_enc");
    expect(nombres).not.toContain("client_secret");
    expect(nombres).not.toContain("client_id");
    expect(CAMPOS_SECRETOS_SHOPIFY).toContain("access_token_enc");
  });
});
