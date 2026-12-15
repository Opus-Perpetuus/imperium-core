import { describe, expect, test } from "bun:test";
import {
  pending_webhook_events,
  store_webhook_event,
  webhook_dedupe_key,
  webhook_inbox_handler,
  webhook_inbox_route,
  webhook_inbox_table,
  type WebhookEventInput,
} from "./webhook-inbox.js";
import { MemoryKirletDataClient } from "./memory-data-client.js";
import { define_module, define_routes, type KirletCtx } from "./define-module.js";
import { define_kirlet } from "./define-kirlet.js";
import { create_kirlet_test_context } from "./serve.js";
import type { LogRecord } from "./nox-services.js";

const BODY = JSON.stringify({ topic: "orders_v2", resource: "/orders/123", user_id: 777 });

function input_for(body_text: string, over: Partial<WebhookEventInput> = {}): WebhookEventInput {
  return {
    method: "POST",
    path: "/canal-webhooks/mercadolibre",
    params: {},
    query: new URLSearchParams(),
    headers: new Headers(),
    body_text,
    body_json: JSON.parse(body_text || "null") as unknown,
    received_at: "2026-12-14T00:00:00.000Z",
    ...over,
  };
}

function ctx_for(
  data: MemoryKirletDataClient,
  body: string,
  opts?: { headers?: Record<string, string>; logs?: LogRecord[] },
): KirletCtx {
  const req = new Request("http://t/canal-webhooks/mercadolibre", {
    method: "POST",
    headers: { "content-type": "application/json", ...(opts?.headers ?? {}) },
    body,
  });
  const logs = opts?.logs ?? [];
  return {
    req,
    url: new URL(req.url),
    path: "/canal-webhooks/mercadolibre",
    method: "POST",
    params: {},
    query: new URL(req.url).searchParams,
    data,
    nox: {
      logs: {
        record: (entry: LogRecord) => logs.push(entry),
        flush: async () => {},
      },
    },
  } as unknown as KirletCtx;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("webhook inbox: ruta pública y tabla", () => {
  test("la entrada de define_routes sale pública (anonymous por defecto)", () => {
    const route = webhook_inbox_route({ conector: "mercadolibre" });
    expect(route.public_access).toBe("anonymous");
    expect(
      webhook_inbox_route({ conector: "mercadolibre", public_access: "external" }).public_access,
    ).toBe("external");
    const table = webhook_inbox_table();
    expect(table.name).toBe("evento_entrante");
    expect(table.indexes).toEqual([
      { name: "uq_evento_entrante_dedupe_key", columns: ["dedupe_key"], unique: true },
    ]);
    expect(table.columns.map((c) => c.name)).toContain("dedupe_key");
    expect(table.columns.map((c) => c.name)).toContain("payload");
  });

  test("la llave por defecto deduplica por conector+tópico+recurso+cuerpo", () => {
    const a = webhook_dedupe_key({ conector: "mercadolibre", topic: "orders_v2", resource: "/orders/123", body_text: BODY });
    const b = webhook_dedupe_key({ conector: "mercadolibre", topic: "orders_v2", resource: "/orders/123", body_text: BODY });
    const otro_cuerpo = webhook_dedupe_key({ conector: "mercadolibre", topic: "orders_v2", resource: "/orders/123", body_text: BODY + " " });
    const otro_canal = webhook_dedupe_key({ conector: "shopify", topic: "orders_v2", resource: "/orders/123", body_text: BODY });
    expect(a).toBe(b);
    expect(a).not.toBe(otro_cuerpo);
    expect(a).not.toBe(otro_canal);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("webhook inbox: guardar una sola vez y responder 200 al instante", () => {
  test("el mismo evento dos veces se guarda una sola vez", async () => {
    const data = new MemoryKirletDataClient();
    const handler = webhook_inbox_handler({
      conector: "mercadolibre",
      topic: (e) => (e.body_json as { topic?: string })?.topic ?? null,
      resource: (e) => (e.body_json as { resource?: string })?.resource ?? null,
      cuenta_ext: (e) => String((e.body_json as { user_id?: number })?.user_id ?? ""),
    });

    const first = await handler(ctx_for(data, BODY));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, duplicate: false });

    const second = await handler(ctx_for(data, BODY));
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, duplicate: true });

    const rows = await data.findMany("evento_entrante");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      conector: "mercadolibre",
      topic: "orders_v2",
      resource: "/orders/123",
      cuenta_ext: "777",
      estado: "nuevo",
      intentos: 0,
      payload: BODY,
    });
    expect(String(rows[0]!.dedupe_key)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("un cuerpo distinto sí es un evento nuevo; el crudo no-JSON también se guarda", async () => {
    const data = new MemoryKirletDataClient();
    const handler = webhook_inbox_handler({ conector: "mercadolibre" });
    await handler(ctx_for(data, BODY));
    await handler(ctx_for(data, JSON.stringify({ topic: "items", resource: "/items/MLM1" })));
    const raw = await handler(ctx_for(data, "texto-plano-sin-json"));
    expect(raw.status).toBe(200);
    const rows = await pending_webhook_events(data);
    expect(rows).toHaveLength(3);
    expect(rows[2]!.payload).toBe("texto-plano-sin-json");
    expect(rows[2]!.topic).toBeNull();
  });

  test("la respuesta no espera el procesamiento posterior (after_store en vuelo)", async () => {
    const data = new MemoryKirletDataClient();
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let after_calls = 0;
    const handler = webhook_inbox_handler({
      conector: "mercadolibre",
      after_store: () => {
        after_calls += 1;
        return gate; // nunca termina hasta que la spec lo suelte
      },
    });

    const pending = handler(ctx_for(data, BODY));
    const winner = await Promise.race([
      pending.then(() => "responded"),
      sleep(200).then(() => "timeout"),
    ]);
    expect(winner).toBe("responded");
    const res = await pending;
    expect(res.status).toBe(200);
    expect(after_calls).toBe(1);
    // El evento ya quedó guardado aunque el procesamiento siga en vuelo.
    expect(await data.count("evento_entrante")).toBe(1);

    // Un after_store que falla tampoco tumba el 200 ya dado.
    release!();
    const failing = webhook_inbox_handler({
      conector: "mercadolibre",
      after_store: async () => {
        throw new Error("hub no responde");
      },
    });
    const res2 = await failing(ctx_for(data, JSON.stringify({ topic: "items", resource: "/items/MLM2" })));
    expect(res2.status).toBe(200);
    await sleep(10); // deja correr el catch del fire-and-forget
  });

  test("verify manda: sin prueba de origen no se guarda nada (401)", async () => {
    const data = new MemoryKirletDataClient();
    const rejecting = webhook_inbox_handler({
      conector: "shopify",
      verify: (e) => e.headers.get("x-firma") === "firma-buena",
    });
    const bad = await rejecting(ctx_for(data, BODY));
    expect(bad.status).toBe(401);
    expect(await data.count("evento_entrante")).toBe(0);

    const good = await rejecting(ctx_for(data, BODY, { headers: { "x-firma": "firma-buena" } }));
    expect(good.status).toBe(200);
    expect(await data.count("evento_entrante")).toBe(1);

    const throwing = webhook_inbox_handler({
      conector: "shopify",
      verify: () => {
        throw new Error("firma inválida");
      },
    });
    const res = await throwing(ctx_for(data, JSON.stringify({ otro: 1 })));
    expect(res.status).toBe(401);
    expect(await data.count("evento_entrante")).toBe(1);
  });

  test("si guardar falla responde 500 (el proveedor reintenta), no un 200 perdido", async () => {
    class FailingClient extends MemoryKirletDataClient {
      override async insert(): Promise<never> {
        throw new Error("plano de datos caído");
      }
    }
    const logs: LogRecord[] = [];
    const handler = webhook_inbox_handler({ conector: "mercadolibre" });
    const res = await handler(ctx_for(new FailingClient(), BODY, { logs }));
    expect(res.status).toBe(500);
    expect(logs.some((l) => String(l.message).includes("no se pudo guardar"))).toBe(true);
  });

  test("dedupe_key a la medida manda sobre el cuerpo", async () => {
    const data = new MemoryKirletDataClient();
    const input = input_for(BODY);
    const opts = { conector: "mercadolibre", dedupe_key: () => "ml:orders_v2:/orders/123" };
    const first = await store_webhook_event(data, opts, input);
    const second = await store_webhook_event(data, opts, input_for(JSON.stringify({ topic: "orders_v2", resource: "/orders/123", user_id: 777, extra: 1 })));
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.row).toMatchObject({ payload: BODY });
    expect(await data.count("evento_entrante")).toBe(1);
  });

  test("pending_webhook_events entrega los nuevos del más viejo al más nuevo", async () => {
    const data = new MemoryKirletDataClient();
    const handler = webhook_inbox_handler({
      conector: "mercadolibre",
      now: () => "2026-12-14T00:00:00.000Z",
    });
    await handler(ctx_for(data, JSON.stringify({ n: 1 })));
    await handler(ctx_for(data, JSON.stringify({ n: 2 })));
    await data.update("evento_entrante", { payload: JSON.stringify({ n: 1 }) }, { estado: "procesado" });
    const pending = await pending_webhook_events(data, { limit: 10 });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.payload).toBe(JSON.stringify({ n: 2 }));
    expect(pending[0]!.recibido_en).toBe("2026-12-14T00:00:00.000Z");
  });
});

