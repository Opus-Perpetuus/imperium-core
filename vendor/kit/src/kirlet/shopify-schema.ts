/**
 * Esquema `subject_canal_shopify`. Los tokens viven aquí, cifrados, y no en el hub.
 * El client id y el client secret de la app no son columnas.
 */
import type { KirletManifestWidget } from "./widgets.js";
import { webhook_inbox_table } from "./webhook-inbox.js";
import { secret_field } from "./secret-field.js";
import type { KirletSchemaBundle, KirletTableDecl } from "./schema.js";

export const SHOPIFY_TECHNICAL_ID = "subject-canal-shopify";
export const SHOPIFY_SCHEMA_VERSION = 1;
export const SHOPIFY_SLUG = "shopify";

const secreto = secret_field({ slug: SHOPIFY_SLUG });

function col(
  name: string,
  type: "text" | "integer" | "real" | "boolean" | "json",
  extra: { primaryKey?: boolean; notNull?: boolean; default?: string | number | boolean } = {},
) {
  return { name, type, ...extra };
}

const id = () => col("id", "text", { primaryKey: true, notNull: true });

export const TABLA_CREDENCIAL_CUENTA: KirletTableDecl = {
  name: "credencial_cuenta",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("shop", "text", { notNull: true, default: "" }),
    secreto.column("access_token_enc"),
    secreto.column("refresh_token_enc"),
    col("expira_en", "text"),
    col("scopes", "text"),
    col("version", "integer", { notNull: true, default: 0 }),
    col("rotada_en", "text"),
  ],
  indexes: [{ name: "uq_credencial_cuenta_cuenta", columns: ["cuenta_id"], unique: true }],
};

export const TABLA_UBICACION_ALMACEN: KirletTableDecl = {
  name: "ubicacion_almacen",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("location_id", "text", { notNull: true, default: "" }),
    col("almacen_id", "text", { notNull: true, default: "" }),
    col("nombre", "text"),
  ],
  indexes: [
    {
      name: "uq_ubicacion_almacen_cuenta_location",
      columns: ["cuenta_id", "location_id"],
      unique: true,
    },
  ],
};

export const TABLA_VARIANTE_SHOPIFY: KirletTableDecl = {
  name: "variante_shopify",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("publicacion", "text", { notNull: true, default: "" }),
    col("producto_id", "text"),
    col("sku", "text"),
    col("product_gid", "text"),
    col("variant_gid", "text"),
    col("inventory_item_gid", "text"),
    col("location_id", "text"),
    col("cantidad_canal", "integer"),
  ],
  indexes: [
    {
      name: "uq_variante_shopify_cuenta_publicacion",
      columns: ["cuenta_id", "publicacion"],
      unique: true,
    },
  ],
};

export const TABLA_OPERACION_MASIVA: KirletTableDecl = {
  name: "operacion_masiva",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("job_id", "text", { notNull: true, default: "" }),
    col("estado", "text", { notNull: true, default: "creada" }),
    col("creado_en", "text"),
  ],
};

export const TABLA_OAUTH_PENDIENTE: KirletTableDecl = {
  name: "oauth_pendiente",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("shop", "text", { notNull: true, default: "" }),
    secreto.column("code_verifier_enc"),
    col("expira_en", "text", { notNull: true, default: "" }),
  ],
};

export function tabla_evento_shopify(): KirletTableDecl {
  return webhook_inbox_table("evento_entrante");
}

export function tablas_shopify(): KirletTableDecl[] {
  return [
    TABLA_CREDENCIAL_CUENTA,
    TABLA_UBICACION_ALMACEN,
    TABLA_VARIANTE_SHOPIFY,
    tabla_evento_shopify(),
    TABLA_OPERACION_MASIVA,
    TABLA_OAUTH_PENDIENTE,
  ];
}

export function shopify_schema_bundle(): KirletSchemaBundle {
  return {
    technicalId: SHOPIFY_TECHNICAL_ID,
    version: SHOPIFY_SCHEMA_VERSION,
    tables: tablas_shopify(),
  };
}

export const CAMPOS_SECRETOS_SHOPIFY = ["access_token_enc", "refresh_token_enc", "code_verifier_enc"] as const;

export const PERMISOS_SHOPIFY: ReadonlyArray<{ id: string; label: string }> = [
  ["shopify-credencial", "Credenciales"],
  ["shopify-ubicacion", "Ubicaciones"],
  ["shopify-variante", "Variantes"],
  ["shopify-evento", "Bandeja de eventos"],
  ["shopify-masivo", "Importaciones"],
].flatMap(([resource, label]) => [
  { id: `subject.canal-shopify.${resource}.read`, label: `${label}: leer` },
  { id: `subject.canal-shopify.${resource}.write`, label: `${label}: escribir` },
]);

export const WIDGETS_SHOPIFY: readonly KirletManifestWidget[] = [
  {
    id: "tiendas",
    title: "Tiendas Shopify",
    subtitle: "Dominio y vencimiento del token",
    icon: "store",
    size: "md",
    capability: "embedded",
    placement: "both",
    pageId: "credenciales",
    permission: "subject.canal-shopify.shopify-credencial.read",
    bind: { resource: "shopify-credencial", metric: "count" },
  },
];
