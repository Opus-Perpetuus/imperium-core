//   #region WEBHOOK INBOX (eventos públicos: guardar y responder 200)

/**
 * Inbox de webhooks públicos: valida (si la app pasa `verify`), guarda el
 * evento crudo con su llave de deduplicación y responde 200 de inmediato.
 * El procesamiento —pedir el detalle al proveedor, aplicar el upsert— queda
 * para el job que lee `pending_webhook_events`; nunca corre en el request,
 * porque el proveedor reintenta o desactiva el tópico si tardas.
 *
 * Uso en una ruta pública de la app:
 *
 * ```ts
 * routes: define_routes({
 *   "POST /canal-webhooks/mercadolibre": webhook_inbox_route({
 *     conector: "mercadolibre",
 *     topic: (e) => e.body_json?.topic ?? null,
 *     resource: (e) => e.body_json?.resource ?? null,
 *   }),
 * })
 * ```
 *
 * La tabla la declara la app con `webhook_inbox_table()` (índice único en
 * `dedupe_key`): un duplicado concurrente que no alcanza el chequeo previo
 * choca con el índice y también cuenta como duplicado, no como error.
 */
import { createHash } from "node:crypto";
import type { KirletDataClient, DomainRow } from "./data-client.js";
import type { KirletCtx } from "./define-module.js";
import { json_response, new_id, now_iso } from "./http.js";
import type { KirletPublicAccess } from "./manifest.js";
import type { KirletTableDecl } from "./schema.js";

export type WebhookEventInput = {
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: Headers;
  /** Cuerpo tal cual llegó (la firma se verifica sobre este texto). */
  body_text: string;
  /** JSON parseado si el cuerpo era JSON; `null` si no lo era. */
  body_json: unknown | null;
  received_at: string;
};

export type WebhookInboxOptions = {
  /** Nombre del canal/conector que manda el evento («mercadolibre», «shopify»…). */
  conector: string;
  /** Tabla del inbox (default `evento_entrante`). */
  table?: string;
  /** Acceso público de la ruta (default `anonymous`). */
  public_access?: KirletPublicAccess;
  /**
   * Prueba de origen firmada con el secreto (firma HMAC del proveedor, como
   * en `webhook-guards.ts` del núcleo). Si devuelve `false` o lanza, el
   * evento no se guarda y se responde 401. Sin `verify` no hay prueba.
   */
  verify?: (
    input: WebhookEventInput,
  ) => void | boolean | Promise<void | boolean>;
  /** Llave de deduplicación a la medida (debe incluir conector/tópico/recurso). */
  dedupe_key?: (input: WebhookEventInput) => string;
  topic?: (input: WebhookEventInput) => string | null | undefined;
  resource?: (input: WebhookEventInput) => string | null | undefined;
  cuenta_ext?: (input: WebhookEventInput) => string | null | undefined;
  /**
   * Aviso posterior a guardar (despertar al job, avisar al hub), solo la
   * primera vez que llega el evento. Se dispara sin esperar su término:
   * la respuesta 200 no depende de él.
   */
  after_store?: (row: DomainRow) => void | Promise<void>;
  /** Reloj del `recibido_en` (default `now_iso`); inyectable en specs. */
  now?: () => string;
};

export type WebhookStoreResult = {
  duplicate: boolean;
  dedupe_key: string;
  row: DomainRow | null;
};

function sha256_hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Llave por defecto: `sha256(conector|topic|resource|cuenta_ext|sha256(cuerpo))`.
 * El hash del cuerpo hace que una reentrega idéntica deduplique aunque el
 * proveedor no mande id de evento; si dos avisos distintos traen el mismo
 * cuerpo y los mismos tópico/recurso, son el mismo evento a estos efectos.
 */
export function webhook_dedupe_key(input: {
  conector: string;
  topic?: string | null;
  resource?: string | null;
  cuenta_ext?: string | null;
  body_text: string;
}): string {
  return sha256_hex(
    [
      String(input.conector ?? ""),
      String(input.topic ?? ""),
      String(input.resource ?? ""),
      String(input.cuenta_ext ?? ""),
      sha256_hex(String(input.body_text ?? "")),
    ].join("|"),
  );
}

function inbox_table_name(table?: string): string {
  const name = String(table ?? "").trim() || "evento_entrante";
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) {
    throw new Error(`webhook inbox: nombre de tabla inválido: ${name}`);
  }
  return name;
}

/** Declara la tabla del inbox con índice único en `dedupe_key` (plan §3.3, `evento_entrante`). */
export function webhook_inbox_table(name = "evento_entrante"): KirletTableDecl {
  const table = String(name ?? "").trim() || "evento_entrante";
  if (!/^[a-z_][a-z0-9_]*$/i.test(table)) {
    throw new Error(`webhook_inbox_table: nombre de tabla inválido: ${table}`);
  }
  return {
    name: table,
    columns: [
      { name: "id", type: "text", primaryKey: true },
      { name: "conector", type: "text", notNull: true },
      { name: "cuenta_ext", type: "text" },
      { name: "topic", type: "text" },
      { name: "resource", type: "text" },
      { name: "dedupe_key", type: "text", notNull: true },
      { name: "recibido_en", type: "text", notNull: true },
      { name: "estado", type: "text", notNull: true, default: "nuevo" },
      { name: "intentos", type: "integer", notNull: true, default: 0 },
      { name: "payload", type: "text", notNull: true, default: "" },
    ],
    indexes: [{ name: `uq_${table}_dedupe_key`, columns: ["dedupe_key"], unique: true }],
  };
}

