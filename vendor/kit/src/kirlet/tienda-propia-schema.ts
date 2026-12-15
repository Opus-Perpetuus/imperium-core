/**
 * Esquema del conector `subject-canal-tienda-propia`.
 * El token vive en `credencial_cuenta` y no sale en el catálogo CRUD.
 */
import type { KirletManifestWidget } from "./widgets.js";
import { webhook_inbox_table } from "./webhook-inbox.js";
import { secret_field } from "./secret-field.js";
import type { KirletSchemaBundle, KirletTableDecl } from "./schema.js";

export const TIENDA_PROPIA_TECHNICAL_ID = "subject-canal-tienda-propia";
export const TIENDA_PROPIA_SCHEMA_VERSION = 1;

const secreto = secret_field({ slug: "tienda-propia" });

function col(
  name: string,
  type: "text" | "integer" | "real" | "boolean" | "json",
  extra: { primaryKey?: boolean; notNull?: boolean; default?: string | number | boolean } = {},
) {
  return { name, type, ...extra };
}

const id = () => col("id", "text", { primaryKey: true, notNull: true });

export const TABLA_CUENTA_TIENDA: KirletTableDecl = {
  name: "cuenta_tienda",
  columns: [
    id(),
    col("nombre", "text", { notNull: true, default: "" }),
    col("estado", "text", { notNull: true, default: "conectando" }),
    col("expira_en", "text"),
    col("scopes", "text"),
    col("almacenes_origen", "json"),
    col("sucursales", "json"),
    col("envio_local", "boolean", { notNull: true, default: false }),
    col("porcentaje_precio", "real", { notNull: true, default: 0 }),
  ],
};

export const TABLA_CREDENCIAL_CUENTA: KirletTableDecl = {
  name: "credencial_cuenta",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    secreto.column("access_token_enc"),
    secreto.column("refresh_token_enc"),
    col("expira_en", "text"),
    col("scopes", "text"),
    col("version", "integer", { notNull: true, default: 1 }),
  ],
  indexes: [{ name: "uq_credencial_cuenta_cuenta", columns: ["cuenta_id"], unique: true }],
};

export const TABLA_PUBLICACION_TIENDA: KirletTableDecl = {
  name: "publicacion_tienda",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("producto_id", "text", { notNull: true, default: "" }),
    col("external_id", "text", { notNull: true, default: "" }),
    col("sku", "text"),
    col("stock", "real"),
    col("precio", "real"),
    col("source", "text", { notNull: true, default: "inventario" }),
    col("destacado", "boolean", { notNull: true, default: false }),
  ],
  indexes: [
    {
      name: "uq_publicacion_tienda_cuenta_producto",
      columns: ["cuenta_id", "producto_id"],
      unique: true,
    },
  ],
};

export const TABLA_RESERVA_CHECKOUT: KirletTableDecl = {
  name: "reserva_checkout",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("carrito_id", "text", { notNull: true, default: "" }),
    col("linea_id", "text", { notNull: true, default: "" }),
    col("producto_id", "text", { notNull: true, default: "" }),
    col("cantidad", "real", { notNull: true, default: 0 }),
    col("dedupe_key", "text", { notNull: true, default: "" }),
    col("estado", "text", { notNull: true, default: "apartada" }),
    col("expira_en", "text"),
  ],
  indexes: [{ name: "uq_reserva_checkout_dedupe_key", columns: ["dedupe_key"], unique: true }],
};

export const TABLA_ENTREGA_TIENDA: KirletTableDecl = {
  name: "entrega_tienda",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("pedido_id", "text", { notNull: true, default: "" }),
    col("modo", "text", { notNull: true, default: "" }),
    col("sucursal_id", "text"),
    col("guia", "text"),
  ],
};

export const TABLA_PEDIDO_TIENDA: KirletTableDecl = {
  name: "pedido_tienda",
  columns: [
    id(),
    col("cuenta_id", "text", { notNull: true, default: "" }),
    col("pedido_ext", "text", { notNull: true, default: "" }),
    col("modo_facturacion", "text"),
    col("rfc", "text"),
    secreto.column("direccion_enc"),
    col("cerrado_en", "text"),
  ],
  indexes: [
    {
      name: "uq_pedido_tienda_cuenta_pedido",
      columns: ["cuenta_id", "pedido_ext"],
      unique: true,
    },
  ],
};

export function tabla_evento_tienda(): KirletTableDecl {
  return webhook_inbox_table("evento_entrante");
}

export function tablas_tienda_propia(): KirletTableDecl[] {
  return [
    TABLA_CUENTA_TIENDA,
    TABLA_CREDENCIAL_CUENTA,
    TABLA_PUBLICACION_TIENDA,
    TABLA_RESERVA_CHECKOUT,
    TABLA_ENTREGA_TIENDA,
    TABLA_PEDIDO_TIENDA,
    tabla_evento_tienda(),
  ];
}

export function tienda_propia_schema_bundle(): KirletSchemaBundle {
  return {
    technicalId: TIENDA_PROPIA_TECHNICAL_ID,
    version: TIENDA_PROPIA_SCHEMA_VERSION,
    tables: tablas_tienda_propia(),
  };
}

export const CAMPOS_SECRETOS_TIENDA_PROPIA = ["access_token_enc", "refresh_token_enc", "direccion_enc"] as const;

export const PERMISOS_TIENDA_PROPIA: ReadonlyArray<{ id: string; label: string }> = [
  ["cuenta-tienda", "Cuentas"],
  ["publicacion-tienda", "Publicaciones"],
  ["reserva-checkout", "Reservas"],
  ["entrega-tienda", "Entregas"],
].flatMap(([resource, label]) => [
  { id: `subject.canal-tienda-propia.${resource}.read`, label: `${label}: leer` },
  { id: `subject.canal-tienda-propia.${resource}.write`, label: `${label}: escribir` },
]);

export const WIDGETS_TIENDA_PROPIA: readonly KirletManifestWidget[] = [
  {
    id: "reservas-activas",
    title: "Reservas de checkout",
    subtitle: "Apartados con vigencia",
    icon: "bag-shopping",
    size: "sm",
    capability: "embedded",
    placement: "both",
    pageId: "reservas",
    permission: "subject.canal-tienda-propia.reserva-checkout.read",
    bind: { resource: "reserva-checkout", metric: "count" },
  },
];
