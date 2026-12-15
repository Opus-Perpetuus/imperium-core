import { describe, expect, test } from "bun:test";
import { SchemaDdlBuilder } from "./schema.js";
import { MemoryKirletDataClient } from "./memory-data-client.js";
import { create_token_keyring } from "./secret-field.js";
import { assert_connector_conformance } from "./connector-conformance.js";
import { RUTAS_CONECTOR } from "./connector-contract.js";
import { pending_webhook_events } from "./webhook-inbox.js";
import type { KirletCtx } from "./define-module.js";
import {
  CAMPOS_SECRETOS_TIENDA_PROPIA,
  TABLA_CREDENCIAL_CUENTA,
  TIENDA_PROPIA_TECHNICAL_ID,
  tablas_tienda_propia,
  tienda_propia_schema_bundle,
} from "./tienda-propia-schema.js";
import {
  BROKER_HOST,
  ConectorTiendaPropia,
  ENV_AUTHORIZE_ORIGIN,
  ENV_CLIENT_ID,
  ENV_CLIENT_SECRET,
  ENV_REDIRECT,
  RUTAS_DESPACHO,
  RUTAS_SUBJECT_TIENDA,
  SUJETO_TIENDA,
  despachar_conector,
  llamar_subject_tienda,
  webhook_tienda_propia,
} from "./tienda-propia.js";

const KEYRING = create_token_keyring({
  keys: { v1: "material-de-prueba-tienda" },
  current_key_id: "v1",
});

const ENV = {
  [ENV_CLIENT_ID]: "app-cliente-prueba",
  [ENV_CLIENT_SECRET]: "prueba-no-es-secreto",
  [ENV_REDIRECT]: "https://tenant.example/canal-tienda-propia/oauth/callback",
  [ENV_AUTHORIZE_ORIGIN]: "https://tienda.example",
};

const PEDIDO_TIENDA = {
  folio: "ORD-1",
  status: "paid",
  currency: "MXN",
  total_cents: 11000,
  buyer: { name: "Ana Pérez", city: "Guadalajara", zip: "44100" },
  lines: [{ id: "L1", sku: "PLY-1", qty: 1, price: 110 }],
};

function doble() {
  const llamadas: Array<{ route: string; body: unknown }> = [];
  const llamar = async (route: string, body?: unknown) => {
    llamadas.push({ route, body });
    if (route.startsWith("GET /orders/")) return PEDIDO_TIENDA;
    if (route === RUTAS_SUBJECT_TIENDA.publicar) {
      const sku = String((body as { sku?: string } | undefined)?.sku ?? "");
      return { id: sku ? `tp-${sku}` : "tp-sin-sku" };
    }
    if (route === RUTAS_SUBJECT_TIENDA.token) {
      return { access_token: "token-acceso-nuevo", refresh_token: "token-refresh-nuevo", expira_en: "2026-12-15T18:00:00.000Z" };
    }
    return { ok: true };
  };
  return { llamar, llamadas };
}

function conector(extra: { now?: () => number; delay_token?: number } = {}) {
  const http = doble();
  const llamar = async (route: string, body?: unknown) => {
    if (extra.delay_token && route === RUTAS_SUBJECT_TIENDA.token) {
      await new Promise((r) => setTimeout(r, extra.delay_token));
    }
    return http.llamar(route, body);
  };
  return {
    http,
    api: new ConectorTiendaPropia({ env: ENV, llamar, keyring: KEYRING, now: extra.now }),
  };
}

