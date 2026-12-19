import { describe, expect, test } from "bun:test";
import { create_token_keyring, encrypt_token } from "./secret-field.js";
import { MemoryKirletDataClient } from "./memory-data-client.js";
import { ConectorMercadoLibre } from "./mercadolibre-connector.js";
import { inventarios_de_item } from "./mercadolibre-ml.js";
import { mercadolibre_schema_bundle } from "./mercadolibre-schema.js";
import {
  BARRIDO_FULL_MS,
  alerta_sobreenvio,
  avanzar_envio_full,
  config_full,
  crear_envio_full,
  cuadra_snapshot,
  detectar_inbound_id,
  diferencias_linea,
  excel_envio_full,
  filas_excel_full,
  fuera_de_medida,
  parsear_snapshot,
  recolectar_operaciones,
  sugerir_reabasto,
  toca_barrido,
  toca_snapshot,
  transito_vencido,
  venta_diaria_ajustada,
} from "./mercadolibre-full.js";

const AHORA = Date.parse("2026-12-15T12:00:00.000Z");

describe("detección y operaciones de Full", () => {
  test("inventory_id por variación y full+flex", () => {
    const piezas = inventarios_de_item({
      id: "MLM9",
      inventory_id: "INV-PADRE",
      tags: ["self_service_in"],
      shipping: { logistic_type: "fulfillment" },
      variations: [
        { id: 1, inventory_id: "INV-A", seller_custom_field: "SKU-A" },
        { id: 2, inventory_id: "INV-B", attributes: [{ id: "SELLER_SKU", value_name: "SKU-B" }] },
      ],
    });
    expect(piezas).toEqual([
      { external_id: "MLM9:1", inventory_id: "INV-A", sku: "SKU-A", logistica: "full+flex" },
      { external_id: "MLM9:2", inventory_id: "INV-B", sku: "SKU-B", logistica: "full+flex" },
    ]);
    expect(inventarios_de_item({ id: "MLM1", shipping: { logistic_type: "drop_off" }, inventory_id: "X" })).toEqual([]);
  });

  test("el barrido sigue el scroll y no repite", async () => {
    const paginas = [
      { results: [{ id: "OP1", type: "inbound_reception", inventory_id: "INV", quantity: 4, inbound_id: "INB-1" }], paging: { scroll_id: "s2" } },
      { results: [{ id: "OP1", type: "inbound_reception", quantity: 4 }, { id: "OP2", type: "sale_confirmation", inventory_id: "INV", quantity: 1, external_references: { shipment_id: "SH-9" } }], scroll_id: "" },
    ];
    let i = 0;
    const ops = await recolectar_operaciones(async () => paginas[i++] ?? { results: [] });
    expect(ops.map((op) => [op.operation_id, op.tipo, op.inbound_id, op.shipment_id])).toEqual([
      ["OP1", "inbound_reception", "INB-1", ""],
      ["OP2", "sale_confirmation", "", "SH-9"],
    ]);
  });

  test("el snapshot guarda lo no disponible", () => {
    const snap = parsear_snapshot("INV", {
      total: 8,
      available_quantity: 6,
      not_available_quantity: 2,
      not_available_detail: [
        { status: "damaged", quantity: 1 },
        { status: "withdrawal", quantity: 1 },
      ],
    });
    expect(snap.not_available_detail).toEqual([
      { status: "damaged", quantity: 1 },
      { status: "withdrawal", quantity: 1 },
    ]);
    expect(cuadra_snapshot(snap, { disponible: 6, no_disponible: 2 }).cuadra).toBe(true);
    expect(cuadra_snapshot(snap, { disponible: 5, no_disponible: 2 }).cuadra).toBe(false);
  });
});

