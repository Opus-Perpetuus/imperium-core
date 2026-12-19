import { describe, expect, test } from "bun:test";
import { create_token_keyring, decrypt_token } from "./secret-field.js";
import { assert_connector_conformance } from "./connector-conformance.js";
import { ConectorMercadoLibre } from "./mercadolibre-connector.js";
import {
  ENV_ML,
  MercadoLibreError,
  TTL_STATE_MS,
  config_ml_desde_entorno,
  crear_pkce,
  leer_state,
} from "./mercadolibre-oauth.js";
import {
  TOPICOS_ML,
  direccion_vencida,
  modo_factura,
  precio_publicado_ml,
  proponer_vinculos,
} from "./mercadolibre-ml.js";

const SECRETO = "secreto-de-prueba";
const AHORA_0 = Date.parse("2026-12-15T12:00:00.000Z");

type Llamada = { method: string; path: string; search: string; auth: string; body: string; version: string };

function keyring() {
  return create_token_keyring({ current_key_id: "v1", keys: { v1: "llave-de-prueba-mercadolibre" } });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function conector_de(opts: {
  ahora?: () => number;
  tags?: string[];
  on?: (llamada: Llamada) => Response | Promise<Response> | undefined;
  fetch?: ConectorMercadoLibre["config"]["fetch"];
} = {}) {
  const llamadas: Llamada[] = [];
  let refresh_n = 0;
  const fetch: ConectorMercadoLibre["config"]["fetch"] = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    let body = "";
    if (typeof init?.body === "string") body = init.body;
    else if (init?.body instanceof URLSearchParams) body = init.body.toString();
    else if (init?.body instanceof FormData) body = "form";
    const llamada: Llamada = {
      method,
      path: url.pathname,
      search: url.search,
      auth: headers.get("authorization") ?? "",
      body,
      version: headers.get("x-version") ?? "",
    };
    llamadas.push(llamada);
    const propia = await opts.on?.(llamada);
    if (propia) return propia;
    if (opts.fetch) return opts.fetch(input, init);
    if (url.pathname === "/oauth/token") {
      const params = new URLSearchParams(body);
      if (params.get("grant_type") === "refresh_token") {
        refresh_n += 1;
        return json({
          access_token: `access-r${refresh_n}`,
          refresh_token: `refresh-r${refresh_n}`,
          expires_in: 21600,
          user_id: 555,
          scope: "offline_access read write",
        });
      }
      const code = params.get("code") ?? "code";
      const user = code.endsWith("-b") ? 777 : 555;
      return json({
        access_token: `access-${user}`,
        refresh_token: `refresh-${user}`,
        expires_in: 21600,
        user_id: user,
        scope: "offline_access read write",
      });
    }
    if (url.pathname === "/users/me") {
      const user = llamada.auth.includes("777") ? 777 : 555;
      return json({ id: user, tags: user === 777 ? [] : (opts.tags ?? []) }, 200, { "x-ratelimit-remaining": "80" });
    }
    return json({ id: "ok" });
  };
  let ahora = AHORA_0;
  const reloj = opts.ahora ?? (() => ahora);
  const conector = new ConectorMercadoLibre({
    client_id: "app-cliente-prueba",
    client_secret: SECRETO,
    redirect_uri: "https://tenant.example/canal-mercadolibre/oauth/callback",
    application_id: "app-cliente-prueba",
    state_key: "llave-state-prueba",
    keyring: keyring(),
    fetch,
    now: reloj,
    esperar: async () => {},
  });
  return {
    conector,
    llamadas,
    avanzar: (ms: number) => {
      ahora += ms;
    },
  };
}

async function conectar(app: ReturnType<typeof conector_de>, cuenta = "cuenta-prueba", code = "code-a") {
  const oauth = await app.conector.start_oauth(cuenta);
  const state = new URL(oauth.authorize_url).searchParams.get("state") ?? "";
  const vista = await app.conector.completar_oauth({ code, state });
  return { oauth, state, vista };
}

