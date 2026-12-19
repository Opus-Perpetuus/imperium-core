import { describe, expect, test } from "bun:test";
import { MemoryKirletDataClient } from "./memory-data-client.js";
import type { KirletCtx } from "./define-module.js";
import type { LogRecord } from "./nox-services.js";
import { modo_facturacion_shopify } from "./shopify-orders.js";
import {
  clasificar_topic,
  direccion_vencida,
  firma_webhook_shopify,
  RETENCION_DIRECCION_DIAS,
  ruta_webhook_shopify,
  webhook_shopify_valido,
} from "./shopify-webhooks.js";

const SECRETO = "secreto-de-prueba";
const BODY = JSON.stringify({
  id: 1001,
  admin_graphql_api_id: "gid://shopify/Order/1001",
});

function ctx(body: string, headers: Record<string, string>): KirletCtx {
  const req = new Request("https://tenant.example/canal-shopify/webhooks", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  return {
    req,
    url: new URL(req.url),
    path: "/canal-shopify/webhooks",
    method: "POST",
    params: {},
    query: new URL(req.url).searchParams,
    data: new MemoryKirletDataClient(),
    nox: { logs: { record: (_entry: LogRecord) => undefined, flush: async () => undefined } },
  } as unknown as KirletCtx;
}

describe("webhooks de Shopify", () => {
  test("HMAC válido guarda el inbox y responde 200 sin llamar a la API", async () => {
    const original = globalThis.fetch;
    let llamadas = 0;
    globalThis.fetch = (async () => {
      llamadas += 1;
      throw new Error("la red no se usa en el webhook");
    }) as typeof fetch;
    try {
      const firma = firma_webhook_shopify(BODY, SECRETO);
      const data = new MemoryKirletDataClient();
      const handler = ruta_webhook_shopify({ client_secret: SECRETO, ahora: () => "2026-12-15T12:00:00.000Z" }).handler;
      const primero = ctx(BODY, {
        "x-shopify-hmac-sha256": firma,
        "x-shopify-topic": "orders/create",
        "x-shopify-shop-domain": "mitienda.myshopify.com",
        "x-shopify-webhook-id": "evt-1",
      });
      primero.data = data;
      const respuesta = await handler(primero);
      expect(respuesta.status).toBe(200);
      expect(llamadas).toBe(0);
      expect(await data.count("evento_entrante")).toBe(1);
      const fila = await data.findOne("evento_entrante", { dedupe_key: "shopify:evt-1" });
      expect(fila?.topic).toBe("orders/create");
      expect(fila?.estado).toBe("nuevo");
      expect(clasificar_topic(String(fila?.topic))).toBe("fetch_order");

      const repetido_ctx = ctx(BODY, {
        "x-shopify-hmac-sha256": firma,
        "x-shopify-topic": "orders/create",
        "x-shopify-shop-domain": "mitienda.myshopify.com",
        "x-shopify-webhook-id": "evt-1",
      });
      repetido_ctx.data = data;
      const repetido = await handler(repetido_ctx);
      expect(repetido.status).toBe(200);
      expect(await repetido.json()).toMatchObject({ ok: true, duplicate: true });
      expect(await data.count("evento_entrante")).toBe(1);
      expect(llamadas).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("una firma distinta responde 401 y no guarda", async () => {
    const data = new MemoryKirletDataClient();
    const handler = ruta_webhook_shopify({ client_secret: SECRETO }).handler;
    const malo = ctx(BODY, { "x-shopify-hmac-sha256": firma_webhook_shopify(BODY, "otro-secreto"), "x-shopify-topic": "orders/create" });
    malo.data = data;
    const respuesta = await handler(malo);
    expect(respuesta.status).toBe(401);
    expect(await data.count("evento_entrante")).toBe(0);
    expect(webhook_shopify_valido(BODY, "corta", SECRETO)).toBe(false);
  });

  test("cumplimiento, reembolso y retención se clasifican sin leer la API", () => {
    expect(clasificar_topic("customers/redact")).toBe("cumplimiento");
    expect(clasificar_topic("shop/redact")).toBe("cumplimiento");
    expect(clasificar_topic("customers/data_request")).toBe("cumplimiento");
    expect(clasificar_topic("refunds/create")).toBe("reembolso");
    expect(clasificar_topic("app/uninstalled")).toBe("baja");
    expect(modo_facturacion_shopify(true)).toBe("individual");
    expect(modo_facturacion_shopify(false)).toBe("global");
    expect(RETENCION_DIRECCION_DIAS).toBe(90);
    const cierre = "2026-01-01T00:00:00.000Z";
    expect(direccion_vencida(cierre, new Date("2026-03-31T00:00:00.000Z"))).toBe(false);
    expect(direccion_vencida(cierre, new Date("2026-04-01T00:00:00.000Z"))).toBe(true);
  });
});
