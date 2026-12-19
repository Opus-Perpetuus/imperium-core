import type { KirletManifestWidget } from "./widgets.js";
import { webhook_inbox_table } from "./webhook-inbox.js";
import { secret_field } from "./secret-field.js";
import type { KirletSchemaBundle, KirletTableDecl } from "./schema.js";

export const MERCADOLIBRE_TECHNICAL_ID = "subject-canal-mercadolibre";
export const MERCADOLIBRE_SCHEMA_VERSION = 2;

const secreto = secret_field({ slug: "mercadolibre" });

function col(
  name: string,
  type: "text" | "integer" | "real" | "boolean" | "json",
  extra: { primaryKey?: boolean; notNull?: boolean; default?: string | number | boolean } = {},
) {
  return { name, type, ...extra };
}

const id = () => col("id", "text", { primaryKey: true, notNull: true });

export const TABLA_CREDENCIAL_ML: KirletTableDecl = {
  name: "credencial_cuenta",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("user_id", "text", { notNull: true, default: "" }),
    secreto.column("access_token_enc"),
    secreto.column("refresh_token_enc"),
    col("expira_en", "text"),
    col("scopes", "text"),
    col("version", "integer", { notNull: true, default: 1 }),
    col("rotada_en", "text"),
    col("multiorigen", "boolean", { notNull: true, default: false }),
    col("estado", "text", { notNull: true, default: "conectando" }),
  ],
  indexes: [
    { name: "uq_credencial_cuenta_id", columns: ["cuenta_id"], unique: true },
    { name: "uq_credencial_user_id", columns: ["user_id"], unique: true },
  ],
};

export const TABLA_OAUTH_PENDIENTE: KirletTableDecl = {
  name: "oauth_pendiente",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("nonce", "text", { notNull: true, default: "" }),
    secreto.column("verifier_enc"),
    col("code_challenge", "text", { notNull: true, default: "" }),
    col("expira_en", "text", { notNull: true, default: "" }),
  ],
  indexes: [{ name: "uq_oauth_pendiente_nonce", columns: ["nonce"], unique: true }],
};

export const TABLA_PUBLICACION_ML: KirletTableDecl = {
  name: "publicacion_ml",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("external_id", "text", { notNull: true, default: "" }),
    col("producto_id", "text", { notNull: true, default: "" }),
    col("sku", "text"),
    col("gtin", "text"),
    col("inventory_id", "text"),
    col("user_product_id", "text"),
    col("family_name", "text"),
    col("logistica", "text", { notNull: true, default: "" }),
    col("origen", "text", { notNull: true, default: "manual" }),
  ],
  indexes: [
    {
      name: "uq_publicacion_ml_cuenta_external",
      columns: ["cuenta_id", "external_id"],
      unique: true,
    },
  ],
};

export const TABLA_IDEMPOTENCIA_ML: KirletTableDecl = {
  name: "idempotencia_ml",
  columns: [
    id(),
    col("clave", "text", { notNull: true, default: "" }),
    col("aplicado_en", "text", { notNull: true, default: "" }),
  ],
  indexes: [{ name: "uq_idempotencia_ml_clave", columns: ["clave"], unique: true }],
};

export const TABLA_BANDEJA_ML: KirletTableDecl = {
  name: "bandeja_ml",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("tipo", "text", { notNull: true, default: "" }),
    col("external_id", "text", { notNull: true, default: "" }),
    col("texto", "text", { notNull: true, default: "" }),
    col("estado", "text", { notNull: true, default: "pendiente" }),
    col("respuesta", "text"),
  ],
};

export const TABLA_POSTVENTA_ML: KirletTableDecl = {
  name: "postventa_ml",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("tipo", "text", { notNull: true, default: "" }),
    col("external_id", "text", { notNull: true, default: "" }),
    col("estado", "text", { notNull: true, default: "" }),
    col("pedido_externo", "text"),
  ],
};