describe("oauth de la app del cliente", () => {
  test("el state dura 10 minutos, va firmado y la URL no pasa por un broker", async () => {
    const app = conector_de();
    const { oauth, state } = await conectar(app);
    const url = new URL(oauth.authorize_url);
    expect(url.protocol).toBe("https:");
    expect(url.host).toBe("auth.mercadolibre.com.mx");
    expect(url.searchParams.get("client_id")).toBe("app-cliente-prueba");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")?.length).toBeGreaterThan(20);
    expect(url.toString().includes(SECRETO)).toBe(false);
    expect(url.host.includes("codice-progressio")).toBe(false);
    const leido = leer_state(state, "llave-state-prueba", AHORA_0 + TTL_STATE_MS);
    expect(leido.cuenta_id).toBe("cuenta-prueba");
    expect(() => leer_state(state, "llave-state-prueba", AHORA_0 + TTL_STATE_MS + 1)).toThrow(MercadoLibreError);
    expect(() => leer_state(`${state}x`, "llave-state-prueba", AHORA_0)).toThrow(MercadoLibreError);
    const pkce = crear_pkce();
    expect(pkce.verifier).not.toBe(pkce.challenge);
  });

  test("un colaborador no deja la cuenta conectada", async () => {
    const app = conector_de({
      on: (llamada) => {
        if (llamada.path === "/oauth/token") return json({ error: "invalid_operator_user_id" }, 400);
        return undefined;
      },
    });
    const oauth = await app.conector.start_oauth("cuenta-prueba");
    const state = new URL(oauth.authorize_url).searchParams.get("state") ?? "";
    await expect(app.conector.completar_oauth({ code: "code-a", state })).rejects.toMatchObject({
      code: "administrador_requerido",
    });
    expect(await app.conector.filas("credencial_cuenta")).toHaveLength(0);
  });

  test("el entorno nombra la variable que falta y no repite el secreto", () => {
    expect(() =>
      config_ml_desde_entorno({
        [ENV_ML.client_secret]: SECRETO,
        [ENV_ML.redirect_uri]: "https://tenant.example/cb",
        [ENV_ML.state_key]: "state",
        [ENV_ML.token_key]: "token",
      }),
    ).toThrow(/ML_CLIENT_ID/);
    try {
      config_ml_desde_entorno({ [ENV_ML.client_secret]: SECRETO });
    } catch (err) {
      expect(String(err).includes(SECRETO)).toBe(false);
    }
  });
});

describe("refresh de un solo uso", () => {
  test("dos refrescos paralelos pegan una sola vez y el siguiente usa el token nuevo", async () => {
    const enviados: string[] = [];
    let espera: Promise<void> = Promise.resolve();
    const app = conector_de({
      on: async (llamada) => {
        if (llamada.path !== "/oauth/token" || !llamada.body.includes("refresh_token")) return undefined;
        const refresh = new URLSearchParams(llamada.body).get("refresh_token") ?? "";
        enviados.push(refresh);
        await espera;
        const n = enviados.length;
        return json({
          access_token: `access-${n}`,
          refresh_token: `refresh-${n}`,
          expires_in: 21600,
          user_id: 555,
        });
      },
    });
    await conectar(app);
    app.avanzar(6 * 60 * 60 * 1000);
    let soltar: () => void = () => {};
    espera = new Promise((resolve) => {
      soltar = resolve;
    });
    const primero = app.conector.health("cuenta-prueba");
    const segundo = app.conector.health("cuenta-prueba");
    await new Promise((resolve) => setTimeout(resolve, 20));
    soltar();
    await Promise.all([primero, segundo]);
    expect(enviados).toEqual(["refresh-555"]);
    app.avanzar(6 * 60 * 60 * 1000);
    await app.conector.health("cuenta-prueba");
    expect(enviados).toEqual(["refresh-555", "refresh-1"]);
    const guardado = (await app.conector.filas("credencial_cuenta"))[0];
    expect(decrypt_token(String(guardado?.refresh_token_enc), keyring())).toBe("refresh-2");
    expect(guardado?.version).toBe(3);
  });

  test("un 500 no quema el refresh y un rechazo sí deja la cuenta para reconectar", async () => {
    let modo: "falla" | "rechazo" | "ok" = "falla";
    const app = conector_de({
      on: (llamada) => {
        if (llamada.path !== "/oauth/token" || !llamada.body.includes("refresh_token")) return undefined;
        if (modo === "falla") return json({ error: "server" }, 503);
        if (modo === "rechazo") return json({ error: "invalid_grant" }, 400);
        return undefined;
      },
    });
    await conectar(app);
    app.avanzar(6 * 60 * 60 * 1000);
    await expect(app.conector.health("cuenta-prueba")).resolves.toMatchObject({ token_ok: false });
    expect((await app.conector.vista_cuenta("cuenta-prueba")).estado).toBe("activa");
    modo = "ok";
    await expect(app.conector.health("cuenta-prueba")).resolves.toMatchObject({ token_ok: true });
    app.avanzar(6 * 60 * 60 * 1000);
    modo = "rechazo";
    await expect(app.conector.health("cuenta-prueba")).resolves.toMatchObject({ token_ok: false });
    expect((await app.conector.vista_cuenta("cuenta-prueba")).estado).toBe("token_vencido");
  });
});

