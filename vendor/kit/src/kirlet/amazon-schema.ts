/**
 * Esquema `subject_canal_amazon`. El token de cada cuenta vive aquí,
 * cifrado, y no hay módulo de catálogo sobre `credencial_cuenta`.
 */
import type { KirletManifestWidget } from "./widgets.js";
import { webhook_inbox_table } from "./webhook-inbox.js";
import { secret_field } from "./secret-field.js";
import type { KirletSchemaBundle, KirletTableDecl } from "./schema.js";

export const AMAZON_TECHNICAL_ID = "subject-canal-amazon";
export const AMAZON_SCHEMA_VERSION = 2;
export const RETENCION_DIRECCION_AMAZON_DIAS = 30;
export const MARKETPLACE_AMAZON_MX = "A1AM78C64UM0Y8";
export const MAX_CUENTAS_AMAZON = 25;

const secreto = secret_field({ slug: "amazon" });

function col(
  name: string,
  type: "text" | "integer" | "real" | "boolean" | "json",
  extra: { primaryKey?: boolean; notNull?: boolean; default?: string | number | boolean } = {},
) {
  return { name, type, ...extra };
}

const id = () => col("id", "text", { primaryKey: true, notNull: true });

/** Proyección sin secretos. El catálogo lee esta tabla, no `credencial_cuenta`. */
export const TABLA_CUENTA_AMAZON: KirletTableDecl = {
  name: "cuenta_amazon",
  columns: [
    id(),
    col("selling_partner_id", "text", { notNull: true, default: "" }),
    col("alias", "text", { notNull: true, default: "" }),
    col("sitio", "text", { notNull: true, default: "MX" }),
    col("marketplace_id", "text", { notNull: true, default: MARKETPLACE_AMAZON_MX }),
    col("estado", "text", { notNull: true, default: "conectando" }),
    col("expira_en", "text"),
    col("retencion_direccion_dias", "integer", { notNull: true, default: RETENCION_DIRECCION_AMAZON_DIAS }),
  ],
};

export const TABLA_CREDENCIAL_AMAZON: KirletTableDecl = {
  name: "credencial_cuenta",
  columns: [
    id(),
    col("selling_partner_id", "text", { notNull: true, default: "" }),
    col("alias", "text", { notNull: true, default: "" }),
    col("sitio", "text", { notNull: true, default: "MX" }),
    col("marketplace_id", "text", { notNull: true, default: MARKETPLACE_AMAZON_MX }),
    col("estado", "text", { notNull: true, default: "conectando" }),
    secreto.column("access_token_enc"),
    secreto.column("refresh_token_enc"),
    col("expira_en", "text"),
    col("scopes", "text"),
    col("version", "integer", { notNull: true, default: 0 }),
    col("rotada_en", "text"),
    col("ultimo_rate", "real"),
  ],
  indexes: [
    { name: "uq_credencial_selling_partner", columns: ["selling_partner_id"], unique: true },
  ],
};

export const TABLA_OAUTH_PENDIENTE: KirletTableDecl = {
  name: "oauth_pendiente",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("nonce", "text", { notNull: true, default: "" }),
    secreto.column("code_verifier_enc"),
    col("expira_en", "text", { notNull: true, default: "" }),
  ],
  indexes: [{ name: "uq_oauth_nonce", columns: ["nonce"], unique: true }],
};

export const TABLA_LIQUIDACION: KirletTableDecl = {
  name: "liquidacion",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("transaction_id", "text", { notNull: true, default: "" }),
    col("settlement_id", "text"),
    col("order_id", "text"),
    col("tipo", "text"),
    col("estado", "text"),
    col("moneda", "text", { notNull: true, default: "MXN" }),
    col("total", "real"),
    col("comisiones", "real"),
    col("posted_en", "text"),
  ],
  indexes: [
    { name: "uq_liquidacion_cuenta_txn", columns: ["cuenta_id", "transaction_id"], unique: true },
  ],
};

