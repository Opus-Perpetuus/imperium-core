import { describe, expect, test } from "bun:test";
import { MemoryKirletDataClient } from "./memory-data-client.js";
import { SchemaDdlBuilder } from "./schema.js";
import { create_token_keyring } from "./secret-field.js";
import { assert_connector_conformance } from "./connector-conformance.js";
import { ConectorAmazon, type AmazonFetch, type LectorSqs, type MensajeSqs } from "./amazon-conector.js";
import {
  ENV_AMAZON,
  config_desde_entorno,
  type ConfigAmazon,
} from "./amazon-lwa.js";
import {
  amazon_schema_bundle,
  CAMPOS_SECRETOS_AMAZON,
  MAX_CUENTAS_AMAZON,
  PERMISOS_AMAZON,
} from "./amazon-schema.js";
import { firmar_sigv4, precio_publicado_mxn, url_busqueda_pedidos } from "./amazon-spapi.js";

const SECRETO = "secreto-de-prueba-no-real";
const KEYRING = create_token_keyring({
  keys: { v1: "material-de-prueba-no-es-secreto" },
  current_key_id: "v1",
});

const CONFIG: ConfigAmazon = {
  client_id: "app-cliente-prueba",
  client_secret: SECRETO,
  application_id: "amzn1.sellerapps.app.prueba",
  redirect_uri: "https://tenant.example/canal-amazon/oauth/callback",
  borrador: true,
  seller_central: "https://sellercentral.amazon.com.mx",
};

function json_response(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const text = body == null ? "" : JSON.stringify(body);
  return new Response(text, { status, headers });
}

function orden_prueba(parcial: Record<string, unknown> = {}) {
  return {
    order: {
      orderId: "ORD-1",
      orderStatus: "UNSHIPPED",
      buyer: { buyerName: "Ana Pérez" },
      recipient: { deliveryAddress: { city: "Guadalajara", postalCode: "44100" } },
      orderTotal: { amount: "199.00", currencyCode: "MXN" },
      fulfillment: { fulfilledBy: "MERCHANT" },
      orderItems: [{ orderItemId: "L1", sellerSku: "SKU-1", quantityOrdered: 1, unitPrice: 199 }],
      tax: { taxInvoicing: { buyerInvoicePreference: "NONE" } },
      ...parcial,
    },
  };
}

function doble(extra?: (url: string, body: string) => Response | null): AmazonFetch {
  return async (url, init) => {
    const body = String(init?.body ?? "");
    const especial = extra?.(url, body);
    if (especial) return especial;
    if (url.includes("/auth/o2/token")) {
      return json_response(200, {
        access_token: "Atza|acceso",
        refresh_token: "Atzr|nuevo",
        expires_in: 3600,
        token_type: "bearer",
      });
    }
    if (url.includes("/orders/2026-01-01/orders/ORD-1")) return json_response(200, orden_prueba());
    if (url.includes("/shipmentConfirmation")) return new Response(null, { status: 204 });
    if (url.includes("/listings/2021-08-01/items/")) {
      return json_response(200, { sku: "ok", status: "ACCEPTED" }, { "x-amzn-RateLimit-Limit": "2" });
    }
    return json_response(200, {});
  };
}

function conector(opts: { fetch?: AmazonFetch; cuentas?: number; borrador?: boolean } = {}) {
  const cuentas = Array.from({ length: opts.cuentas ?? 1 }, (_, i) => ({
    id: i === 0 ? "cuenta-prueba" : `cuenta-${i}`,
    selling_partner_id: `A3EJEMPLO${i}`,
    refresh_token: "Atzr|prueba",
    access_token: "Atza|vigente",
    expira_en: new Date(Date.now() + 3_600_000).toISOString(),
  }));
  return new ConectorAmazon({
    config: { ...CONFIG, borrador: opts.borrador ?? true },
    data: new MemoryKirletDataClient(),
    keyring: KEYRING,
    fetch: opts.fetch ?? doble(),
    cuentas,
  });
}