export const TABLA_DIRECCION_ML: KirletTableDecl = {
  name: "pedido_direccion_ml",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("external_order_id", "text", { notNull: true, default: "" }),
    secreto.column("direccion_enc"),
    col("cerrado_en", "text"),
  ],
  indexes: [
    {
      name: "uq_direccion_ml_cuenta_orden",
      columns: ["cuenta_id", "external_order_id"],
      unique: true,
    },
  ],
};

export const TABLA_BITACORA_ML: KirletTableDecl = {
  name: "bitacora_ml",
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

export const TABLA_TRABAJO_ML: KirletTableDecl = {
  name: "trabajo_ml",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("tipo", "text", { notNull: true, default: "" }),
    col("estado", "text", { notNull: true, default: "pendiente" }),
  ],
};

export const TABLA_FULL_OPERACION: KirletTableDecl = {
  name: "full_operacion",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("operation_id", "text", { notNull: true, default: "" }),
    col("tipo", "text", { notNull: true, default: "" }),
    col("inventory_id", "text", { notNull: true, default: "" }),
    col("cantidad", "real", { notNull: true, default: 0 }),
    col("fecha", "text", { notNull: true, default: "" }),
    col("inbound_id", "text"),
    col("shipment_id", "text"),
    col("estado", "text", { notNull: true, default: "guardada" }),
  ],
  indexes: [{ name: "uq_full_operacion_id", columns: ["operation_id"], unique: true }],
};

export const TABLA_FULL_ENVIO: KirletTableDecl = {
  name: "full_envio",
  columns: [
    id(),
    col("folio", "text", { notNull: true, default: "" }),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("almacen_origen_id", "text", { notNull: true, default: "" }),
    col("estado", "text", { notNull: true, default: "borrador" }),
    col("inbound_id", "text"),
    col("cita_en", "text"),
    col("orden_surtido", "text", { notNull: true, default: "" }),
    col("creado_en", "text", { notNull: true, default: "" }),
  ],
  indexes: [{ name: "uq_full_envio_folio", columns: ["folio"], unique: true }],
};

export const TABLA_FULL_ENVIO_LINEA: KirletTableDecl = {
  name: "full_envio_linea",
  columns: [
    id(),
    col("envio_id", "text", { notNull: true, default: "" }),
    col("producto_id", "text", { notNull: true, default: "" }),
    col("inventory_id", "text"),
    col("sku", "text", { notNull: true, default: "" }),
    col("gtin", "text"),
    col("codigo_ml", "text", { notNull: true, default: "" }),
    col("sugerido", "real", { notNull: true, default: 0 }),
    col("declarado", "real", { notNull: true, default: 0 }),
    col("enviado", "real", { notNull: true, default: 0 }),
    col("recibido", "real", { notNull: true, default: 0 }),
    col("danado", "real", { notNull: true, default: 0 }),
    col("empaque", "integer", { notNull: true, default: 1 }),
  ],
  indexes: [{ name: "ix_full_envio_linea_envio", columns: ["envio_id"] }],
};

export const TABLA_FULL_SNAPSHOT: KirletTableDecl = {
  name: "full_snapshot",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("inventory_id", "text", { notNull: true, default: "" }),
    col("tomado_en", "text", { notNull: true, default: "" }),
    col("total", "real", { notNull: true, default: 0 }),
    col("available_quantity", "real", { notNull: true, default: 0 }),
    col("not_available_quantity", "real", { notNull: true, default: 0 }),
    col("not_available_detail", "text", { notNull: true, default: "[]" }),
  ],
};

export const TABLA_FULL_CONFIG: KirletTableDecl = {
  name: "full_config",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("alias", "text", { notNull: true, default: "" }),
    col("almacen_origen_id", "text", { notNull: true, default: "" }),
    col("ubicacion_full_id", "text"),
    col("ubicacion_transito_id", "text"),
    col("dias_cobertura", "integer", { notNull: true, default: 30 }),
    col("dias_transito", "integer", { notNull: true, default: 5 }),
    col("dias_venta", "integer", { notNull: true, default: 30 }),
    col("empaque", "integer", { notNull: true, default: 1 }),
    col("tope_skus", "integer", { notNull: true, default: 10 }),
    col("maximo_full", "integer"),
  ],
  indexes: [{ name: "uq_full_config_cuenta", columns: ["cuenta_id"], unique: true }],
};