export const TABLA_DATO_COMPRADOR: KirletTableDecl = {
  name: "dato_comprador",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("external_order_id", "text", { notNull: true, default: "" }),
    secreto.column("direccion_enc"),
    col("cerrado_en", "text"),
    col("purgado_en", "text"),
  ],
  indexes: [
    {
      name: "uq_dato_comprador_pedido",
      columns: ["cuenta_id", "external_order_id"],
      unique: true,
    },
  ],
};

export const TABLA_FACTURA_CANAL: KirletTableDecl = {
  name: "factura_canal",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("external_order_id", "text", { notNull: true, default: "" }),
    col("pdf_ref", "text"),
    col("xml_ref", "text"),
    col("registrada_en", "text"),
  ],
};

export const TABLA_SUSCRIPCION_SQS: KirletTableDecl = {
  name: "suscripcion_sqs",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("tipo", "text", { notNull: true, default: "" }),
    col("destination_id", "text"),
    col("subscription_id", "text"),
  ],
  indexes: [
    { name: "uq_suscripcion_cuenta_tipo", columns: ["cuenta_id", "tipo"], unique: true },
  ],
};

export const TABLA_PUSH_APLICADO: KirletTableDecl = {
  name: "push_aplicado",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("tipo", "text", { notNull: true, default: "" }),
    col("idempotency_key", "text", { notNull: true, default: "" }),
    col("payload", "text"),
    col("aplicado_en", "text"),
  ],
  indexes: [
    { name: "uq_push_idempotencia", columns: ["cuenta_id", "tipo", "idempotency_key"], unique: true },
  ],
};

export const TABLA_LISTING_CACHE: KirletTableDecl = {
  name: "listing_cache",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("sku", "text", { notNull: true, default: "" }),
    col("cantidad", "real"),
    col("precio", "real"),
  ],
  indexes: [{ name: "uq_listing_cuenta_sku", columns: ["cuenta_id", "sku"], unique: true }],
};

export function tabla_evento_amazon(): KirletTableDecl {
  return webhook_inbox_table("evento_entrante");
}

export function tablas_amazon(): KirletTableDecl[] {
  return [
    TABLA_CUENTA_AMAZON,
    TABLA_CREDENCIAL_AMAZON,
    TABLA_OAUTH_PENDIENTE,
    tabla_evento_amazon(),
    TABLA_LIQUIDACION,
    TABLA_DATO_COMPRADOR,
    TABLA_FACTURA_CANAL,
    TABLA_SUSCRIPCION_SQS,
    TABLA_PUSH_APLICADO,
    TABLA_LISTING_CACHE,
  ];
}

export function amazon_schema_bundle(): KirletSchemaBundle {
  return {
    technicalId: AMAZON_TECHNICAL_ID,
    version: AMAZON_SCHEMA_VERSION,
    tables: tablas_amazon(),
  };
}

export const CAMPOS_SECRETOS_AMAZON = [
  "access_token_enc",
  "refresh_token_enc",
  "code_verifier_enc",
  "direccion_enc",
] as const;

export const PERMISOS_AMAZON: ReadonlyArray<{ id: string; label: string }> = [
  ["cuenta-amazon", "Cuentas Amazon"],
  ["liquidacion", "Liquidaciones"],
].flatMap(([resource, label]) => [
  { id: `subject.canal-amazon.${resource}.read`, label: `${label}: leer` },
  { id: `subject.canal-amazon.${resource}.write`, label: `${label}: escribir` },
]);

export const WIDGETS_AMAZON: readonly KirletManifestWidget[] = [
  {
    id: "cuentas-amazon",
    title: "Cuentas Amazon",
    subtitle: "Seller Central MX",
    icon: "store",
    size: "md",
    capability: "embedded",
    placement: "both",
    pageId: "cuentas-amazon",
    permission: "subject.canal-amazon.cuenta-amazon.read",
    bind: { resource: "cuenta-amazon", metric: "count" },
  },
];