describe("webhook inbox en una ruta pública servida (define_routes + public_access)", () => {
  test("POST público guarda y responde 200; el duplicado no duplica", async () => {
    const routes = define_routes({
      "POST /canal-webhooks/mercadolibre": webhook_inbox_route({
        conector: "mercadolibre",
        topic: (e) => (e.body_json as { topic?: string })?.topic ?? null,
        resource: (e) => (e.body_json as { resource?: string })?.resource ?? null,
      }),
    });
    expect(routes[0]!.public_access).toBe("anonymous");

    const mod = define_module({
      resource: "canal-webhooks",
      labels: { singular: "Webhook", plural: "Webhooks" },
      routes,
      tables: [webhook_inbox_table()],
    });
    const def = define_kirlet({
      id: "KIRLET-demo-webhooks",
      name: "Webhooks demo",
      version: "0.1.0",
      image: "kirel/kirlet-demo-webhooks:0.1.0",
      compat: { nox: ">=0.5.0", kit: "^0.5.0" },
      modules: [mod],
      schema_version: 2,
    });
    const server = create_kirlet_test_context(def, { auth_disabled: true });
    try {
      const init = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: BODY,
      };
      const one = await server.fetch(new Request("http://t/canal-webhooks/mercadolibre", init));
      expect(one.status).toBe(200);
      const two = await server.fetch(new Request("http://t/canal-webhooks/mercadolibre", { ...init }));
      expect(two.status).toBe(200);
      expect(await two.json()).toEqual({ ok: true, duplicate: true });
      expect(await server.data.count("evento_entrante")).toBe(1);
      const rows = await pending_webhook_events(server.data);
      expect(rows[0]).toMatchObject({ topic: "orders_v2", resource: "/orders/123", payload: BODY });
    } finally {
      server.stop();
    }
  });
});