describe("webhooks y missed_feeds", () => {
  const aviso = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      _id: "evt-1",
      resource: "/orders/1",
      user_id: 555,
      topic: "orders_v2",
      application_id: "app-cliente-prueba",
      attempts: 1,
      ...extra,
    });

  test("guarda y responde 200 sin llamar a la API; rechaza otra app o un usuario suelto", async () => {
    let cerrado = false;
    const app = conector_de({
      on: () => {
        if (cerrado) throw new Error("el webhook no llama a la API");
        return undefined;
      },
    });
    await conectar(app);
    cerrado = true;
    const ok = await app.conector.recibir_webhook(aviso());
    expect(ok.status).toBe(200);
    expect(await app.conector.filas("evento_entrante")).toHaveLength(1);
    const otra = await app.conector.recibir_webhook(aviso({ attempts: 2 }));
    expect((otra.body as { duplicate?: boolean }).duplicate).toBe(true);
    expect(await app.conector.filas("evento_entrante")).toHaveLength(1);
    expect((await app.conector.recibir_webhook(aviso({ application_id: "otra-app", _id: "evt-3" }))).status).toBe(401);
    expect((await app.conector.recibir_webhook(aviso({ user_id: 999, _id: "evt-4" }))).status).toBe(401);
    const raro = await app.conector.recibir_webhook(aviso({ topic: "promotions", _id: "evt-5" }));
    expect(raro.status).toBe(200);
    expect((raro.body as { ignored?: boolean }).ignored).toBe(true);
    expect(await app.conector.filas("evento_entrante")).toHaveLength(1);
    for (const topic of TOPICOS_ML) {
      const recibido = await app.conector.recibir_webhook(aviso({ topic, _id: `t-${topic}`, resource: `/${topic}/1` }));
      expect(recibido.status).toBe(200);
    }
    expect(TOPICOS_ML).toHaveLength(8);
  });

  test("missed_feeds repone un aviso que no había llegado", async () => {
    const app = conector_de({
      on: (llamada) => {
        if (!llamada.path.startsWith("/missed_feeds")) return undefined;
        if (llamada.search.includes("topic=items")) {
          return json({
            messages: [
              {
                _id: "miss-item",
                resource: "/items/MLM1",
                user_id: 555,
                topic: "items",
                application_id: "app-cliente-prueba",
              },
            ],
          });
        }
        return json({
          messages: [
            {
              _id: "miss-orden",
              resource: "/orders/9",
              user_id: 555,
              topic: "orders_v2",
              application_id: "app-cliente-prueba",
            },
          ],
        });
      },
    });
    await conectar(app);
    const primero = await app.conector.recuperar_perdidos();
    expect(primero.guardados).toBe(2);
    const segundo = await app.conector.recuperar_perdidos();
    expect(segundo.guardados).toBe(0);
    expect(segundo.duplicados).toBe(2);
    const temas = (await app.conector.filas("evento_entrante")).map((fila) => fila.topic);
    expect(temas).toContain("orders_v2");
    expect(temas).toContain("items");
  });
});

