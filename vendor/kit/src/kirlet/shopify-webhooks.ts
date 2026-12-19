/**
 * Webhook: verifica HMAC sobre el cuerpo crudo, guarda en el inbox y responde 200.
 * No llama a la Admin API. El tópico se clasifica después, en el job.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { webhook_dedupe_key, webhook_inbox_route, type WebhookInboxRoute } from "./webhook-inbox.js";

export const TOPICOS_SHOPIFY = [
  "orders/create",
  "orders/updated",
  "orders/cancelled",
  "refunds/create",
  "inventory_levels/update",
  "products/update",
  "app/uninstalled",
  "customers/data_request",
  "customers/redact",
  "shop/redact",
] as const;

export const TOPICOS_CUMPLIMIENTO = ["customers/data_request", "customers/redact", "shop/redact"] as const;

export function topic_graphql(topic: string): string {
  return topic.trim().toUpperCase().replaceAll("/", "_");
}

export const MUTACION_SUSCRIPCION = `mutation Webhook($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
    webhookSubscription { id uri }
    userErrors { field message }
  }
}`;

export type ClaseEventoShopify = "fetch_order" | "reembolso" | "cumplimiento" | "baja" | "conciliar" | "ignorar";

export function firma_webhook_shopify(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body, "utf8").digest("base64");
}

export function webhook_shopify_valido(body: string, header: string | null, secret: string): boolean {
  if (!header || !secret) return false;
  const esperado = firma_webhook_shopify(body, secret);
  const recibido = Buffer.from(header);
  const firma = Buffer.from(esperado);
  if (recibido.length !== firma.length) return false;
  return timingSafeEqual(recibido, firma);
}

export function clasificar_topic(topic: string | null | undefined): ClaseEventoShopify {
  const nombre = String(topic ?? "").trim();
  if (nombre === "orders/create" || nombre === "orders/updated" || nombre === "orders/cancelled") return "fetch_order";
  if (nombre === "refunds/create") return "reembolso";
  if ((TOPICOS_CUMPLIMIENTO as readonly string[]).includes(nombre)) return "cumplimiento";
  if (nombre === "app/uninstalled") return "baja";
  if (nombre === "inventory_levels/update" || nombre === "products/update") return "conciliar";
  return "ignorar";
}

export const RETENCION_DIRECCION_DIAS = 90;

export function direccion_vencida(cerrado_en: string | null | undefined, ahora: Date, dias = RETENCION_DIRECCION_DIAS): boolean {
  if (!cerrado_en) return false;
  const ms = Date.parse(cerrado_en);
  if (!Number.isFinite(ms)) return false;
  return ahora.getTime() >= ms + dias * 24 * 60 * 60 * 1000;
}

export function ruta_webhook_shopify(opts: { client_secret: string; ahora?: () => string }): WebhookInboxRoute {
  return webhook_inbox_route({
    conector: "shopify",
    now: opts.ahora,
    verify: (input) =>
      webhook_shopify_valido(input.body_text, input.headers.get("x-shopify-hmac-sha256"), opts.client_secret),
    topic: (input) => input.headers.get("x-shopify-topic"),
    resource: (input) => {
      const json = input.body_json as { admin_graphql_api_id?: string; id?: number | string } | null;
      if (json?.admin_graphql_api_id) return String(json.admin_graphql_api_id);
      if (json?.id != null) return String(json.id);
      return input.headers.get("x-shopify-webhook-id");
    },
    cuenta_ext: (input) => input.headers.get("x-shopify-shop-domain"),
    dedupe_key: (input) => {
      const evento = input.headers.get("x-shopify-webhook-id");
      if (evento) return `shopify:${evento}`;
      return webhook_dedupe_key({
        conector: "shopify",
        topic: input.headers.get("x-shopify-topic"),
        resource: input.headers.get("x-shopify-shop-domain"),
        body_text: input.body_text,
      });
    },
  });
}