describe("sugerencia de reabasto", () => {
  test("quita los quiebres, respeta el propio y redondea al empaque", () => {
    const ventas = [
      ...Array.from({ length: 10 }, (_, i) => ({ fecha: `d${i}`, unidades: 3, con_stock: true })),
      ...Array.from({ length: 20 }, (_, i) => ({ fecha: `q${i}`, unidades: 0, con_stock: false })),
    ];
    expect(venta_diaria_ajustada(ventas, 30)).toBe(3);
    const sugerencia = sugerir_reabasto({
      ventas,
      disponible_full: 10,
      en_transito: 4,
      existencia_propia: 40,
      reservas_otros_canales: 6,
      config: { empaque: 6 },
    });
    expect(sugerencia.venta_diaria).toBe(3);
    expect(sugerencia.necesidad).toBe(Math.ceil(3 * (30 + 5) - 10 - 4));
    expect(sugerencia.tope_propio).toBe(34);
    expect(sugerencia.sugerido).toBe(30);
    expect(sugerencia.sugerido).toBeLessThanOrEqual(sugerencia.tope_propio);
  });

  test("la config del producto pisa la de la cuenta y el máximo de Full", () => {
    const base = config_full({ dias_cobertura: 30, empaque: 6 }, { dias_cobertura: 10, empaque: 4 });
    expect(base.dias_cobertura).toBe(10);
    expect(base.dias_transito).toBe(5);
    expect(base.empaque).toBe(4);
    const sugerencia = sugerir_reabasto({
      ventas: [{ fecha: "d", unidades: 10, con_stock: true }],
      disponible_full: 5,
      en_transito: 0,
      existencia_propia: 100,
      reservas_otros_canales: 0,
      config: { maximo_full: 20, empaque: 1 },
    });
    expect(sugerencia.sugerido).toBe(15);
  });

  test("un bulto fuera de medida se marca y sin propio el sugerido es 0", () => {
    expect(fuera_de_medida({ peso_g: 26000 })).toBe(true);
    expect(fuera_de_medida({ largo_cm: 100, ancho_cm: 100, alto_cm: 70 })).toBe(true);
    expect(fuera_de_medida({ peso_g: 1000, largo_cm: 20, ancho_cm: 20, alto_cm: 20 })).toBe(false);
    const cero = sugerir_reabasto({
      ventas: [{ fecha: "d", unidades: 5, con_stock: true }],
      disponible_full: 0,
      en_transito: 0,
      existencia_propia: 4,
      reservas_otros_canales: 4,
      peso_g: 100,
    });
    expect(cero.sugerido).toBe(0);
    expect(cero.en_riesgo).toBe(true);
  });
});

describe("envío, excel y conciliación", () => {
  test("el piloto rechaza más de 10 SKUs y el Excel trae las columnas del panel", async () => {
    const data = new MemoryKirletDataClient(mercadolibre_schema_bundle());
    const muchas = Array.from({ length: 11 }, (_, i) => ({
      producto_id: `p${i}`,
      sku: `S${i}`,
      codigo_ml: `ML${i}`,
      sugerido: 1,
    }));
    await expect(crear_envio_full(data, { cuenta_id: "c1", almacen_origen_id: "ori", lineas: muchas })).rejects.toThrow(/10 SKUs/);
    const envio = await crear_envio_full(data, {
      cuenta_id: "c1",
      almacen_origen_id: "ori",
      lineas: [{ producto_id: "p1", sku: "SKU-1", gtin: "750", codigo_ml: "MLM1", sugerido: 6, declarado: 4 }],
    });
    expect(envio.estado).toBe("borrador");
    expect(filas_excel_full([{ sku: "SKU-1", gtin: "750", codigo_ml: "MLM1", unidades: 4 }])[0]).toEqual([
      "SKU",
      "Código universal",
      "Código ML",
      "Unidades",
    ]);
    const bytes = excel_envio_full([{ sku: "SKU-1", gtin: "750", codigo_ml: "MLM1", unidades: 4 }]);
    const texto = new TextDecoder().decode(bytes);
    expect(bytes[0]).toBe(0x50);
    expect(texto).toContain("Código universal");
    expect(texto).toContain("SKU-1");
  });

  test("sobreenvío bloquea el despacho y la conciliación propone el ajuste", async () => {
    const data = new MemoryKirletDataClient(mercadolibre_schema_bundle());
    const envio = await crear_envio_full(data, {
      cuenta_id: "c1",
      almacen_origen_id: "ori",
      lineas: [{ producto_id: "p1", sku: "S", codigo_ml: "ML", sugerido: 10, declarado: 10 }],
    });
    await avanzar_envio_full(data, envio.id, { accion: "apartar" });
    await avanzar_envio_full(data, envio.id, { accion: "surtir", enviados: { p1: 12 } });
    await avanzar_envio_full(data, envio.id, { accion: "excel" });
    expect(alerta_sobreenvio([{ declarado: 10, enviado: 12 }])).toEqual({ alerta: true, exceso: 2 });
    await expect(avanzar_envio_full(data, envio.id, { accion: "despachar" })).rejects.toThrow(/sobreenvío/i);
    const quieto = await data.findOne("full_envio", { id: envio.id });
    expect(quieto?.estado).toBe("excel_generado");
    const diff = diferencias_linea({ producto_id: "p1", declarado: 10, enviado: 10, recibido: 8, danado: 1 });
    expect(diff.faltante).toBe(2);
    expect(diff.danado).toBe(1);
    expect(diff.ajuste_propuesto).toContain("faltante 2");
    expect(diff.ajuste_propuesto).toContain("danado 1");
  });

  test("detecta un solo inbound y el tránsito vencido", () => {
    expect(detectar_inbound_id([
      { operation_id: "a", tipo: "inbound_reception", inventory_id: "INV", cantidad: 1, fecha: "", inbound_id: "INB-9", shipment_id: "" },
      { operation_id: "b", tipo: "sale_confirmation", inventory_id: "INV", cantidad: 1, fecha: "", inbound_id: "", shipment_id: "S" },
    ], ["INV"])).toBe("INB-9");
    expect(detectar_inbound_id([
      { operation_id: "a", tipo: "inbound_reception", inventory_id: "INV", cantidad: 1, fecha: "", inbound_id: "INB-1", shipment_id: "" },
      { operation_id: "b", tipo: "inbound_reception", inventory_id: "INV", cantidad: 1, fecha: "", inbound_id: "INB-2", shipment_id: "" },
    ], ["INV"])).toBeNull();
    expect(transito_vencido("2026-12-01T00:00:00.000Z", Date.parse("2026-12-07T00:00:00.000Z"), 5)).toBe(true);
    expect(toca_barrido(null, AHORA)).toBe(true);
    expect(toca_barrido(AHORA, AHORA + BARRIDO_FULL_MS - 1)).toBe(false);
    expect(toca_barrido(AHORA, AHORA + BARRIDO_FULL_MS)).toBe(true);
    expect(toca_snapshot(null, new Date("2026-12-15T08:00:00.000Z"))).toBe(false);
    expect(toca_snapshot(null, new Date("2026-12-15T09:00:00.000Z"))).toBe(true);
    expect(toca_snapshot("2026-12-15T09:30:00.000Z", new Date("2026-12-15T11:00:00.000Z"))).toBe(false);
    expect(toca_snapshot("2026-12-15T09:30:00.000Z", new Date("2026-12-16T09:00:00.000Z"))).toBe(true);
  });
});

