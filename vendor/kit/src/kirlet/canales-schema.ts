/**
 * Esquema `subject_canales` (plan §3.3). `credencial_cuenta` no vive aquí:
 * el token queda en el conector. Los campos sensibles salen de `secret_field`.
 */
import type { KirletManifestWidget } from "./widgets.js";
import { webhook_inbox_table } from "./webhook-inbox.js";
import { secret_field } from "./secret-field.js";
import type { KirletSchemaBundle, KirletTableDecl } from "./schema.js";

export const CANALES_TECHNICAL_ID = "subject-canales";
export const CANALES_SCHEMA_VERSION = 3;

const secreto = secret_field({ slug: "canales" });

function col(
  name: string,
  type: "text" | "integer" | "real" | "boolean" | "json",
  extra: { primaryKey?: boolean; notNull?: boolean; default?: string | number | boolean } = {},
) {
  return { name, type, ...extra };
}

const id = () => col("id", "text", { primaryKey: true, notNull: true });

export const TABLA_CUENTA_CANAL: KirletTableDecl = {
  name: "cuenta_canal",
  columns: [
    id(),
    col("canal", "text", { notNull: true, default: "" }),
    col("alias", "text", { notNull: true, default: "" }),
    col("external_account_id", "text", { notNull: true, default: "" }),
    col("sitio", "text"),
    col("estado", "text", { notNull: true, default: "conectando" }),
    col("almacenes_origen", "json"),
    col("sucursal", "text"),
    col("lista_precios_id", "text"),
    col("regla_precio", "json"),
    col("regla_stock_default", "json"),
    col("serie_pedidos", "text"),
    col("usuario_responsable", "text"),
    col("facturacion", "text"),
    col("retencion_direccion_dias", "integer"),
    col("ultima_sync", "text"),
    col("salud_webhooks", "text"),
    col("config_json", "json"),
  ],
};

export const TABLA_PUBLICACION: KirletTableDecl = {
  name: "publicacion",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("producto_id", "text", { notNull: true, default: "" }),
    col("external_id", "text", { notNull: true, default: "" }),
    col("external_parent_id", "text"),
    col("sku_canal", "text"),
    col("estado", "text", { notNull: true, default: "borrador" }),
    col("precio_publicado", "real"),
    col("stock_publicado", "real"),
    col("stock_version", "text"),
    col("hash_payload", "text"),
    col("ultimo_push", "text"),
    col("errores_json", "json"),
    col("logistica", "text", { notNull: true, default: "" }),
  ],
  indexes: [
    {
      name: "uq_publicacion_cuenta_external",
      columns: ["cuenta_id", "external_id"],
      unique: true,
    },
    {
      name: "uq_publicacion_cuenta_producto_logistica",
      columns: ["cuenta_id", "producto_id", "logistica"],
      unique: true,
    },
  ],
};

export const TABLA_MAPEO_SKU: KirletTableDecl = {
  name: "mapeo_sku",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("sku_externo", "text", { notNull: true, default: "" }),
    col("producto_id", "text", { notNull: true, default: "" }),
    col("factor", "real", { notNull: true, default: 1 }),
    col("origen", "text", { notNull: true, default: "manual" }),
  ],
};

export const TABLA_REGLA_REPARTO: KirletTableDecl = {
  name: "regla_reparto",
  columns: [
    id(),
    col("producto_id", "text"),
    col("familia", "text"),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("modo", "text", { notNull: true, default: "compartido" }),
    col("valor", "real", { notNull: true, default: 100 }),
    col("colchon", "real", { notNull: true, default: 1 }),
    col("minimo_para_publicar", "real", { notNull: true, default: 0 }),
    col("tope", "real"),
  ],
};

