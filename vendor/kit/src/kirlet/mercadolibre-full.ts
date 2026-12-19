import { crc32 } from "node:zlib";
import type { DomainRow, KirletDataClient } from "./data-client.js";
import { new_id } from "./http.js";

export const BARRIDO_FULL_MS = 15 * 60 * 1000;
export const VENTANA_OPERACIONES_DIAS = 15;
export const PANEL_FULL_ML = "https://www.mercadolibre.com.mx/publicaciones";
export const RIESGO_DIAS = 7;
export const TOPE_SKUS_PILOTO = 10;

export const CONFIG_FULL_BASE = {
  dias_cobertura: 30,
  dias_transito: 5,
  dias_venta: 30,
  empaque: 1,
  tope_skus: TOPE_SKUS_PILOTO,
  maximo_full: null as number | null,
};

export type ConfigFull = {
  dias_cobertura: number;
  dias_transito: number;
  dias_venta: number;
  empaque: number;
  tope_skus: number;
  maximo_full: number | null;
};

export const ESTADOS_ENVIO = [
  "borrador",
  "apartado",
  "surtido",
  "excel_generado",
  "en_transito",
  "recibido_parcial",
  "recibido",
  "conciliado",
  "cancelado",
] as const;

export type EstadoEnvio = (typeof ESTADOS_ENVIO)[number];

const SIGUIENTE: Record<EstadoEnvio, EstadoEnvio[]> = {
  borrador: ["apartado", "cancelado"],
  apartado: ["surtido", "cancelado"],
  surtido: ["excel_generado", "cancelado"],
  excel_generado: ["en_transito", "cancelado"],
  en_transito: ["recibido_parcial", "recibido"],
  recibido_parcial: ["recibido", "conciliado"],
  recibido: ["conciliado"],
  conciliado: [],
  cancelado: [],
};

export type ClaseFull =
  | "ingreso"
  | "venta"
  | "retiro_reserva"
  | "retiro_entrega"
  | "ajuste"
  | "traslado_interno";

export type OperacionFull = {
  operation_id: string;
  tipo: string;
  inventory_id: string;
  cantidad: number;
  fecha: string;
  inbound_id: string;
  shipment_id: string;
};

export type DetalleNoDisponible = { status: string; quantity: number };

export type SnapshotFull = {
  inventory_id: string;
  total: number;
  available_quantity: number;
  not_available_quantity: number;
  not_available_detail: DetalleNoDisponible[];
};

export type DiaVenta = { fecha: string; unidades: number; con_stock: boolean };

export type SugerenciaFull = {
  venta_diaria: number;
  necesidad: number;
  tope_propio: number;
  sugerido: number;
  fuera_de_medida: boolean;
  dias_cobertura_restante: number | null;
  en_riesgo: boolean;
};

export const COLUMNAS_EXCEL_FULL = ["SKU", "Código universal", "Código ML", "Unidades"] as const;

export type LineaExcel = { sku: string; gtin: string; codigo_ml: string; unidades: number };

export type DiferenciaLinea = {
  producto_id: string;
  declarado: number;
  enviado: number;
  recibido: number;
  danado: number;
  faltante: number;
  sobrante: number;
  ajuste_propuesto: string;
};

const AJUSTES = new Set([
  "withdrawal_discarded",
  "lost_refund",
  "damaged_removal",
  "stranded_disposal_removal",
]);

function texto(value: unknown): string {
  return value == null ? "" : String(value).trim();
}