describe("conector Full con doble HTTP", () => {
  test("el inbox y el barrido se guardan una sola vez", async () => {
    const data = new MemoryKirletDataClient(mercadolibre_schema_bundle());
    const keyring = create_token_keyring({ current_key_id: "v1", keys: { v1: "llave-de-prueba-mercadolibre" } });
    await data.insert("credencial_cuenta", {
      id: "cr1",
      cuenta_id: "cuenta-1",
      user_id: "555",
      access_token_enc: encrypt_token("access-555", keyring),
      refresh_token_enc: encrypt_token("refresh-555", keyring),
      expira_en: "2026-12-15T18:00:00.000Z",
      scopes: "offline_access",
      version: 1,
      estado: "activa",
      multiorigen: false,
    });
    const conector = new ConectorMercadoLibre({
      client_id: "app-cliente-prueba",
      client_secret: "secreto-de-prueba",
      redirect_uri: "https://tenant.example/canal-mercadolibre/oauth/callback",
      application_id: "app-cliente-prueba",
      state_key: "llave-state-prueba",
      keyring,
      data,
      now: () => AHORA,
      esperar: async () => {},
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/stock/fulfillment/operations/OP9") {
          return Response.json({ id: "OP9", type: "sale_confirmation", inventory_id: "INV", quantity: 2, external_references: { shipment_id: "SH" } });
        }
        if (url.pathname === "/stock/fulfillment/operations/search") {
          const scroll = url.searchParams.get("scroll_id");
          if (!scroll) {
            return Response.json({
              results: [{ id: "OP1", type: "inbound_reception", inventory_id: "INV", quantity: 5, inbound_id: "INB-1" }],
              paging: { scroll_id: "siguiente" },
            });
          }
          return Response.json({
            results: [{ id: "OP2", type: "damaged_removal", inventory_id: "INV", quantity: 1 }],
          });
        }
        if (url.pathname === "/inventories/INV/stock/fulfillment") {
          return Response.json({
            total: 6,
            available_quantity: 4,
            not_available_quantity: 2,
            not_available_detail: [{ status: "damaged", quantity: 1 }, { status: "lost", quantity: 1 }],
          });
        }
        return Response.json({ id: "ok" });
      },
    });
    await conector.recibir_webhook(JSON.stringify({
      resource: "/stock/fulfillment/operations/OP9",
      user_id: "555",
      topic: "fbm_stock_operations",
      application_id: "app-cliente-prueba",
    }));
    const primero = await conector.sincronizar_stock_full("cuenta-1", { inventory_id: "INV" });
    expect(primero.nuevas).toBe(3);
    expect(primero.operaciones.map((op) => op.operation_id).sort()).toEqual(["OP1", "OP2", "OP9"]);
    const segundo = await conector.sincronizar_stock_full("cuenta-1", { inventory_id: "INV" });
    expect(segundo.nuevas).toBe(0);
    expect(segundo.repetidas).toBe(2);
    const snap = await conector.leer_snapshot_full("cuenta-1", "INV");
    expect(snap.available_quantity).toBe(4);
    expect(snap.not_available_quantity).toBe(2);
    expect(snap.not_available_detail.map((d) => d.status)).toEqual(["damaged", "lost"]);
    const guardados = await data.findMany("full_operacion");
    expect(guardados).toHaveLength(3);
  });
});