describe("publicaciones, stock y precio", () => {
  test("vincula por código o GTIN y conserva el inventory_id de Full", () => {
    const propuesta = proponer_vinculos(
      [
        {
          id: "MLM1",
          seller_custom_field: "PLY-1",
          inventory_id: "INV-FULL",
          user_product_id: "UP1",
          shipping: { logistic_type: "fulfillment" },
          attributes: [{ id: "GTIN", value_name: "750111" }],
        },
        {
          id: "MLM2",
          attributes: [{ id: "GTIN", value_name: "750222" }],
          variations: [
            { id: 7, inventory_id: "INV-VAR", attributes: [{ id: "SELLER_SKU", value_name: "SIN-MATCH" }] },
          ],
        },
      ],
      [
        { producto_id: "p1", codigo: "PLY-1", gtin: "750000" },
        { producto_id: "p2", codigo: "OTRO", gtin: "750222" },
      ],
    );
    expect(propuesta.vinculados.map((fila) => [fila.producto_id, fila.origen, fila.inventory_id, fila.logistica])).toEqual([
      ["p1", "auto_codigo", "INV-FULL", "full"],
      ["p2", "auto_gtin", "INV-VAR", "me2"],
    ]);
    expect(precio_publicado_ml(100, 10)).toBe(110);
    expect(precio_publicado_ml(99.4, 0)).toBe(99);
    expect(modo_factura(true)).toBe("individual");
    expect(modo_factura(false)).toBe("global");
  });

  test("importa, empuja stock con x-version y precio redondeado a pesos", async () => {
    let stock_puts = 0;
    const app = conector_de({
      tags: ["warehouse_management"],
      on: (llamada) => {
        if (llamada.path === "/users/555/items/search") return json({ results: ["MLM1", "MLM2"], scroll_id: "" });
        if (llamada.path === "/items" && llamada.method === "GET") {
          return json([
            {
              code: 200,
              body: {
                id: "MLM1",
                seller_custom_field: "PLY-1",
                inventory_id: "INV-FULL",
                user_product_id: "UP1",
                shipping: { logistic_type: "fulfillment" },
              },
            },
            { code: 200, body: { id: "MLM2", attributes: [{ id: "GTIN", value_name: "750222" }] } },
          ]);
        }
        if (llamada.path.endsWith("/stock/type/seller_warehouse") && llamada.method === "GET") {
          return json(
            { locations: [{ type: "seller_warehouse", store_id: "S1", network_node_id: "N1", quantity: 1 }] },
            200,
            { "x-version": stock_puts === 0 ? "1" : "2" },
          );
        }
        if (llamada.path.endsWith("/stock/type/seller_warehouse") && llamada.method === "PUT") {
          stock_puts += 1;
          if (stock_puts === 1) return json({ error: "conflict" }, 409);
          expect(llamada.version).toBe("2");
          expect(JSON.parse(llamada.body).locations).toEqual([{ store_id: "S1", network_node_id: "N1", quantity: 4 }]);
          return json({ ok: true }, 200, { "x-version": "3" });
        }
        if (llamada.method === "PUT" && llamada.path === "/items/MLM2") {
          expect(JSON.parse(llamada.body)).toEqual({ price: 110 });
          return json({ id: "MLM2", price: 110 });
        }
        return undefined;
      },
    });
    await conectar(app);
    const job = await app.conector.import_listings("cuenta-prueba");
    const resultado = await app.conector.correr_importacion(job.job_id, [
      { producto_id: "p1", codigo: "PLY-1" },
      { producto_id: "p2", codigo: "X", gtin: "750222" },
    ]);
    expect(resultado.vinculados).toHaveLength(2);
    expect(resultado.vinculados.find((fila) => fila.external_id === "MLM1")?.inventory_id).toBe("INV-FULL");
    const stock = await app.conector.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "MLM1", cantidad: 4, version: "v1" }],
      idempotency_key: "stock-1",
    });
    expect(stock).toEqual({ ok: true });
    const repetido = await app.conector.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "MLM1", cantidad: 9, version: "v2" }],
      idempotency_key: "stock-1",
    });
    expect(repetido.repetido).toBe(true);
    expect(stock_puts).toBe(2);
    const precio = await app.conector.push_price({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "MLM2", precio: 109.6 }],
    });
    expect(precio.ok).toBe(true);
  });

  test("sin multiorigen el stock va por PUT /items", async () => {
    const app = conector_de({
      on: (llamada) => {
        if (llamada.method === "PUT" && llamada.path === "/items/MLM9") {
          expect(JSON.parse(llamada.body)).toEqual({ available_quantity: 3 });
          return json({ id: "MLM9" });
        }
        return undefined;
      },
    });
    await conectar(app);
    const puesto = await app.conector.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "MLM9", cantidad: 3 }],
    });
    expect(puesto.ok).toBe(true);
    expect(app.llamadas.some((llamada) => llamada.path.includes("user-products"))).toBe(false);
  });

  test("publica una familia como User Products, una variante por ítem", async () => {
    const cuerpos: Array<Record<string, unknown>> = [];
    const app = conector_de({
      on: (llamada) => {
        if (llamada.path.startsWith("/sites/MLM/domain_discovery/search")) {
          return json([{ category_id: "MLM4400", category_name: "Playeras" }]);
        }
        if (llamada.method === "POST" && llamada.path === "/items") {
          const cuerpo = JSON.parse(llamada.body) as Record<string, unknown>;
          cuerpos.push(cuerpo);
          return json({ id: `MLM-${cuerpos.length}` });
        }
        return undefined;
      },
    });
    await conectar(app);
    const publicado = await app.conector.publicar_familia({
      cuenta: "cuenta-prueba",
      family_name: "Sportoc Marino",
      variantes: [
        { producto_id: "p1", sku: "PLY-M", titulo: "Playera M", precio: 199.2, cantidad: 2, atributos: { talla: "M" } },
        { producto_id: "p2", sku: "PLY-G", titulo: "Playera G", precio: 199.2, cantidad: 1, gtin: "750333", atributos: { talla: "G" } },
      ],
    });
    expect(publicado.external_ids).toEqual(["MLM-1", "MLM-2"]);
    expect(cuerpos.every((cuerpo) => cuerpo.family_name === "Sportoc Marino" && cuerpo.category_id === "MLM4400")).toBe(true);
    expect(cuerpos[0]?.price).toBe(199);
    const atributos = cuerpos[1]?.attributes as Array<{ id: string; value_name: string }>;
    expect(atributos.map((fila) => fila.id)).toEqual(["SELLER_SKU", "GTIN", "TALLA"]);
  });
});