function numero(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function objeto(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function entero(value: unknown, fallo: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallo;
  return Math.trunc(n);
}

export function nombre_almacen_full(alias: string): string {
  return `ML Full · ${texto(alias) || "cuenta"}`;
}

export function nombre_transito_full(alias: string): string {
  return `En tránsito a Full · ${texto(alias) || "cuenta"}`;
}

export function dedupe_operacion(operation_id: string): string {
  const id = texto(operation_id);
  if (!id) throw new Error("La operación de Full no trae operation_id.");
  return `ml-full:${id}`;
}

export function dedupe_reserva_envio(envio_id: string, producto_id: string): string {
  return `ml-full-envio:${texto(envio_id)}:${texto(producto_id)}`;
}

export function dedupe_despacho_envio(envio_id: string, producto_id: string): string {
  return `${dedupe_reserva_envio(envio_id, producto_id)}:despacho`;
}

export function clase_operacion(tipo: string): ClaseFull | null {
  const t = texto(tipo);
  if (t === "inbound_reception") return "ingreso";
  if (t === "sale_confirmation") return "venta";
  if (t === "withdrawal_reservation") return "retiro_reserva";
  if (t === "withdrawal_delivery") return "retiro_entrega";
  if (t.startsWith("transfer_")) return "traslado_interno";
  if (AJUSTES.has(t) || t.startsWith("removal_") || t.startsWith("quarantine_")) return "ajuste";
  return null;
}

export function parsear_operacion(body: unknown): OperacionFull | null {
  const row = objeto(body);
  const refs = objeto(row.external_references);
  const operation_id = texto(row.id ?? row.operation_id);
  if (!operation_id) return null;
  return {
    operation_id,
    tipo: texto(row.type ?? row.tipo),
    inventory_id: texto(row.inventory_id),
    cantidad: Math.abs(numero(row.quantity ?? row.cantidad)),
    fecha: texto(row.date_created ?? row.date ?? row.fecha),
    inbound_id: texto(row.inbound_id ?? refs.inbound_id),
    shipment_id: texto(row.shipment_id ?? refs.shipment_id),
  };
}

export function parsear_pagina_operaciones(body: unknown): { operaciones: OperacionFull[]; scroll_id: string } {
  const row = objeto(body);
  const paging = objeto(row.paging);
  const lista = Array.isArray(row.results) ? row.results : Array.isArray(row.operations) ? row.operations : [];
  const operaciones = lista.map(parsear_operacion).filter((op): op is OperacionFull => op != null);
  return { operaciones, scroll_id: texto(paging.scroll_id ?? row.scroll_id) };
}

export async function recolectar_operaciones(
  leer: (scroll_id: string) => Promise<unknown>,
  tope = 50,
): Promise<OperacionFull[]> {
  const todas: OperacionFull[] = [];
  const vistos = new Set<string>();
  let scroll = "";
  for (let i = 0; i < tope; i++) {
    const pagina = parsear_pagina_operaciones(await leer(scroll));
    for (const op of pagina.operaciones) {
      if (vistos.has(op.operation_id)) continue;
      vistos.add(op.operation_id);
      todas.push(op);
    }
    if (!pagina.scroll_id || pagina.scroll_id === scroll || pagina.operaciones.length === 0) break;
    scroll = pagina.scroll_id;
  }
  return todas;
}

export function ruta_operaciones_full(q: {
  seller_id: string;
  inventory_id?: string;
  date_from: string;
  date_to: string;
  scroll_id?: string;
  type?: string;
}): string {
  const p = new URLSearchParams();
  p.set("seller_id", q.seller_id);
  if (q.inventory_id) p.set("inventory_id", q.inventory_id);
  p.set("date_from", q.date_from);
  p.set("date_to", q.date_to);
  if (q.type) p.set("type", q.type);
  if (q.scroll_id) p.set("scroll_id", q.scroll_id);
  return `/stock/fulfillment/operations/search?${p.toString()}`;
}

export function ruta_snapshot_full(inventory_id: string): string {
  return `/inventories/${encodeURIComponent(inventory_id)}/stock/fulfillment`;
}

export function ventana_operaciones(
  ahora_ms: number,
  desde?: string,
  hasta?: string,
): { date_from: string; date_to: string } {
  const fin = hasta ? Date.parse(hasta) : ahora_ms;
  const inicio = desde ? Date.parse(desde) : fin - VENTANA_OPERACIONES_DIAS * 24 * 60 * 60 * 1000;
  return { date_from: new Date(inicio).toISOString(), date_to: new Date(fin).toISOString() };
}

export function parsear_snapshot(inventory_id: string, body: unknown): SnapshotFull {
  const row = objeto(body);
  const crudo = Array.isArray(row.not_available_detail) ? row.not_available_detail : [];
  const not_available_detail = crudo.map((item) => {
    const d = objeto(item);
    return { status: texto(d.status), quantity: numero(d.quantity) };
  });
  return {
    inventory_id: texto(row.inventory_id) || inventory_id,
    total: numero(row.total),
    available_quantity: numero(row.available_quantity),
    not_available_quantity: numero(row.not_available_quantity),
    not_available_detail,
  };
}

export function config_full(cuenta?: Partial<ConfigFull> | null, producto?: Partial<ConfigFull> | null): ConfigFull {
  const tomar = (campo: keyof ConfigFull, base: number): number => {
    const de_producto = producto?.[campo];
    if (typeof de_producto === "number" && Number.isFinite(de_producto)) return de_producto;
    const de_cuenta = cuenta?.[campo];
    if (typeof de_cuenta === "number" && Number.isFinite(de_cuenta)) return de_cuenta;
    return base;
  };
  const max_producto = producto?.maximo_full;
  const max_cuenta = cuenta?.maximo_full;
  const maximo_full =
    typeof max_producto === "number"
      ? max_producto
      : typeof max_cuenta === "number"
        ? max_cuenta
        : null;
  return {
    dias_cobertura: Math.max(0, tomar("dias_cobertura", CONFIG_FULL_BASE.dias_cobertura)),
    dias_transito: Math.max(0, tomar("dias_transito", CONFIG_FULL_BASE.dias_transito)),
    dias_venta: Math.max(1, tomar("dias_venta", CONFIG_FULL_BASE.dias_venta)),
    empaque: Math.max(1, Math.floor(tomar("empaque", CONFIG_FULL_BASE.empaque))),
    tope_skus: Math.max(1, Math.floor(tomar("tope_skus", CONFIG_FULL_BASE.tope_skus))),
    maximo_full,
  };
}

export function venta_diaria_ajustada(dias: DiaVenta[], ventana = CONFIG_FULL_BASE.dias_venta): number {
  const corte = Math.max(1, Math.floor(ventana));
  const con_stock = dias.slice(-corte).filter((dia) => dia.con_stock);
  if (!con_stock.length) return 0;
  const suma = con_stock.reduce((total, dia) => total + Math.max(0, numero(dia.unidades)), 0);
  return suma / con_stock.length;
}

export function fuera_de_medida(medidas: {
  peso_g?: number;
  largo_cm?: number;
  ancho_cm?: number;
  alto_cm?: number;
}): boolean {
  if (numero(medidas.peso_g) > 25000) return true;
  const lados = [medidas.largo_cm, medidas.ancho_cm, medidas.alto_cm].map((n) => numero(n));
  if (lados.some((n) => n > 120)) return true;
  if (lados.every((n) => n > 0) && lados[0]! + lados[1]! + lados[2]! > 260) return true;
  return false;
}

export function sugerir_reabasto(entrada: {
  ventas: DiaVenta[];
  disponible_full: number;
  en_transito: number;
  existencia_propia: number;
  reservas_otros_canales: number;
  config?: Partial<ConfigFull> | null;
  producto?: Partial<ConfigFull> | null;
  peso_g?: number;
  largo_cm?: number;
  ancho_cm?: number;
  alto_cm?: number;
  danado?: number;
}): SugerenciaFull {
  const config = config_full(entrada.config, entrada.producto);
  const venta_diaria = venta_diaria_ajustada(entrada.ventas, config.dias_venta);
  const bruto = venta_diaria * (config.dias_cobertura + config.dias_transito) - numero(entrada.disponible_full) - numero(entrada.en_transito);
  const necesidad = Math.max(0, Math.ceil(bruto - 1e-9));
  const tope_propio = Math.max(0, numero(entrada.existencia_propia) - numero(entrada.reservas_otros_canales));
  let tope = tope_propio;
  if (config.maximo_full != null) {
    const cabe = Math.max(0, config.maximo_full - numero(entrada.disponible_full) - numero(entrada.en_transito));
    tope = Math.min(tope, cabe);
  }
  const limitado = Math.min(necesidad, tope);
  const sugerido = Math.floor(limitado / config.empaque) * config.empaque;
  const cubierta = numero(entrada.disponible_full) + numero(entrada.en_transito);
  const dias_cobertura_restante = venta_diaria > 0 ? cubierta / venta_diaria : null;
  const en_riesgo =
    numero(entrada.danado) > 0 ||
    (dias_cobertura_restante != null && dias_cobertura_restante < RIESGO_DIAS);
  return {
    venta_diaria,
    necesidad,
    tope_propio,
    sugerido,
    fuera_de_medida: fuera_de_medida(entrada),
    dias_cobertura_restante,
    en_riesgo,
  };
}

export function filas_excel_full(lineas: LineaExcel[]): string[][] {
  return [
    [...COLUMNAS_EXCEL_FULL],
    ...lineas.map((linea) => [
      texto(linea.sku),
      texto(linea.gtin),
      texto(linea.codigo_ml),
      String(Math.max(0, Math.floor(numero(linea.unidades)))),
    ]),
  ];
}

function xml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function columna(i: number): string {
  return String.fromCharCode(65 + i);
}

function hoja_excel(filas: string[][]): string {
  const rows = filas
    .map((fila, r) => {
      const celdas = fila
        .map((valor, c) => `<c r="${columna(c)}${r + 1}" t="inlineStr"><is><t>${xml(valor)}</t></is></c>`)
        .join("");
      return `<row r="${r + 1}">${celdas}</row>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
}

function zip_almacenado(archivos: Array<[string, string]>): Uint8Array {
  const locales: Uint8Array[] = [];
  const centrales: Uint8Array[] = [];
  let offset = 0;
  const encoder = new TextEncoder();
  for (const [nombre, texto_xml] of archivos) {
    const datos = encoder.encode(texto_xml);
    const n = encoder.encode(nombre);
    const crc = crc32(datos);
    const local = new Uint8Array(30);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, datos.length, true);
    lv.setUint32(22, datos.length, true);
    lv.setUint16(26, n.length, true);
    const central = new Uint8Array(46);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, datos.length, true);
    cv.setUint32(24, datos.length, true);
    cv.setUint16(28, n.length, true);
    cv.setUint32(42, offset, true);
    locales.push(local, n, datos);
    centrales.push(central, n);
    offset += 30 + n.length + datos.length;
  }
  const dir_len = centrales.reduce((s, p) => s + p.length, 0);
  const fin = new Uint8Array(22);
  const fv = new DataView(fin.buffer);
  fv.setUint32(0, 0x06054b50, true);
  fv.setUint16(8, archivos.length, true);
  fv.setUint16(10, archivos.length, true);
  fv.setUint32(12, dir_len, true);
  fv.setUint32(16, offset, true);
  const partes = [...locales, ...centrales, fin];
  const out = new Uint8Array(partes.reduce((s, p) => s + p.length, 0));
  let cursor = 0;
  for (const parte of partes) {
    out.set(parte, cursor);
    cursor += parte.length;
  }
  return out;
}

export function excel_envio_full(lineas: LineaExcel[]): Uint8Array {
  const ns = "http://schemas.openxmlformats.org/";
  const filas = filas_excel_full(lineas);
  return zip_almacenado([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="${ns}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${ns}package/2006/relationships"><Relationship Id="rId1" Type="${ns}officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${ns}spreadsheetml/2006/main" xmlns:r="${ns}officeDocument/2006/relationships"><sheets><sheet name="Envio" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${ns}package/2006/relationships"><Relationship Id="rId1" Type="${ns}officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    ],
    ["xl/worksheets/sheet1.xml", hoja_excel(filas)],
  ]);
}

export function transicion_envio(actual: EstadoEnvio, destino: EstadoEnvio): EstadoEnvio {
  if (!SIGUIENTE[actual].includes(destino)) {
    throw new Error(`No se puede pasar de ${actual} a ${destino}.`);
  }
  return destino;
}

export function alerta_sobreenvio(lineas: Array<{ declarado: number; enviado: number }>): { alerta: boolean; exceso: number } {
  const exceso = lineas.reduce((total, linea) => total + Math.max(0, numero(linea.enviado) - numero(linea.declarado)), 0);
  return { alerta: exceso > 0, exceso };
}

export function diferencias_linea(linea: {
  producto_id: string;
  declarado: number;
  enviado: number;
  recibido: number;
  danado: number;
}): DiferenciaLinea {
  const declarado = numero(linea.declarado);
  const enviado = numero(linea.enviado);
  const recibido = numero(linea.recibido);
  const danado = numero(linea.danado);
  const faltante = Math.max(0, enviado - recibido);
  const sobrante = Math.max(0, recibido - enviado);
  const partes: string[] = [];
  if (faltante > 0) partes.push(`faltante ${faltante}`);
  if (danado > 0) partes.push(`danado ${danado} a ajuste`);
  if (sobrante > 0) partes.push(`sobrante ${sobrante}`);
  return {
    producto_id: texto(linea.producto_id),
    declarado,
    enviado,
    recibido,
    danado,
    faltante,
    sobrante,
    ajuste_propuesto: partes.join("; "),
  };
}

export function reporte_diferencias(
  envios: Array<{ folio: string; lineas: Array<Parameters<typeof diferencias_linea>[0]> }>,
): Array<DiferenciaLinea & { folio: string }> {
  const filas: Array<DiferenciaLinea & { folio: string }> = [];
  for (const envio of envios) {
    for (const linea of envio.lineas) filas.push({ folio: envio.folio, ...diferencias_linea(linea) });
  }
  return filas;
}

export function estado_tras_recibir(lineas: Array<{ enviado: number; recibido: number }>): "recibido" | "recibido_parcial" {
  const completo = lineas.length > 0 && lineas.every((linea) => numero(linea.recibido) >= numero(linea.enviado));
  return completo ? "recibido" : "recibido_parcial";
}

export function detectar_inbound_id(ops: OperacionFull[], inventory_ids: string[]): string | null {
  const ids = new Set(inventory_ids.map((id) => texto(id)).filter(Boolean));
  const hits = ops.filter(
    (op) => op.tipo === "inbound_reception" && op.inbound_id && (!ids.size || ids.has(op.inventory_id)),
  );
  const unicos = [...new Set(hits.map((op) => op.inbound_id))];
  return unicos.length === 1 ? unicos[0]! : null;
}

export function toca_barrido(ultimo_ms: number | null, ahora_ms: number, every = BARRIDO_FULL_MS): boolean {
  if (ultimo_ms == null) return true;
  return ahora_ms - ultimo_ms >= every;
}

/** 03:00 en México (UTC−6, sin horario de verano) es 09:00 UTC. */
export function toca_snapshot(ultimo_iso: string | null, ahora: Date): boolean {
  if (ahora.getUTCHours() < 9) return false;
  const dia = ahora.toISOString().slice(0, 10);
  if (!ultimo_iso) return true;
  return texto(ultimo_iso).slice(0, 10) < dia;
}

export function transito_vencido(cita_en: string, ahora_ms: number, dias = CONFIG_FULL_BASE.dias_transito): boolean {
  const t = Date.parse(cita_en);
  if (!Number.isFinite(t)) return false;
  return ahora_ms >= t + Math.max(0, dias) * 24 * 60 * 60 * 1000;
}

export function cuadra_snapshot(
  snapshot: Pick<SnapshotFull, "available_quantity" | "not_available_quantity">,
  kardex: { disponible: number; no_disponible: number },
): { cuadra: boolean; diferencia_disponible: number; diferencia_no_disponible: number } {
  const diferencia_disponible = numero(kardex.disponible) - numero(snapshot.available_quantity);
  const diferencia_no_disponible = numero(kardex.no_disponible) - numero(snapshot.not_available_quantity);
  return {
    cuadra: diferencia_disponible === 0 && diferencia_no_disponible === 0,
    diferencia_disponible,
    diferencia_no_disponible,
  };
}

export type LineaEnvioInput = {
  producto_id: string;
  inventory_id?: string;
  sku: string;
  gtin?: string;
  codigo_ml: string;
  sugerido: number;
  declarado?: number;
  empaque?: number;
};

function num_fila(row: DomainRow, campo: string): number {
  return numero(row[campo]);
}

async function lineas_de(data: KirletDataClient, envio_id: string): Promise<DomainRow[]> {
  return data.findMany("full_envio_linea", { where: { envio_id } });
}

export async function guardar_operaciones_full(
  data: KirletDataClient,
  cuenta_id: string,
  ops: OperacionFull[],
): Promise<{ nuevas: number; repetidas: number; operaciones: OperacionFull[] }> {
  let nuevas = 0;
  let repetidas = 0;
  const operaciones: OperacionFull[] = [];
  for (const op of ops) {
    if (!op.operation_id) continue;
    const previa = await data.findOne("full_operacion", { operation_id: op.operation_id });
    if (previa) {
      repetidas += 1;
      continue;
    }
    await data.insert("full_operacion", {
      id: new_id("fop"),
      cuenta_id,
      operation_id: op.operation_id,
      tipo: op.tipo,
      inventory_id: op.inventory_id,
      cantidad: op.cantidad,
      fecha: op.fecha,
      inbound_id: op.inbound_id || null,
      shipment_id: op.shipment_id || null,
      estado: "guardada",
    });
    nuevas += 1;
    operaciones.push(op);
  }
  return { nuevas, repetidas, operaciones };
}

export async function guardar_snapshot_full(
  data: KirletDataClient,
  cuenta_id: string,
  snapshot: SnapshotFull,
  tomado_en: string,
): Promise<void> {
  await data.insert("full_snapshot", {
    id: new_id("fsn"),
    cuenta_id,
    inventory_id: snapshot.inventory_id,
    tomado_en,
    total: snapshot.total,
    available_quantity: snapshot.available_quantity,
    not_available_quantity: snapshot.not_available_quantity,
    not_available_detail: JSON.stringify(snapshot.not_available_detail),
  });
}

export async function guardar_config_full(
  data: KirletDataClient,
  cuenta_id: string,
  config: Partial<ConfigFull> & { alias?: string; almacen_origen_id?: string },
): Promise<ConfigFull> {
  const previa = await data.findOne("full_config", { cuenta_id });
  const base = config_full({
    dias_cobertura: entero(previa?.dias_cobertura, CONFIG_FULL_BASE.dias_cobertura),
    dias_transito: entero(previa?.dias_transito, CONFIG_FULL_BASE.dias_transito),
    dias_venta: entero(previa?.dias_venta, CONFIG_FULL_BASE.dias_venta),
    empaque: entero(previa?.empaque, CONFIG_FULL_BASE.empaque),
    tope_skus: entero(previa?.tope_skus, CONFIG_FULL_BASE.tope_skus),
    maximo_full: previa?.maximo_full == null || previa.maximo_full === "" ? null : entero(previa.maximo_full, 0),
  });
  const efectiva = config_full(base, config);
  const fila = {
    cuenta_id,
    alias: texto(config.alias) || texto(previa?.alias),
    almacen_origen_id: texto(config.almacen_origen_id) || texto(previa?.almacen_origen_id),
    dias_cobertura: efectiva.dias_cobertura,
    dias_transito: efectiva.dias_transito,
    dias_venta: efectiva.dias_venta,
    empaque: efectiva.empaque,
    tope_skus: efectiva.tope_skus,
    maximo_full: efectiva.maximo_full,
  };
  if (previa) await data.update("full_config", { id: texto(previa.id) }, fila);
  else await data.insert("full_config", { id: new_id("fcf"), ...fila });
  return efectiva;
}

export async function leer_config_full(
  data: KirletDataClient,
  cuenta_id: string,
  producto_id = "",
): Promise<ConfigFull> {
  const cuenta = await data.findOne("full_config", { cuenta_id });
  const de_cuenta: Partial<ConfigFull> | null = cuenta
    ? {
        dias_cobertura: entero(cuenta.dias_cobertura, CONFIG_FULL_BASE.dias_cobertura),
        dias_transito: entero(cuenta.dias_transito, CONFIG_FULL_BASE.dias_transito),
        dias_venta: entero(cuenta.dias_venta, CONFIG_FULL_BASE.dias_venta),
        empaque: entero(cuenta.empaque, CONFIG_FULL_BASE.empaque),
        tope_skus: entero(cuenta.tope_skus, CONFIG_FULL_BASE.tope_skus),
        maximo_full: cuenta.maximo_full == null || cuenta.maximo_full === "" ? null : entero(cuenta.maximo_full, 0),
      }
    : null;
  const producto = producto_id
    ? await data.findOne("full_config_producto", { cuenta_id, producto_id })
    : null;
  const de_producto: Partial<ConfigFull> = {};
  if (producto) {
    if (producto.dias_cobertura != null && producto.dias_cobertura !== "") de_producto.dias_cobertura = entero(producto.dias_cobertura, 0);
    if (producto.dias_transito != null && producto.dias_transito !== "") de_producto.dias_transito = entero(producto.dias_transito, 0);
    if (producto.dias_venta != null && producto.dias_venta !== "") de_producto.dias_venta = entero(producto.dias_venta, 0);
    if (producto.empaque != null && producto.empaque !== "") de_producto.empaque = entero(producto.empaque, 1);
    if (producto.maximo_full != null && producto.maximo_full !== "") de_producto.maximo_full = entero(producto.maximo_full, 0);
  }
  return config_full(de_cuenta, de_producto);
}

export async function crear_envio_full(
  data: KirletDataClient,
  cmd: {
    cuenta_id: string;
    almacen_origen_id: string;
    lineas: LineaEnvioInput[];
    tope_skus?: number;
    cita_en?: string;
    ahora?: string;
  },
): Promise<{ id: string; folio: string; estado: EstadoEnvio }> {
  const tope = cmd.tope_skus ?? (await leer_config_full(data, cmd.cuenta_id)).tope_skus;
  if (!cmd.lineas.length) throw new Error("El envío a Full no tiene líneas.");
  if (cmd.lineas.length > tope) {
    throw new Error(`El piloto de Full admite hasta ${tope} SKUs.`);
  }
  const previos = await data.count("full_envio");
  const folio = `FULL-${String(previos + 1).padStart(4, "0")}`;
  const id = new_id("fev");
  const ahora = cmd.ahora ?? new Date().toISOString();
  await data.insert("full_envio", {
    id,
    folio,
    cuenta_id: cmd.cuenta_id,
    almacen_origen_id: cmd.almacen_origen_id,
    estado: "borrador",
    inbound_id: null,
    cita_en: cmd.cita_en ?? null,
    orden_surtido: "",
    creado_en: ahora,
  });
  for (const linea of cmd.lineas) {
    const sugerido = Math.max(0, numero(linea.sugerido));
    const declarado = linea.declarado == null ? sugerido : Math.max(0, numero(linea.declarado));
    await data.insert("full_envio_linea", {
      id: new_id("fel"),
      envio_id: id,
      producto_id: texto(linea.producto_id),
      inventory_id: texto(linea.inventory_id) || null,
      sku: texto(linea.sku),
      gtin: texto(linea.gtin) || null,
      codigo_ml: texto(linea.codigo_ml),
      sugerido,
      declarado,
      enviado: declarado,
      recibido: 0,
      danado: 0,
      empaque: Math.max(1, Math.floor(numero(linea.empaque) || 1)),
    });
  }
  return { id, folio, estado: "borrador" };
}

async function exigir_envio(data: KirletDataClient, envio_id: string): Promise<DomainRow> {
  const envio = await data.findOne("full_envio", { id: envio_id });
  if (!envio) throw new Error("No existe el envío a Full.");
  return envio;
}

export async function fijar_inbound_full(
  data: KirletDataClient,
  envio_id: string,
  inbound_id: string,
): Promise<string> {
  const id = texto(inbound_id);
  if (!id) throw new Error("Falta el inbound_id.");
  const envio = await exigir_envio(data, envio_id);
  const estado = texto(envio.estado) as EstadoEnvio;
  if (estado === "cancelado" || estado === "conciliado" || estado === "borrador") {
    throw new Error(`No se puede capturar el inbound en ${estado}.`);
  }
  await data.update("full_envio", { id: envio_id }, { inbound_id: id });
  return id;
}

export async function aplicar_inbound_detectado(
  data: KirletDataClient,
  envio_id: string,
  ops: OperacionFull[],
): Promise<string | null> {
  const lineas = await lineas_de(data, envio_id);
  const detectado = detectar_inbound_id(
    ops,
    lineas.map((linea) => texto(linea.inventory_id)),
  );
  if (!detectado) return null;
  await fijar_inbound_full(data, envio_id, detectado);
  return detectado;
}

export async function avanzar_envio_full(
  data: KirletDataClient,
  envio_id: string,
  accion:
    | { accion: "apartar" }
    | { accion: "surtir"; enviados?: Record<string, number> }
    | { accion: "excel" }
    | { accion: "despachar" }
    | { accion: "recibir"; recibidos: Record<string, number>; danados?: Record<string, number> }
    | { accion: "conciliar" }
    | { accion: "cancelar" },
): Promise<{ estado: EstadoEnvio; alerta?: { alerta: boolean; exceso: number } }> {
  const envio = await exigir_envio(data, envio_id);
  const actual = texto(envio.estado) as EstadoEnvio;
  const lineas = await lineas_de(data, envio_id);
  if (accion.accion === "surtir" && accion.enviados) {
    for (const linea of lineas) {
      const producto = texto(linea.producto_id);
      if (!(producto in accion.enviados)) continue;
      await data.update("full_envio_linea", { id: texto(linea.id) }, { enviado: Math.max(0, numero(accion.enviados[producto])) });
    }
  }
  if (accion.accion === "recibir") {
    for (const linea of lineas) {
      const producto = texto(linea.producto_id);
      const patch: DomainRow = {};
      if (producto in accion.recibidos) patch.recibido = Math.max(0, numero(accion.recibidos[producto]));
      if (accion.danados && producto in accion.danados) patch.danado = Math.max(0, numero(accion.danados[producto]));
      if (Object.keys(patch).length) await data.update("full_envio_linea", { id: texto(linea.id) }, patch);
    }
  }
  const frescas = await lineas_de(data, envio_id);
  if (accion.accion === "despachar") {
    const alerta = alerta_sobreenvio(
      frescas.map((linea) => ({ declarado: num_fila(linea, "declarado"), enviado: num_fila(linea, "enviado") })),
    );
    if (alerta.alerta) {
      throw new Error(
        `Hay sobreenvío (${alerta.exceso}): lo surtido supera lo declarado. Mercado Libre puede bloquear los envíos nuevos.`,
      );
    }
  }
  let destino: EstadoEnvio;
  if (accion.accion === "apartar") destino = transicion_envio(actual, "apartado");
  else if (accion.accion === "surtir") destino = transicion_envio(actual, "surtido");
  else if (accion.accion === "excel") destino = transicion_envio(actual, "excel_generado");
  else if (accion.accion === "despachar") destino = transicion_envio(actual, "en_transito");
  else if (accion.accion === "cancelar") destino = transicion_envio(actual, "cancelado");
  else if (accion.accion === "recibir") {
    destino = transicion_envio(actual, estado_tras_recibir(frescas.map((linea) => ({
      enviado: num_fila(linea, "enviado"),
      recibido: num_fila(linea, "recibido"),
    }))));
  } else destino = transicion_envio(actual, "conciliado");
  const patch: DomainRow = { estado: destino };
  if (destino === "apartado") patch.orden_surtido = "por_surtir";
  if (destino === "surtido" || destino === "excel_generado" || destino === "en_transito") patch.orden_surtido = destino;
  await data.update("full_envio", { id: envio_id }, patch);
  return { estado: destino };
}

export async function excel_de_envio(data: KirletDataClient, envio_id: string): Promise<Uint8Array> {
  const lineas = await lineas_de(data, envio_id);
  return excel_envio_full(
    lineas.map((linea) => ({
      sku: texto(linea.sku),
      gtin: texto(linea.gtin),
      codigo_ml: texto(linea.codigo_ml),
      unidades: num_fila(linea, "declarado") || num_fila(linea, "enviado"),
    })),
  );
}

export async function reporte_envio(data: KirletDataClient, envio_id: string): Promise<DiferenciaLinea[]> {
  const envio = await exigir_envio(data, envio_id);
  const lineas = await lineas_de(data, envio_id);
  return reporte_diferencias([
    {
      folio: texto(envio.folio),
      lineas: lineas.map((linea) => ({
        producto_id: texto(linea.producto_id),
        declarado: num_fila(linea, "declarado"),
        enviado: num_fila(linea, "enviado"),
        recibido: num_fila(linea, "recibido"),
        danado: num_fila(linea, "danado"),
      })),
    },
  ]);
}