export const TABLA_PEDIDO_EXTERNO: KirletTableDecl = {
  name: "pedido_externo",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("external_order_id", "text", { notNull: true, default: "" }),
    col("pack_id", "text"),
    col("estado_canal", "text"),
    col("estado", "text", { notNull: true, default: "pendiente_pago" }),
    col("comprador_min", "json"),
    secreto.column("direccion_enc"),
    col("moneda", "text"),
    col("total", "real"),
    col("comisiones", "real"),
    col("costo_envio", "real"),
    col("logistica", "text"),
    col("guia", "text"),
    col("pedido_imperium_id", "text"),
    col("cfdi_id", "text"),
    col("facturacion", "text"),
    col("cerrado_en", "text"),
    col("entregado_en", "text"),
    secreto.column("raw_enc"),
    col("recibido_en", "text"),
    col("actualizado_canal_en", "text"),
  ],
  indexes: [
    {
      name: "uq_pedido_externo_cuenta_orden",
      columns: ["cuenta_id", "external_order_id"],
      unique: true,
    },
  ],
};

export const TABLA_PEDIDO_EXTERNO_LINEA: KirletTableDecl = {
  name: "pedido_externo_linea",
  columns: [
    id(),
    col("pedido_id", "text", { notNull: true, default: "" }),
    col("external_line_id", "text", { notNull: true, default: "" }),
    col("publicacion_id", "text"),
    col("producto_id", "text"),
    col("cantidad", "real", { notNull: true, default: 0 }),
    col("precio", "real"),
    col("reserva_id", "text"),
  ],
  indexes: [
    {
      name: "uq_pedido_externo_linea_pedido_linea",
      columns: ["pedido_id", "external_line_id"],
      unique: true,
    },
  ],
};

export const TABLA_RESERVA_CANAL: KirletTableDecl = {
  name: "reserva_canal",
  columns: [
    id(),
    col("linea_id", "text"),
    col("ubicacion_id", "text"),
    col("lote", "text"),
    col("cantidad", "real", { notNull: true, default: 0 }),
    col("estado", "text", { notNull: true, default: "apartada" }),
    col("dedupe_key", "text", { notNull: true, default: "" }),
    col("expira_en", "text"),
  ],
  indexes: [
    { name: "uq_reserva_canal_dedupe_key", columns: ["dedupe_key"], unique: true },
  ],
};

export const TABLA_TRABAJO_SALIDA: KirletTableDecl = {
  name: "trabajo_salida",
  columns: [
    id(),
    col("tipo", "text", { notNull: true, default: "" }),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("recurso", "text"),
    col("coalesce_key", "text"),
    col("payload", "json"),
    col("prioridad", "text", { notNull: true, default: "normal" }),
    col("estado", "text", { notNull: true, default: "pendiente" }),
    col("intentos", "integer", { notNull: true, default: 0 }),
    col("proximo_intento", "text"),
    col("lease_worker", "text"),
    col("lease_hasta", "text"),
    col("ultimo_error", "text"),
    col("idempotency_key", "text"),
  ],
  indexes: [
    { name: "idx_trabajo_salida_estado_prioridad", columns: ["estado", "prioridad"] },
  ],
};

export const TABLA_BITACORA_API: KirletTableDecl = {
  name: "bitacora_api",
  columns: [
    id(),
    col("cuenta_id", "text"),
    col("endpoint", "text", { notNull: true, default: "" }),
    col("status", "text", { notNull: true, default: "" }),
    col("ms", "integer"),
    col("rate_remaining", "integer"),
    col("ts", "text", { notNull: true, default: "" }),
  ],
};

/** Inbox del kit: índice único en `dedupe_key`. El hub no declara otra tabla. */
export function tabla_evento_entrante(): KirletTableDecl {
  return webhook_inbox_table("evento_entrante");
}

export function tablas_canales(): KirletTableDecl[] {
  return [
    TABLA_CUENTA_CANAL,
    TABLA_PUBLICACION,
    TABLA_MAPEO_SKU,
    TABLA_REGLA_REPARTO,
    TABLA_PEDIDO_EXTERNO,
    TABLA_PEDIDO_EXTERNO_LINEA,
    TABLA_RESERVA_CANAL,
    tabla_evento_entrante(),
    TABLA_TRABAJO_SALIDA,
    TABLA_BITACORA_API,
  ];
}

export function canales_schema_bundle(): KirletSchemaBundle {
  return {
    technicalId: CANALES_TECHNICAL_ID,
    version: CANALES_SCHEMA_VERSION,
    tables: tablas_canales(),
  };
}

export const CAMPOS_SECRETOS_CANALES = ["direccion_enc", "raw_enc"] as const;