describe("pedidos, etiquetas, factura, bandeja y postventa", () => {
  function orden(status = "paid") {
    return {
      id: "ORD-1",
      status,
      pack_id: 900,
      currency_id: "MXN",
      total_amount: 199,
      buyer: { first_name: "Ana", last_name: "Pérez" },
      shipping: { id: 55 },
      order_items: [{ item: { id: "MLM1", seller_sku: "PLY-1" }, quantity: 1, unit_price: 199 }],
      payments: [{ marketplace_fee: 20, shipping_cost: 40 }],
    };
  }

  test("el pedido no devuelve la calle y la etiqueta ME2 sale en PDF o ZPL; Flex no la pide", async () => {
    let logistic = "drop_off";
    const app = conector_de({
      on: (llamada) => {
        if (llamada.path === "/orders/ORD-1") return json(orden());
        if (llamada.path === "/shipments/55") {
          return json({
            id: 55,
            status: "ready_to_ship",
            substatus: "ready_to_print",
            mode: logistic === "self_service" ? "me1" : "me2",
            logistic_type: logistic,
            receiver_address: { street_name: "Calle Secreta", street_number: "10", zip_code: "44100", city: { name: "Guadalajara" } },
          });
        }
        if (llamada.path === "/shipment_labels") {
          return new Response("PDF-ETIQUETA", { status: 200, headers: { "content-type": "application/pdf" } });
        }
        return undefined;
      },
    });
    await conectar(app);
    const pedido = await app.conector.fetch_order({ cuenta: "cuenta-prueba", external_order_id: "ORD-1" });
    expect(pedido.comprador_min).toEqual({ nombre: "Ana Pérez", ciudad: "Guadalajara", cp: "44100" });
    expect(pedido.pack_id).toBe("900");
    expect(JSON.stringify(pedido).includes("Calle Secreta")).toBe(false);
    const cifrada = (await app.conector.filas("pedido_direccion_ml"))[0]?.direccion_enc;
    expect(String(cifrada).startsWith("enc:v1:")).toBe(true);
    expect(decrypt_token(String(cifrada), keyring())).toContain("Calle Secreta");
    const pdf = await app.conector.ship({ cuenta: "cuenta-prueba", pedido: "ORD-1", etiqueta: "pdf" });
    expect(pdf.ok).toBe(true);
    expect(new TextDecoder().decode(app.conector.ultima_etiqueta ?? new Uint8Array())).toBe("PDF-ETIQUETA");
    expect(app.llamadas.some((llamada) => llamada.search.includes("response_type=pdf"))).toBe(true);
    app.conector.ultima_etiqueta = null;
    await app.conector.ship({ cuenta: "cuenta-prueba", pedido: "ORD-1", etiqueta: "zpl" });
    expect(app.llamadas.some((llamada) => llamada.search.includes("response_type=zpl2"))).toBe(true);
    const antes = app.llamadas.filter((llamada) => llamada.path === "/shipment_labels").length;
    logistic = "self_service";
    const flex = await app.conector.ship({ cuenta: "cuenta-prueba", pedido: "ORD-1", guia: "FLEX-1" });
    expect(flex.ok).toBe(true);
    expect(app.llamadas.filter((llamada) => llamada.path === "/shipment_labels").length).toBe(antes);
  });

  test("sube el CFDI del pack y rechaza un PDF de más de 1 MB", async () => {
    const app = conector_de({
      on: (llamada) => {
        if (llamada.path === "/orders/ORD-1") return json(orden());
        if (llamada.path === "/shipments/55") return json({ id: 55, status: "delivered", logistic_type: "drop_off", mode: "me2" });
        if (llamada.path === "/packs/900/fiscal_documents") {
          expect(llamada.body).toBe("form");
          return json({ id: "fd-1" }, 201);
        }
        return undefined;
      },
    });
    await conectar(app);
    const factura = await app.conector.invoice({
      cuenta: "cuenta-prueba",
      pedido: "ORD-1",
      pdf_ref: "pdf-prueba",
      xml_ref: "xml-prueba",
    });
    expect(factura.ok).toBe(true);
    app.conector.config.leer_archivo = () => new Uint8Array(1_000_001);
    await expect(
      app.conector.invoice({ cuenta: "cuenta-prueba", pedido: "ORD-1", pdf_ref: "grande", xml_ref: "xml" }),
    ).rejects.toMatchObject({ code: "pdf_demasiado_grande" });
  });

  test("la bandeja responde a mano y el reclamo clasifica cancelación o devolución", async () => {
    const app = conector_de({
      on: (llamada) => {
        if (llamada.method === "POST" && llamada.path === "/answers") {
          expect(JSON.parse(llamada.body)).toEqual({ question_id: "42", text: "Sí, hay talla M" });
          return json({ id: 42 });
        }
        if (llamada.path === "/post-purchase/v1/claims/7") {
          return json({ id: 7, type: "return", status: "opened", resource_id: "ORD-1" });
        }
        if (llamada.path === "/post-purchase/v1/claims/8") {
          return json({ id: 8, type: "cancel_purchase", status: "closed", resource_id: "ORD-2" });
        }
        if (llamada.path.endsWith("/returns")) return json({ id: "dev-1" });
        if (llamada.path.endsWith("/allow-return")) return json({ ok: true });
        if (llamada.path.includes("/messages/packs/")) {
          expect(JSON.parse(llamada.body).text).toBe("Sale hoy");
          return json({ id: "msg-1" });
        }
        return undefined;
      },
    });
    await conectar(app);
    await expect(app.conector.responder_pregunta({ cuenta: "cuenta-prueba", question_id: "42", texto: "  " })).rejects.toMatchObject({
      code: "respuesta_vacia",
    });
    const pregunta = await app.conector.responder_pregunta({
      cuenta: "cuenta-prueba",
      question_id: "42",
      texto: "Sí, hay talla M",
    });
    expect(pregunta.ok).toBe(true);
    const mensaje = await app.conector.responder_mensaje({
      cuenta: "cuenta-prueba",
      pack_id: "900",
      buyer_id: "42",
      texto: "Sale hoy",
    });
    expect(mensaje.ok).toBe(true);
    const devolucion = await app.conector.leer_reclamo("cuenta-prueba", "7");
    expect(devolucion.estado_hub).toBe("en_reclamo");
    const cancelacion = await app.conector.leer_reclamo("cuenta-prueba", "8");
    expect(cancelacion.estado_hub).toBe("cancelado");
    expect((await app.conector.permitir_devolucion("cuenta-prueba", "7")).ok).toBe(true);
  });

  test("la dirección cifrada se borra a los 90 días del cierre y nunca sale en la vista", async () => {
    const app = conector_de({
      on: (llamada) => {
        if (llamada.path === "/orders/ORD-1") return json(orden("cancelled"));
        if (llamada.path === "/shipments/55") {
          return json({
            id: 55,
            status: "cancelled",
            logistic_type: "drop_off",
            mode: "me2",
            receiver_address: { street_name: "Calle Secreta", street_number: "10", zip_code: "44100", city: { name: "Guadalajara" } },
          });
        }
        return undefined;
      },
    });
    await conectar(app);
    await app.conector.leer_pedido("cuenta-prueba", "ORD-1");
    const vista = await app.conector.vista_cuenta("cuenta-prueba");
    expect(JSON.stringify(vista).includes("access-555")).toBe(false);
    expect(JSON.stringify(vista).includes(SECRETO)).toBe(false);
    expect(JSON.stringify(vista).includes("enc:v1:")).toBe(false);
    expect(JSON.stringify(await app.conector.filas("credencial_cuenta")).includes(SECRETO)).toBe(false);
    expect(JSON.stringify(await app.conector.filas("bitacora_ml")).includes(SECRETO)).toBe(false);
    const fila = (await app.conector.filas("pedido_direccion_ml"))[0];
    expect(String(fila?.direccion_enc).startsWith("enc:v1:")).toBe(true);
    const dia = 24 * 60 * 60 * 1000;
    expect(direccion_vencida(String(fila?.cerrado_en), AHORA_0 + 89 * dia)).toBe(false);
    expect(direccion_vencida(String(fila?.cerrado_en), AHORA_0 + 91 * dia)).toBe(true);
    app.avanzar(89 * dia);
    expect(await app.conector.purgar_direcciones()).toBe(0);
    app.avanzar(2 * dia);
    expect(await app.conector.purgar_direcciones()).toBe(1);
    expect((await app.conector.filas("pedido_direccion_ml"))[0]?.direccion_enc).toBeNull();
  });
});