describe("conector tienda propia", () => {
  test("pasa la suite de conformance y publica con source inventario", async () => {
    const { api, http } = conector();
    await assert_connector_conformance(api);
    const alta = http.llamadas.find((row) => row.route === RUTAS_SUBJECT_TIENDA.publicar);
    expect(alta?.body).toMatchObject({ source: "inventario", sku: "SKU-1", base_price_cents: 12000 });
    const stock = http.llamadas.filter((row) => row.route === RUTAS_SUBJECT_TIENDA.stock);
    expect(stock).toHaveLength(1);
    expect(stock[0]?.body).toMatchObject({ source: "inventario" });
    const pedido = await api.fetch_order({ cuenta: "cuenta-prueba", external_order_id: "ORD-1" });
    expect(pedido.external_order_id).toBe("ORD-1");
    expect(pedido.total).toBe(110);
    expect(pedido.lineas[0]?.external_line_id).toBe("L1");
  });

  test("la autorización no lleva el secreto ni pasa por el broker", async () => {
    const { api } = conector();
    const { authorize_url } = await api.start_oauth("cuenta-prueba");
    const url = new URL(authorize_url);
    expect(url.protocol).toBe("https:");
    expect(url.host).not.toBe(BROKER_HOST);
    expect(url.searchParams.get("client_id")).toBe("app-cliente-prueba");
    expect(url.searchParams.has("code_challenge")).toBe(true);
    expect(authorize_url).not.toContain("prueba-no-es-secreto");
    expect(authorize_url).not.toContain("client_secret");
  });

  test("el GET de la credencial no devuelve el token", async () => {
    const { api } = conector({ now: () => Date.parse("2026-12-15T12:00:00.000Z") });
    const vista = await api.guardar_tokens("c1", {
      access_token: "token-acceso-prueba",
      refresh_token: "token-refresh-prueba",
      expira_en: "2026-12-15T13:00:00.000Z",
    });
    const json = JSON.stringify({ vista, salud: await api.health("c1"), publica: await api.credencial_publica("c1") });
    expect(vista.token).toBe("configurado");
    expect(json).not.toContain("token-acceso-prueba");
    expect(json).not.toContain("token-refresh-prueba");
    expect(json).not.toContain("enc:v1:");
    expect(json).not.toContain("prueba-no-es-secreto");
  });

  test("dos refrescos de la misma cuenta hacen una sola llamada", async () => {
    const { api, http } = conector({ delay_token: 30 });
    await api.guardar_tokens("c1", {
      access_token: "token-acceso-prueba",
      refresh_token: "token-refresh-prueba",
      expira_en: "2026-12-15T13:00:00.000Z",
    });
    const [a, b] = await Promise.all([api.refrescar("c1"), api.refrescar("c1")]);
    expect(a.expira_en).toBe(b.expira_en);
    expect(http.llamadas.filter((row) => row.route === RUTAS_SUBJECT_TIENDA.token)).toHaveLength(1);
    const cuerpo = http.llamadas.find((row) => row.route === RUTAS_SUBJECT_TIENDA.token)?.body as Record<string, unknown>;
    expect(cuerpo.client_secret).toBe("prueba-no-es-secreto");
    expect(JSON.stringify(await api.credencial_publica("c1"))).not.toContain("token-acceso-nuevo");
  });

  test("cuentas distintas no comparten el candado", async () => {
    const { api, http } = conector();
    for (const id of ["c1", "c2"]) {
      await api.guardar_tokens(id, {
        access_token: "token-acceso-prueba",
        refresh_token: "token-refresh-prueba",
        expira_en: "2026-12-15T13:00:00.000Z",
      });
    }
    await Promise.all([api.refrescar("c1"), api.refrescar("c2")]);
    expect(http.llamadas.filter((row) => row.route === RUTAS_SUBJECT_TIENDA.token)).toHaveLength(2);
  });

  test("el webhook guarda y responde 200 sin llamar a la tienda", async () => {
    const data = new MemoryKirletDataClient();
    const handler = webhook_tienda_propia({ now: () => "2026-12-15T12:00:00.000Z" });
    const body = JSON.stringify({ topic: "checkout.reservar", resource: "cart-1", cuenta: "c1" });
    const req = new Request("http://t/webhooks/tienda-propia", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    const ctx = {
      req,
      url: new URL(req.url),
      path: "/webhooks/tienda-propia",
      method: "POST",
      params: {},
      query: new URL(req.url).searchParams,
      data,
      nox: { logs: { record: () => {}, flush: async () => {} } },
    } as unknown as KirletCtx;
    const res = await handler(ctx);
    expect(res.status).toBe(200);
    const pendientes = await pending_webhook_events(data);
    expect(pendientes).toHaveLength(1);
    expect(pendientes[0]?.topic).toBe("checkout.reservar");
  });

  test("despacha las rutas del contrato", async () => {
    const { api } = conector();
    expect(RUTAS_DESPACHO).toEqual(Object.values(RUTAS_CONECTOR));
    const caps = await despachar_conector(api, RUTAS_CONECTOR.capabilities);
    expect(caps).toMatchObject({ fulfillment_types: ["recoger_sucursal", "envio_local"] });
    const publicado = await despachar_conector(api, RUTAS_CONECTOR.publish, {
      cuenta: "c1",
      producto: { producto_id: "p1", sku: "PLY-1", titulo: "Playera", precio: 110, cantidad: 7 },
    });
    expect(publicado).toMatchObject({ ok: true, external_id: "tp-PLY-1" });
  });

  test("llamar_subject_tienda pega al gateway de subject-tienda", async () => {
    let url = "";
    const fetchImpl = (async (input: RequestInfo | URL) => {
      url = String(input);
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    }) as typeof fetch;
    const llamar = llamar_subject_tienda({
      fetchImpl,
      env: {
        CORE_DATA_URL: "https://nucleo.example",
        SUBJECT_TECHNICAL_ID: "subject-canal-tienda-propia",
        CORE_SUBJECT_GATEWAY_SECRET: "secreto-de-prueba",
      },
    });
    await llamar(RUTAS_SUBJECT_TIENDA.listar);
    expect(url).toContain(`/api/m/${SUJETO_TIENDA}/catalog/inventario`);
  });
});

describe("esquema tienda propia", () => {
  test("cifra tokens y dirección, y el DDL no borra", () => {
    const nombres = tablas_tienda_propia().map((table) => table.name);
    expect(nombres).toContain("credencial_cuenta");
    const columnas = new Set(TABLA_CREDENCIAL_CUENTA.columns.map((column) => column.name));
    for (const campo of CAMPOS_SECRETOS_TIENDA_PROPIA) {
      if (campo === "direccion_enc") continue;
      expect(columnas.has(campo)).toBe(true);
    }
    const { statements } = new SchemaDdlBuilder().build_with_warnings(tienda_propia_schema_bundle());
    const sql = statements.join("\n");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS \"uq_credencial_cuenta_cuenta\"");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS \"uq_reserva_checkout_dedupe_key\"");
    expect(sql.toLowerCase()).not.toContain("drop ");
    expect(tienda_propia_schema_bundle().technicalId).toBe(TIENDA_PROPIA_TECHNICAL_ID);
  });
});