export const TABLA_FULL_CONFIG_PRODUCTO: KirletTableDecl = {
  name: "full_config_producto",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("producto_id", "text", { notNull: true, default: "" }),
    col("dias_cobertura", "integer"),
    col("dias_transito", "integer"),
    col("dias_venta", "integer"),
    col("empaque", "integer"),
    col("maximo_full", "integer"),
  ],
  indexes: [
    {
      name: "uq_full_config_producto",
      columns: ["cuenta_id", "producto_id"],
      unique: true,
    },
  ],
};

export function tabla_evento_ml(): KirletTableDecl {
  return webhook_inbox_table("evento_entrante");
}

export function tablas_mercadolibre(): KirletTableDecl[] {
  return [
    TABLA_CREDENCIAL_ML,
    TABLA_OAUTH_PENDIENTE,
    TABLA_PUBLICACION_ML,
    TABLA_IDEMPOTENCIA_ML,
    TABLA_BANDEJA_ML,
    TABLA_POSTVENTA_ML,
    TABLA_DIRECCION_ML,
    TABLA_BITACORA_ML,
    TABLA_TRABAJO_ML,
    TABLA_FULL_OPERACION,
    TABLA_FULL_ENVIO,
    TABLA_FULL_ENVIO_LINEA,
    TABLA_FULL_SNAPSHOT,
    TABLA_FULL_CONFIG,
    TABLA_FULL_CONFIG_PRODUCTO,
    tabla_evento_ml(),
  ];
}

export function mercadolibre_schema_bundle(): KirletSchemaBundle {
  return {
    technicalId: MERCADOLIBRE_TECHNICAL_ID,
    version: MERCADOLIBRE_SCHEMA_VERSION,
    tables: tablas_mercadolibre(),
  };
}

export const CAMPOS_SECRETOS_ML = [
  "access_token_enc",
  "refresh_token_enc",
  "verifier_enc",
  "direccion_enc",
] as const;

export const PERMISOS_MERCADOLIBRE: ReadonlyArray<{ id: string; label: string }> = [
  ["cuenta-ml", "Cuentas de Mercado Libre"],
  ["publicacion-ml", "Publicaciones de Mercado Libre"],
  ["bandeja-ml", "Preguntas y mensajes"],
  ["postventa-ml", "Reclamos y devoluciones"],
].flatMap(([resource, label]) => [
  { id: `subject.canal-mercadolibre.${resource}.read`, label: `${label}: leer` },
  { id: `subject.canal-mercadolibre.${resource}.write`, label: `${label}: escribir` },
]);

export const WIDGETS_MERCADOLIBRE: readonly KirletManifestWidget[] = [
  {
    id: "cuentas",
    title: "Cuentas Mercado Libre",
    subtitle: "Token y webhooks, sin secretos",
    icon: "store",
    size: "md",
    capability: "embedded",
    placement: "both",
    pageId: "cuentas",
    permission: "subject.canal-mercadolibre.cuenta-ml.read",
    bind: { resource: "cuenta-ml", metric: "count" },
  },
  {
    id: "bandeja",
    title: "Preguntas y mensajes",
    subtitle: "Respuesta manual",
    icon: "message",
    size: "sm",
    capability: "embedded",
    placement: "both",
    pageId: "bandeja",
    permission: "subject.canal-mercadolibre.bandeja-ml.read",
    bind: { resource: "bandeja-ml", metric: "count" },
  },
  {
    id: "postventa",
    title: "Reclamos",
    subtitle: "Cancelaciones y devoluciones",
    icon: "undo",
    size: "sm",
    capability: "embedded",
    placement: "in-app",
    pageId: "postventa",
    permission: "subject.canal-mercadolibre.postventa-ml.read",
    bind: { resource: "postventa-ml", metric: "count" },
  },
];