describe("conformance del contrato", () => {
  test("el conector de Mercado Libre pasa la suite", async () => {
    const app = conector_de({
      on: (llamada) => {
        if (llamada.path === "/orders/ORD-1") {
          return json({
            id: "ORD-1",
            status: "paid",
            pack_id: "900",
            currency_id: "MXN",
            total_amount: 199,
            buyer: { first_name: "Ana", last_name: "Pérez" },
            shipping: { id: "55" },
            order_items: [{ item: { id: "MLM1", seller_sku: "PLY-1" }, quantity: 1, unit_price: 199 }],
          });
        }
        if (llamada.path === "/shipments/55") {
          return json({
            id: "55",
            status: "ready_to_ship",
            substatus: "ready_to_print",
            mode: "me2",
            logistic_type: "drop_off",
            receiver_address: { zip_code: "44100", city: { name: "Guadalajara" } },
          });
        }
        if (llamada.path === "/shipment_labels") return new Response("pdf", { status: 200 });
        if (llamada.path.startsWith("/sites/MLM/domain_discovery")) return json([{ category_id: "MLM1" }]);
        if (llamada.method === "POST" && llamada.path === "/items") return json({ id: "MLM-NUEVO" });
        if (llamada.method === "PUT") return json({ ok: true });
        if (llamada.path.startsWith("/packs/") && llamada.path.endsWith("/fiscal_documents")) return json({ id: "fd" }, 201);
        return undefined;
      },
    });
    await conectar(app);
    await assert_connector_conformance(app.conector, { cuenta: "cuenta-prueba" });
  });
});