describe("conector Amazon MX", () => {
  test("pasa la suite de conformance del contrato", async () => {
    const amazon = conector();
    await assert_connector_conformance(amazon);
    const autoriza = new URL((await amazon.start_oauth("cuenta-prueba")).authorize_url);
    expect(autoriza.hostname).toBe("sellercentral.amazon.com.mx");
    expect(autoriza.searchParams.get("application_id")).toBe(CONFIG.application_id);
    expect(autoriza.searchParams.get("version")).toBe("beta");
    expect(autoriza.toString()).not.toContain(SECRETO);
    const state = autoriza.searchParams.get("state") ?? "";
    const payload = JSON.parse(Buffer.from(state.split(".")[0] ?? "", "base64url").toString("utf8"));
    expect(payload.verifier).toBeUndefined();
    expect(payload.code_verifier).toBeUndefined();
    const stock = amazon.llamadas.filter((llamada) => llamada.method === "PATCH" && llamada.body.includes("fulfillment_availability"));
    expect(stock).toHaveLength(1);
    expect(stock[0]?.body).toContain('"quantity":4');
    expect(stock[0]?.body).not.toContain('"quantity":9');
    const pedido = amazon.llamadas.find((llamada) => llamada.url.includes("/orders/2026-01-01/orders/ORD-1"));
    expect(pedido?.url).not.toContain("BUYER");
    expect(pedido?.url).not.toContain("RECIPIENT");
    const token = amazon.llamadas.find((llamada) => llamada.url.includes("/auth/o2/token"));
    expect(token).toBeUndefined();
  });

  test("el intercambio LWA no manda code_verifier y la vista no devuelve el token", async () => {
    const amazon = conector({ cuentas: 0 });
    const autoriza = new URL((await amazon.start_oauth("cuenta-nueva")).authorize_url);
    await amazon.completar_oauth({
      state: autoriza.searchParams.get("state") ?? "",
      code: "spapi-oauth-code-prueba",
      selling_partner_id: "A3NUEVA",
    });
    const token = amazon.llamadas.find((llamada) => llamada.url.includes("/auth/o2/token"));
    expect(token?.body).toContain("grant_type=authorization_code");
    expect(token?.body).not.toContain("code_verifier");
    expect(token?.url).not.toContain(SECRETO);
    const vista = await amazon.vista("cuenta-nueva");
    const serial = JSON.stringify(vista);
    expect(serial).not.toContain("Atzr|");
    expect(serial).not.toContain("Atza|");
    expect(serial).not.toContain("enc:v1");
    expect(serial).not.toContain(SECRETO);
    expect(vista?.access_token_enc).toBe("configurado");
    expect(vista?.refresh_token_enc).toBe("configurado");
  });

  test("la app en producción no manda version=beta y el cupo es 25", async () => {
    const publicada = conector({ borrador: false });
    const url = new URL((await publicada.start_oauth("cuenta-prueba")).authorize_url);
    expect(url.searchParams.get("version")).toBeNull();
    const llena = conector({ cuentas: MAX_CUENTAS_AMAZON });
    await expect(llena.start_oauth("cuenta-26")).rejects.toThrow(/25/);
    const reauth = await llena.start_oauth("cuenta-prueba");
    expect(reauth.authorize_url).toContain("sellercentral.amazon.com.mx");
  });

  test("dos refrescos de la misma cuenta comparten un solo POST", async () => {
    let posts = 0;
    let soltar: () => void = () => {};
    const espera = new Promise<void>((resolve) => {
      soltar = resolve;
    });
    const amazon = new ConectorAmazon({
      config: CONFIG,
      data: new MemoryKirletDataClient(),
      keyring: KEYRING,
      ahora: () => new Date("2026-12-15T12:00:00.000Z"),
      cuentas: [
        {
          id: "cuenta-prueba",
          selling_partner_id: "A3EJEMPLO",
          refresh_token: "Atzr|prueba",
          access_token: "Atza|viejo",
          expira_en: "2020-01-01T00:00:00.000Z",
        },
      ],
      fetch: async (url) => {
        if (url.includes("/auth/o2/token")) {
          posts += 1;
          await espera;
          return json_response(200, { access_token: "Atza|nuevo", expires_in: 3600, token_type: "bearer" });
        }
        return json_response(200, { status: "ACCEPTED" });
      },
    });
    const a = amazon.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "sku-a", cantidad: 1 }],
      idempotency_key: "refresco-a",
    });
    const b = amazon.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "sku-b", cantidad: 2 }],
      idempotency_key: "refresco-b",
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(posts).toBe(1);
    soltar();
    await Promise.all([a, b]);
    const refresh = amazon.llamadas.filter((llamada) => llamada.body.includes("grant_type=refresh_token"));
    expect(refresh).toHaveLength(1);
    expect(refresh[0]?.body).not.toContain("code_verifier");
  });

  test("el stock repetido por valor absoluto no vuelve a llamar listings", async () => {
    const amazon = conector();
    await amazon.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "sku-1", cantidad: 4 }],
      idempotency_key: "abs-1",
    });
    const antes = amazon.llamadas.filter((llamada) => llamada.url.includes("/listings/")).length;
    const segundo = await amazon.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "sku-1", cantidad: 4 }],
      idempotency_key: "abs-2",
    });
    expect(segundo.repetido).toBeUndefined();
    expect(amazon.llamadas.filter((llamada) => llamada.url.includes("/listings/")).length).toBe(antes);
    await amazon.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "sku-1", cantidad: 5 }],
      idempotency_key: "abs-3",
    });
    const parches = amazon.llamadas.filter((llamada) => llamada.body.includes("fulfillment_availability"));
    expect(parches.map((llamada) => llamada.body.includes('"quantity":5'))).toContain(true);
  });

  test("publica padre e hijo cuando hay talla y color", async () => {
    const amazon = conector();
    const publicado = await amazon.publish({
      cuenta: "cuenta-prueba",
      producto: {
        producto_id: "p1",
        sku: "PLY-M-AZUL",
        titulo: "Playera",
        precio: 249,
        cantidad: 3,
        familia: "Playera",
        atributos: { talla: "M", color: "Azul" },
      },
    });
    expect(publicado.external_id).toBe("PLY-M-AZUL");
    const altas = amazon.llamadas.filter((llamada) => llamada.method === "PUT");
    expect(altas).toHaveLength(2);
    expect(altas[0]?.url).toContain("PARENT-Playera");
    expect(altas[1]?.body).toContain("SIZE/COLOR");
    expect(altas[1]?.body).toContain("parent_sku");
  });

  test("pide el pedido sin rol restringido y reintenta si TAX responde 403", async () => {
    let pedidos = 0;
    const amazon = conector({
      fetch: doble((url) => {
        if (!url.includes("/orders/2026-01-01/orders/")) return null;
        pedidos += 1;
        if (url.includes("TAX")) return json_response(403, { errors: [{ code: "Unauthorized" }] });
        return json_response(200, orden_prueba({ tax: undefined }));
      }),
    });
    const pedido = await amazon.fetch_order({ cuenta: "cuenta-prueba", external_order_id: "ORD-1" });
    expect(pedidos).toBe(2);
    expect(pedido.facturacion).toBe("global");
    expect(pedido.comprador_min.nombre).toBe("Ana Pérez");
    const urls = amazon.llamadas.filter((llamada) => llamada.url.includes("/orders/2026-01-01/"));
    expect(urls.every((llamada) => !llamada.url.includes("BUYER") && !llamada.url.includes("RECIPIENT"))).toBe(true);
  });

  test("FBA no confirma envío MFN y la factura queda local", async () => {
    const amazon = conector({
      fetch: doble((url) => {
        if (url.includes("/orders/2026-01-01/orders/FBA-1")) {
          return json_response(200, orden_prueba({
            orderId: "FBA-1",
            fulfillment: { fulfilledBy: "AMAZON" },
            tax: { taxInvoicing: { buyerInvoicePreference: "INDIVIDUAL" } },
          }));
        }
        return null;
      }),
    });
    const pedido = await amazon.fetch_order({ cuenta: "cuenta-prueba", external_order_id: "FBA-1" });
    expect(pedido.logistica).toBe("fba");
    expect(pedido.facturacion).toBe("individual");
    const antes = amazon.llamadas.length;
    await amazon.ship({ cuenta: "cuenta-prueba", pedido: "FBA-1", guia: "TBA1" });
    expect(amazon.llamadas.length).toBe(antes);
    await amazon.invoice({ cuenta: "cuenta-prueba", pedido: "FBA-1", pdf_ref: "pdf", xml_ref: "xml" });
    expect(amazon.llamadas.length).toBe(antes);
  });

  test("el lector SQS guarda y acusa sin llamar a la API", async () => {
    const amazon = conector({
      fetch: () => {
        throw new Error("el lector no llama a la API");
      },
    });
    const aviso = JSON.stringify({
      NotificationType: "ORDER_CHANGE",
      Payload: { OrderChangeNotification: { SellerId: "A3EJEMPLO0", AmazonOrderId: "702-1" } },
      NotificationMetadata: { NotificationId: "amzn1.notify.1" },
    });
    const mensajes: MensajeSqs[] = [
      { message_id: "m1", body: aviso, receipt_handle: "h1" },
      { message_id: "m2", body: aviso, receipt_handle: "h2" },
    ];
    const borrados: string[] = [];
    const lector: LectorSqs = {
      async recibir() {
        return mensajes;
      },
      async borrar(receipt_handle: string) {
        borrados.push(receipt_handle);
      },
    };
    const resultado = await amazon.ingerir_avisos(lector);
    expect(resultado).toEqual({ guardados: 1, duplicados: 1 });
    expect(borrados).toEqual(["h1", "h2"]);
    expect(amazon.llamadas).toHaveLength(0);
  });

  test("sondea pedidos con un solo filtro de fecha", async () => {
    const amazon = conector();
    await amazon.sondear_pedidos("cuenta-prueba", "2026-12-01T00:00:00Z");
    const url = amazon.llamadas.find((llamada) => llamada.url.includes("/orders/2026-01-01/orders?"))?.url ?? "";
    expect(url).toContain("lastUpdatedAfter=");
    expect(url).not.toContain("createdAfter=");
    expect(() =>
      url_busqueda_pedidos("https://sellingpartnerapi-na.amazon.com", {
        createdAfter: "2026-12-01T00:00:00Z",
        lastUpdatedAfter: "2026-12-01T00:00:00Z",
      }),
    ).toThrow(/exactamente uno/);
  });

  test("lee inventario FBA y liquidaciones", async () => {
    const amazon = conector({
      fetch: async (url) => {
        if (url.includes("/fba/inventory/")) {
          return json_response(200, {
            payload: {
              inventorySummaries: [
                { sellerSku: "SKU-1", inventoryDetails: { fulfillableQuantity: 7 } },
              ],
            },
          });
        }
        if (url.includes("/finances/")) {
          return json_response(200, {
            transactions: [
              {
                transactionId: "txn-1",
                transactionType: "Shipment",
                transactionStatus: "Released",
                postedDate: "2026-12-10T00:00:00Z",
                totalAmount: { currencyAmount: 199, currencyCode: "MXN" },
                relatedIdentifiers: [
                  { relatedIdentifierName: "ORDER_ID", relatedIdentifierValue: "ORD-1" },
                  { relatedIdentifierName: "SETTLEMENT_ID", relatedIdentifierValue: "SET-1" },
                ],
                breakdowns: [
                  { breakdownType: "Commission", breakdownAmount: { currencyAmount: -29.85, currencyCode: "MXN" } },
                ],
              },
            ],
          });
        }
        return json_response(200, {});
      },
    });
    expect(await amazon.inventario_fba("cuenta-prueba")).toEqual([{ sku: "SKU-1", fulfillable: 7 }]);
    const filas = await amazon.liquidaciones("cuenta-prueba", "2026-12-01T00:00:00Z");
    expect(filas[0]).toMatchObject({
      transaction_id: "txn-1",
      settlement_id: "SET-1",
      order_id: "ORD-1",
      comisiones: 29.85,
      moneda: "MXN",
    });
  });

  test("suscribe la cola sin guardar el secreto y el entorno no lo filtra al error", async () => {
    const amazon = new ConectorAmazon({
      config: { ...CONFIG, sqs_arn: "arn:aws:sqs:us-east-1:000000000000:cola-prueba" },
      data: new MemoryKirletDataClient(),
      keyring: KEYRING,
      cuentas: [
        {
          id: "cuenta-prueba",
          selling_partner_id: "A3EJEMPLO0",
          refresh_token: "Atzr|prueba",
          access_token: "Atza|vigente",
          expira_en: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ],
      fetch: async (url, init) => {
        const body = String(init?.body ?? "");
        if (url.includes("/auth/o2/token")) {
          expect(body).toContain("sellingpartnerapi%3A%3Anotifications");
          expect(body).not.toContain("code_verifier");
          return json_response(200, { access_token: "Atza|grantless", expires_in: 3600 });
        }
        if (url.endsWith("/destinations")) return json_response(200, { payload: { destinationId: "dest-1" } });
        return json_response(200, { payload: { subscriptionId: "sub-1" } });
      },
    });
    const alta = await amazon.asegurar_suscripciones("cuenta-prueba");
    expect(alta.destination_id).toBe("dest-1");
    expect((await amazon.health("cuenta-prueba")).webhooks_ok).toBe(true);
    const sin_cola = conector();
    await expect(sin_cola.asegurar_suscripciones("cuenta-prueba")).rejects.toThrow("AMAZON_SQS_QUEUE_ARN");
    expect(() =>
      config_desde_entorno({
        [ENV_AMAZON.client_secret]: SECRETO,
        [ENV_AMAZON.application_id]: "app",
        [ENV_AMAZON.redirect_uri]: "https://tenant.example/cb",
      }),
    ).toThrow(`Falta la variable de entorno ${ENV_AMAZON.client_id}`);
    try {
      config_desde_entorno({ [ENV_AMAZON.client_secret]: SECRETO });
    } catch (err) {
      expect(String(err)).not.toContain(SECRETO);
    }
  });

  test("firma SigV4 el GET de ejemplo con host y x-amz-date", () => {
    const firma = firmar_sigv4({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      access_key: "AKIAIOSFODNN7EXAMPLE",
      secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "iam",
      amz_date: "20150830T123600Z",
    });
    expect(firma.authorization).toContain(
      "Signature=dad145687cde2dbf9684236b386711320b5997e4d31b3b5efe762858f46cc755",
    );
    expect(firma.authorization).toContain("SignedHeaders=host;x-amz-date");
  });

  test("el esquema no declara permisos de credencial ni borra tablas", () => {
    expect(PERMISOS_AMAZON.some((permiso) => permiso.id.includes("credencial"))).toBe(false);
    const { statements } = new SchemaDdlBuilder().build_with_warnings(amazon_schema_bundle());
    const sql = statements.join("\n");
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS "subject_canal_amazon"');
    expect(sql).toContain("credencial_cuenta");
    expect(sql.toLowerCase()).not.toContain("drop ");
    for (const campo of CAMPOS_SECRETOS_AMAZON) expect(sql).toContain(campo);
    expect(precio_publicado_mxn(100, 16)).toBe(116);
    expect(precio_publicado_mxn(10.4, 0)).toBe(10);
  });
});