function is_unique_violation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /unique|duplicate|23505/i.test(message);
}

/** Guarda el evento una sola vez por `dedupe_key`; el duplicado devuelve la fila ya guardada. */
export async function store_webhook_event(
  data: KirletDataClient,
  opts: WebhookInboxOptions,
  input: WebhookEventInput,
): Promise<WebhookStoreResult> {
  const table = inbox_table_name(opts.table);
  const topic = opts.topic?.(input) ?? null;
  const resource = opts.resource?.(input) ?? null;
  const cuenta_ext = opts.cuenta_ext?.(input) ?? null;
  const dedupe_key =
    opts.dedupe_key?.(input) ??
    webhook_dedupe_key({ conector: opts.conector, topic, resource, cuenta_ext, body_text: input.body_text });

  const existing = await data.findOne(table, { dedupe_key });
  if (existing) return { duplicate: true, dedupe_key, row: existing };

  const row: DomainRow = {
    id: new_id("evt"),
    conector: opts.conector,
    cuenta_ext,
    topic,
    resource,
    dedupe_key,
    recibido_en: input.received_at,
    estado: "nuevo",
    intentos: 0,
    payload: input.body_text,
  };
  try {
    const inserted = await data.insert(table, row);
    return { duplicate: false, dedupe_key, row: inserted };
  } catch (err) {
    if (!is_unique_violation(err)) throw err;
    // Otro request ganó la carrera entre el chequeo y el insert: duplicado.
    const winner = await data.findOne(table, { dedupe_key });
    return { duplicate: true, dedupe_key, row: winner };
  }
}

/** Eventos pendientes para el job procesador, del más viejo al más nuevo. */
export async function pending_webhook_events(
  data: KirletDataClient,
  opts?: { table?: string; limit?: number },
): Promise<DomainRow[]> {
  return data.findMany(inbox_table_name(opts?.table), {
    where: { estado: "nuevo" },
    orderBy: { recibido_en: "asc" },
    limit: opts?.limit,
  });
}

function log_inbox(ctx: KirletCtx, message: string): void {
  try {
    ctx.nox.logs.record({ level: "error", message, path: ctx.path, method: ctx.method });
  } catch {
    // El log nunca debe tumbar la respuesta al proveedor.
  }
}

/**
 * Handler tipado de la ruta pública: lee el cuerpo crudo una sola vez,
 * verifica, guarda y responde 200. Si guardar falla responde 500 para que
 * el proveedor reintente (un 200 sin guardar perdería el evento).
 */
export function webhook_inbox_handler(
  opts: WebhookInboxOptions,
): (ctx: KirletCtx) => Promise<Response> {
  return async (ctx: KirletCtx) => {
    const body_text = await ctx.req.text();
    let body_json: unknown | null = null;
    if (body_text.trim()) {
      try {
        body_json = JSON.parse(body_text) as unknown;
      } catch {
        body_json = null;
      }
    }
    const input: WebhookEventInput = {
      method: ctx.method,
      path: ctx.path,
      params: ctx.params,
      query: ctx.query,
      headers: ctx.req.headers,
      body_text,
      body_json,
      received_at: (opts.now ?? now_iso)(),
    };

    if (opts.verify) {
      let ok: void | boolean;
      try {
        ok = await opts.verify(input);
      } catch {
        ok = false;
      }
      if (ok === false) {
        return json_response({ error: "webhook_rejected", message: "Webhook rechazado." }, 401);
      }
    }

    let stored: WebhookStoreResult;
    try {
      stored = await store_webhook_event(ctx.data, opts, input);
    } catch (err) {
      log_inbox(
        ctx,
        `webhook_inbox ${opts.conector}: no se pudo guardar el evento: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return json_response({ error: "webhook_store_failed", message: "No se pudo guardar el evento." }, 500);
    }

    if (opts.after_store && !stored.duplicate && stored.row) {
      try {
        const pending = opts.after_store(stored.row);
        if (pending && typeof pending.catch === "function") {
          pending.catch((err: unknown) => {
            log_inbox(
              ctx,
              `webhook_inbox ${opts.conector}: after_store falló: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
        }
      } catch (err) {
        log_inbox(
          ctx,
          `webhook_inbox ${opts.conector}: after_store falló: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return json_response({ ok: true, duplicate: stored.duplicate }, 200);
  };
}

export type WebhookInboxRoute = {
  public_access: KirletPublicAccess;
  handler: (ctx: KirletCtx) => Promise<Response>;
};

/** Entrada lista para `define_routes`: ruta pública que guarda y responde 200. */
export function webhook_inbox_route(opts: WebhookInboxOptions): WebhookInboxRoute {
  return {
    public_access: opts.public_access ?? "anonymous",
    handler: webhook_inbox_handler(opts),
  };
}

//   #endregion WEBHOOK INBOX (eventos públicos: guardar y responder 200)