export const PERMISOS_CANALES: ReadonlyArray<{ id: string; label: string }> = [
  ["cuenta-canal", "Cuentas"],
  ["publicacion", "Publicaciones"],
  ["mapeo-sku", "Mapeo de SKU"],
  ["regla-reparto", "Reglas de reparto"],
  ["pedido-externo", "Pedidos externos"],
  ["pedido-externo-linea", "Líneas de pedido externo"],
  ["reserva-canal", "Reservas de canal"],
  ["evento-entrante", "Bandeja de eventos"],
  ["trabajo-salida", "Trabajos de salida"],
  ["bitacora-api", "Bitácora"],
].flatMap(([resource, label]) => [
  { id: `subject.canales.${resource}.read`, label: `${label}: leer` },
  { id: `subject.canales.${resource}.write`, label: `${label}: escribir` },
]);

export const WIDGETS_CANALES: readonly KirletManifestWidget[] = [
  {
    id: "cuentas",
    title: "Cuentas",
    subtitle: "Estado de cada tienda",
    icon: "store",
    size: "md",
    capability: "embedded",
    placement: "both",
    pageId: "cuentas",
    permission: "subject.canales.cuenta-canal.read",
    bind: { resource: "cuenta-canal", metric: "count" },
  },
  {
    id: "pedidos-por-surtir",
    title: "Pedidos por surtir",
    subtitle: "Bandeja de todos los canales",
    icon: "clipboard",
    size: "sm",
    capability: "embedded",
    placement: "both",
    pageId: "pedidos-externos",
    permission: "subject.canales.pedido-externo.read",
    bind: { resource: "pedido-externo", metric: "count" },
  },
  {
    id: "eventos",
    title: "Bandeja de eventos",
    subtitle: "Entradas sin procesar",
    icon: "inbox",
    size: "sm",
    capability: "embedded",
    placement: "in-app",
    pageId: "eventos",
    permission: "subject.canales.evento-entrante.read",
    bind: { resource: "evento-entrante", metric: "count" },
  },
];

export class UnicidadCanalError extends Error {
  readonly tabla: string;
  readonly indice: string;

  constructor(tabla: string, indice: string) {
    super(`Ya existe un registro en ${tabla} (${indice}).`);
    this.name = "UnicidadCanalError";
    this.tabla = tabla;
    this.indice = indice;
  }
}

function firma(row: Record<string, unknown>, columns: string[]): string | null {
  const partes: string[] = [];
  for (const column of columns) {
    const value = row[column];
    if (value == null || String(value).trim() === "") return null;
    partes.push(String(value));
  }
  return partes.join("\u0000");
}

/** Índices únicos declarados (columna `unique` o índice `unique`). */
export function indices_unicos(table: KirletTableDecl): Array<{ name: string; columns: string[] }> {
  const out: Array<{ name: string; columns: string[] }> = [];
  for (const column of table.columns) {
    if (column.unique && !column.primaryKey) {
      out.push({ name: `uq_${table.name}_${column.name}`, columns: [column.name] });
    }
  }
  for (const index of table.indexes ?? []) {
    if (index.unique) out.push({ name: index.name, columns: [...index.columns] });
  }
  return out;
}

/**
 * Rechaza la fila si choca con un índice único ya ocupado.
 * Una parte vacía no participa: dos publicaciones sin `external_id` no chocan.
 */
export function assert_fila_unica(
  table: KirletTableDecl,
  existentes: ReadonlyArray<Record<string, unknown>>,
  fila: Record<string, unknown>,
  ignorar_id?: string,
): void {
  for (const index of indices_unicos(table)) {
    const clave = firma(fila, index.columns);
    if (clave == null) continue;
    for (const previa of existentes) {
      if (ignorar_id && String(previa.id ?? "") === ignorar_id) continue;
      if (firma(previa, index.columns) === clave) {
        throw new UnicidadCanalError(table.name, index.name);
      }
    }
  }
}

export function insertar_unico(
  table: KirletTableDecl,
  existentes: Array<Record<string, unknown>>,
  fila: Record<string, unknown>,
): Record<string, unknown> {
  assert_fila_unica(table, existentes, fila);
  const guardada = { ...fila };
  existentes.push(guardada);
  return guardada;
}
