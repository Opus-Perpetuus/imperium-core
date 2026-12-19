import { createHash } from "node:crypto";
import type { KirletDataClient, DomainRow } from "./data-client.js";
import { MemoryKirletDataClient } from "./memory-data-client.js";
import type { KirletCtx } from "./define-module.js";
import { json_response, new_id } from "./http.js";
import { store_webhook_event, webhook_dedupe_key, type WebhookEventInput } from "./webhook-inbox.js";
import { create_token_keyring, decrypt_token, encrypt_token, type TokenKeyring } from "./secret-field.js";
import type {
  CapacidadesConector,
  ConectorCanal,
  ItemPrecio,
  ItemStock,
  PedidoNormalizado,
  ProductoNormalizado,
  ResultadoPush,
} from "./connector-contract.js";
import { mercadolibre_schema_bundle } from "./mercadolibre-schema.js";
import {
  API_ML,
  AUTH_ML,
  CandadoPorCuenta,
  ENV_ML,
  MARGEN_REFRESH_MS,
  MercadoLibreError,
  TTL_STATE_MS,
  config_ml_desde_entorno,
  crear_pkce,
  firmar_state,
  leer_state,
  url_autorizacion,
  type EnvMl,
} from "./mercadolibre-oauth.js";
import {
  PDF_FACTURA_MAX,
  RETENCION_DIRECCION_DIAS,
  aplicar_cantidad,
  cuerpo_desde_producto,
  direccion_de_envio,
  direccion_vencida,
  estado_por_reclamo,
  modo_etiqueta,
  multiorigen_por_tags,
  normalizar_orden,
  notificacion_ml,
  proponer_vinculos,
  topico_conocido,
  type ItemMl,
  type ProductoLocal,
  type VinculoMl,
} from "./mercadolibre-ml.js";
import {
  excel_de_envio,
  guardar_operaciones_full,
  guardar_snapshot_full,
  parsear_operacion,
  parsear_snapshot,
  recolectar_operaciones,
  ruta_operaciones_full,
  ruta_snapshot_full,
  ventana_operaciones,
  type OperacionFull,
  type SnapshotFull,
} from "./mercadolibre-full.js";

export type FetchMl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ConfigConectorMl = {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  application_id: string;
  state_key: string;
  keyring: TokenKeyring;
  fetch: FetchMl;
  now?: () => number;
  esperar?: (ms: number) => Promise<void>;
  api_base?: string;
  auth_url?: string;
  leer_archivo?: (ref: string) => Uint8Array;
  data?: KirletDataClient;
};

export type VistaCuentaMl = {
  cuenta_id: string;
  user_id: string;
  expira_en: string | null;
  estado: string;
  multiorigen: boolean;
  scopes: string;
};

export type PedidoParaHub = {
  pedido: PedidoNormalizado;
  direccion_enc: string;
};

type TokenRespuesta = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  user_id?: number | string;
  error?: string;
};

type RespuestaMl = {
  status: number;
  headers: Headers;
  json: unknown;
  bytes: Uint8Array;
  path: string;
};

const CAPACIDADES: CapacidadesConector = {
  multi_account: true,
  variants: true,
  multi_location: true,
  webhooks: true,
  fulfillment_types: ["me2", "flex", "full"],
  invoices: true,
  messages: true,
};

function texto(value: unknown): string {
  return value == null ? "" : String(value).trim();
}

export type AplicacionEventoMl =
  | { tipo: "pedido"; external_order_id: string }
  | {
      tipo: "publicacion";
      external_id: string;
      sku?: string;
      stock?: number;
      estado?: string;
      inventory_id?: string;
    }
  | { tipo: "listo" };

function id_de_recurso(resource: string): string {
  const partes = texto(resource).split("/").filter(Boolean);
  if (partes.at(-1) === "stock" && partes.length >= 2) return partes.at(-2) ?? "";
  return partes.at(-1) ?? "";
}

function path_de_recurso(resource: string): string {
  const path = texto(resource);
  if (!path.startsWith("/")) return `/${path}`;
  return path;
}

function publicacion_de_recurso(id: string, json: unknown): AplicacionEventoMl {
  const item = (json ?? {}) as {
    id?: string;
    available_quantity?: number;
    inventory_id?: string;
    status?: string;
    seller_custom_field?: string;
    locations?: Array<{ type?: string; quantity?: number }>;
  };
  const de_locations = (item.locations ?? [])
    .filter((loc) => texto(loc.type) !== "meli_facility")
    .reduce((sum, loc) => sum + Number(loc.quantity ?? 0), 0);
  const stock = item.locations ? de_locations : Number(item.available_quantity ?? 0);
  return {
    tipo: "publicacion",
    external_id: texto(item.id) || id,
    sku: texto(item.seller_custom_field) || undefined,
    stock: Number.isFinite(stock) ? stock : 0,
    estado: texto(item.status) || undefined,
    inventory_id: texto(item.inventory_id) || undefined,
  };
}

function fixture_archivo(ref: string): Uint8Array {
  const nombre = texto(ref);
  if (!nombre || nombre.length > 200) {
    throw new MercadoLibreError("archivo_invalido", "La referencia del archivo no es usable.");
  }
  const cuerpo = nombre.endsWith(".xml") || nombre.includes("xml") ? "<cfdi/>" : "%PDF-1.4\n";
  return new TextEncoder().encode(cuerpo);
}

export class ConectorMercadoLibre implements ConectorCanal {
  readonly config: ConfigConectorMl;
  private readonly data: KirletDataClient;
  private readonly candado = new CandadoPorCuenta();
  private readonly api_base: string;
  ultima_etiqueta: Uint8Array | null = null;

  constructor(config: ConfigConectorMl) {
    if (!config.client_id || !config.client_secret || !config.redirect_uri || !config.state_key) {
      throw new MercadoLibreError("config_incompleta", "El conector necesita la app del cliente y la llave del state.");
    }
    this.config = config;
    this.data = config.data ?? new MemoryKirletDataClient(mercadolibre_schema_bundle());
    this.api_base = (config.api_base ?? API_ML).replace(/\/$/, "");
  }

  static desde_entorno(env: EnvMl, extras: Omit<ConfigConectorMl, "client_id" | "client_secret" | "redirect_uri" | "application_id" | "state_key" | "keyring"> & { keyring?: TokenKeyring }): ConectorMercadoLibre {
    const leido = config_ml_desde_entorno(env);
    const keyring = extras.keyring ?? create_token_keyring({
      current_key_id: "v1",
      keys: { v1: leido.token_key },
    });
    return new ConectorMercadoLibre({
      ...extras,
      client_id: leido.client_id,
      client_secret: leido.client_secret,
      redirect_uri: leido.redirect_uri,
      application_id: leido.application_id,
      state_key: leido.state_key,
      keyring,
    });
  }

  capabilities(): CapacidadesConector {
    return { ...CAPACIDADES, fulfillment_types: [...CAPACIDADES.fulfillment_types] };
  }

  async start_oauth(cuenta_id: string): Promise<{ authorize_url: string }> {
    const pkce = crear_pkce();
    const ahora = this.ahora();
    const nonce = new_id("st");
    const exp = ahora + TTL_STATE_MS;
    const state = firmar_state(
      { cuenta_id, exp, nonce, code_challenge: pkce.challenge },
      this.config.state_key,
    );
    await this.data.insert("oauth_pendiente", {
      id: new_id("oa"),
      cuenta_id,
      nonce,
      verifier_enc: encrypt_token(pkce.verifier, this.config.keyring),
      code_challenge: pkce.challenge,
      expira_en: new Date(exp).toISOString(),
    });
    return {
      authorize_url: url_autorizacion({
        client_id: this.config.client_id,
        redirect_uri: this.config.redirect_uri,
        state,
        code_challenge: pkce.challenge,
        auth_url: this.config.auth_url ?? AUTH_ML,
      }),
    };
  }

  async completar_oauth(input: { code: string; state: string }): Promise<VistaCuentaMl> {
    const payload = leer_state(input.state, this.config.state_key, this.ahora());
    const pendiente = await this.data.findOne("oauth_pendiente", { nonce: payload.nonce });
    if (!pendiente || texto(pendiente.cuenta_id) !== payload.cuenta_id) {
      throw new MercadoLibreError("state_invalido", "El state no corresponde a una conexión pendiente.");
    }
    const verifier = decrypt_token(texto(pendiente.verifier_enc), this.config.keyring);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (challenge !== payload.code_challenge) {
      throw new MercadoLibreError("pkce_invalido", "El verificador PKCE no corresponde al state.");
    }
    const tokens = await this.pedir_token({
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: verifier,
      redirect_uri: this.config.redirect_uri,
    });
    if (tokens.error === "invalid_operator_user_id") {
      throw new MercadoLibreError(
        "administrador_requerido",
        "Quien autoriza tiene que ser el administrador de la cuenta, no un colaborador.",
      );
    }
    if (!tokens.access_token || !tokens.refresh_token) {
      throw new MercadoLibreError("oauth_rechazado", "Mercado Libre no entregó los tokens.");
    }
    const perfil = await this.api_con_token(tokens.access_token, "GET", "/users/me");
    const user = (perfil.json ?? {}) as { id?: number | string; tags?: unknown };
    const user_id = texto(user.id || tokens.user_id);
    if (!user_id) throw new MercadoLibreError("sin_usuario", "La cuenta autorizada no trajo user_id.");
    await this.guardar_tokens(payload.cuenta_id, user_id, tokens, multiorigen_por_tags(user.tags));
    await this.data.delete("oauth_pendiente", { nonce: payload.nonce });
    return this.vista_cuenta(payload.cuenta_id);
  }

  async renovar_token(cuenta_id: string): Promise<{ expira_en: string }> {
    await this.access_vigente(cuenta_id);
    const vista = await this.vista_cuenta(cuenta_id);
    if (!vista.expira_en) {
      throw new MercadoLibreError("token_vencido", "La cuenta no tiene vencimiento de token.");
    }
    return { expira_en: vista.expira_en };
  }

  async eventos_pendientes(): Promise<DomainRow[]> {
    const filas = await this.filas("evento_entrante");
    return filas.filter((fila) => texto(fila.estado) === "nuevo");
  }

  async marcar_evento(id: string, estado: string): Promise<void> {
    await this.data.update("evento_entrante", { id }, { estado });
  }

  async aplicar_evento(input: { cuenta: string; topic: string; resource: string }): Promise<AplicacionEventoMl> {
    const topic = texto(input.topic);
    const recurso = texto(input.resource);
    const id = id_de_recurso(recurso);
    if (topic === "orders" || topic === "orders_v2") {
      return { tipo: "pedido", external_order_id: id };
    }
    if (topic === "shipments") {
      const res = await this.exigir(
        await this.api(input.cuenta, "GET", `/shipments/${encodeURIComponent(id)}`),
        "leer el envío",
      );
      const order_id = texto((res.json as { order_id?: string | number } | null)?.order_id);
      return order_id ? { tipo: "pedido", external_order_id: order_id } : { tipo: "listo" };
    }
    if (topic === "post_purchase") {
      const res = await this.exigir(
        await this.api(input.cuenta, "GET", `/post-purchase/v1/claims/${encodeURIComponent(id)}`),
        "leer el reclamo",
      );
      const claim = (res.json ?? {}) as { resource?: string; order_id?: string | number };
      const order_id = texto(claim.order_id) || id_de_recurso(texto(claim.resource));
      return order_id ? { tipo: "pedido", external_order_id: order_id } : { tipo: "listo" };
    }
    if (topic === "items" || topic === "stock-locations") {
      const path = topic === "items" ? `/items/${encodeURIComponent(id)}` : path_de_recurso(recurso);
      const res = await this.exigir(await this.api(input.cuenta, "GET", path), "leer la publicación");
      return publicacion_de_recurso(id, res.json);
    }
    if (topic === "questions" || topic === "messages") {
      const path = topic === "questions" ? `/questions/${encodeURIComponent(id)}` : path_de_recurso(recurso);
      const res = await this.exigir(await this.api(input.cuenta, "GET", path), "leer la bandeja");
      const cuerpo = (res.json ?? {}) as { text?: string; id?: string | number };
      const external_id = texto(cuerpo.id) || id;
      const previa = await this.data.findOne("bandeja_ml", { cuenta_id: input.cuenta, external_id });
      const fila = {
        cuenta_id: input.cuenta,
        tipo: topic === "questions" ? "pregunta" : "mensaje",
        external_id,
        texto: texto(cuerpo.text),
        estado: "nuevo",
      };
      if (previa) await this.data.update("bandeja_ml", { id: texto(previa.id) }, fila);
      else await this.data.insert("bandeja_ml", { id: new_id("bq"), ...fila });
      return { tipo: "listo" };
    }
    if (topic === "fbm_stock_operations") {
      await this.exigir(await this.api(input.cuenta, "GET", path_de_recurso(recurso)), "leer la operación de Full");
      return { tipo: "listo" };
    }
    return { tipo: "listo" };
  }

  async health(cuenta_id: string): Promise<{
    token_ok: boolean;
    expira_en: string | null;
    webhooks_ok: boolean;
    rate: number | null;
  }> {
    const vista = await this.vista_o_vacia(cuenta_id);
    if (!vista) return { token_ok: false, expira_en: null, webhooks_ok: false, rate: null };
    try {
      const res = await this.api(cuenta_id, "GET", "/users/me");
      const restante = Number(res.headers.get("x-ratelimit-remaining"));
      return {
        token_ok: res.status >= 200 && res.status < 300,
        expira_en: vista.expira_en,
        webhooks_ok: vista.estado === "activa",
        rate: Number.isFinite(restante) ? restante : null,
      };
    } catch {
      return { token_ok: false, expira_en: vista.expira_en, webhooks_ok: false, rate: null };
    }
  }

  async import_listings(cuenta_id: string): Promise<{ job_id: string }> {
    const job_id = new_id("job");
    await this.data.insert("trabajo_ml", { id: job_id, cuenta_id, tipo: "importar", estado: "pendiente" });
    return { job_id };
  }

  async correr_importacion(job_id: string, productos: ProductoLocal[]): Promise<{
    vinculados: VinculoMl[];
    sin_vincular: VinculoMl[];
  }> {
    const job = await this.data.findOne("trabajo_ml", { id: job_id });
    if (!job) throw new MercadoLibreError("job_desconocido", "No existe el trabajo de importación.");
    const cuenta_id = texto(job.cuenta_id);
    const cred = await this.credencial(cuenta_id);
    const ids = await this.buscar_items(cuenta_id, cred.user_id);
    const items = await this.leer_items(cuenta_id, ids);
    const propuesta = proponer_vinculos(items, productos);
    for (const vinculo of [...propuesta.vinculados, ...propuesta.sin_vincular]) {
      await this.upsert_publicacion(cuenta_id, vinculo);
    }
    await this.data.update("trabajo_ml", { id: job_id }, { estado: "listo" });
    return propuesta;
  }

  async push_stock(input: { cuenta: string; items: ItemStock[]; idempotency_key?: string }): Promise<ResultadoPush> {
    return this.una_vez(input.idempotency_key, async () => {
      for (const item of input.items) await this.empujar_stock(input.cuenta, item);
    });
  }

  async push_price(input: { cuenta: string; items: ItemPrecio[]; idempotency_key?: string }): Promise<ResultadoPush> {
    return this.una_vez(input.idempotency_key, async () => {
      for (const item of input.items) {
        await this.exigir(
          await this.api(input.cuenta, "PUT", `/items/${encodeURIComponent(item.publicacion)}`, {
            body: { price: Math.max(0, Math.round(Number(item.precio) || 0)) },
          }),
          "actualizar el precio",
        );
      }
    });
  }

  async publish(input: { cuenta: string; producto: ProductoNormalizado }): Promise<{ ok: boolean; external_id: string }> {
    const categoria = await this.categoria_de(input.cuenta, input.producto);
    const creado = await this.api(input.cuenta, "POST", "/items", {
      body: cuerpo_desde_producto(input.producto, categoria),
    });
    const external_id = texto((creado.json as { id?: string } | null)?.id);
    if (!external_id) throw new MercadoLibreError("publicacion_sin_id", "Mercado Libre no devolvió el id de la publicación.");
    return { ok: true, external_id };
  }

  async publicar_familia(input: {
    cuenta: string;
    family_name: string;
    variantes: ProductoNormalizado[];
    category_id?: string;
  }): Promise<{ ok: boolean; external_ids: string[] }> {
    const ids: string[] = [];
    for (const variante of input.variantes) {
      const producto = { ...variante, familia: input.family_name };
      const categoria = input.category_id || (await this.categoria_de(input.cuenta, producto));
      const creado = await this.api(input.cuenta, "POST", "/items", {
        body: cuerpo_desde_producto(producto, categoria),
      });
      const external_id = texto((creado.json as { id?: string } | null)?.id);
      if (!external_id) throw new MercadoLibreError("publicacion_sin_id", "Mercado Libre no devolvió el id de la variante.");
      ids.push(external_id);
    }
    return { ok: true, external_ids: ids };
  }

  async fetch_order(input: { cuenta: string; external_order_id: string }): Promise<PedidoNormalizado> {
    const leido = await this.leer_pedido(input.cuenta, input.external_order_id);
    return leido.pedido;
  }

  async leer_pedido(cuenta: string, external_order_id: string): Promise<PedidoParaHub> {
    const orden = await this.api(cuenta, "GET", `/orders/${encodeURIComponent(external_order_id)}`);
    const cruda = (orden.json ?? {}) as { shipping?: { id?: string | number } };
    let envio: Record<string, unknown> | null = null;
    const shipment_id = texto(cruda.shipping?.id);
    if (shipment_id) {
      const res = await this.api(cuenta, "GET", `/shipments/${encodeURIComponent(shipment_id)}`);
      envio = (res.json ?? null) as Record<string, unknown> | null;
    }
    const pedido = normalizar_orden(orden.json as never, envio as never);
    const plana = direccion_de_envio(envio as never);
    const direccion_enc = plana.calle || plana.numero
      ? encrypt_token(JSON.stringify(plana), this.config.keyring)
      : "";
    if (direccion_enc) await this.guardar_direccion(cuenta, pedido.external_order_id, direccion_enc, pedido.estado);
    return { pedido, direccion_enc };
  }

  async ship(input: { cuenta: string; pedido: string; guia?: string; etiqueta?: string }): Promise<{ ok: boolean }> {
    const leido = await this.leer_pedido(input.cuenta, input.pedido);
    const orden = await this.api(input.cuenta, "GET", `/orders/${encodeURIComponent(input.pedido)}`);
    const shipment_id = texto((orden.json as { shipping?: { id?: string | number } } | null)?.shipping?.id);
    if (!shipment_id) return { ok: leido.pedido.estado !== "cancelado" };
    const envio = await this.api(input.cuenta, "GET", `/shipments/${encodeURIComponent(shipment_id)}`);
    const modo = modo_etiqueta((envio.json ?? {}) as never);
    if (modo.modo === "flex") return { ok: true };
    if (modo.modo === "full") return { ok: true };
    if (!modo.imprime) return { ok: true };
    const formato = input.etiqueta === "zpl" || input.etiqueta === "zpl2" ? "zpl2" : "pdf";
    const etiqueta = await this.api(
      input.cuenta,
      "GET",
      `/shipment_labels?shipment_ids=${encodeURIComponent(shipment_id)}&response_type=${formato}`,
    );
    this.ultima_etiqueta = etiqueta.bytes;
    return { ok: etiqueta.status >= 200 && etiqueta.status < 300 };
  }

  async invoice(input: { cuenta: string; pedido: string; pdf_ref: string; xml_ref: string }): Promise<{ ok: boolean }> {
    const pedido = await this.fetch_order({ cuenta: input.cuenta, external_order_id: input.pedido });
    const pack_id = pedido.pack_id || pedido.external_order_id;
    const leer = this.config.leer_archivo ?? fixture_archivo;
    const pdf = leer(input.pdf_ref);
    const xml = input.xml_ref ? leer(input.xml_ref) : new Uint8Array();
    if (pdf.byteLength > PDF_FACTURA_MAX) {
      throw new MercadoLibreError("pdf_demasiado_grande", "El PDF de la factura pasa de 1 MB.");
    }
    const form = new FormData();
    form.append("fiscal_document", new Blob([pdf]), "factura.pdf");
    if (xml.byteLength) form.append("fiscal_document", new Blob([xml]), "factura.xml");
    const res = await this.api(input.cuenta, "POST", `/packs/${encodeURIComponent(pack_id)}/fiscal_documents`, { form });
    return { ok: res.status >= 200 && res.status < 300 };
  }

  async responder_pregunta(input: { cuenta: string; question_id: string; texto: string }): Promise<{ ok: boolean }> {
    const texto_respuesta = texto(input.texto);
    if (!texto_respuesta) throw new MercadoLibreError("respuesta_vacia", "La respuesta va escrita a mano.");
    const res = await this.api(input.cuenta, "POST", "/answers", {
      body: { question_id: input.question_id, text: texto_respuesta },
    });
    await this.data.insert("bandeja_ml", {
      id: new_id("bq"),
      cuenta_id: input.cuenta,
      tipo: "pregunta",
      external_id: input.question_id,
      texto: texto_respuesta,
      estado: "respondida",
      respuesta: texto_respuesta,
    });
    return { ok: res.status >= 200 && res.status < 300 };
  }

  async responder_mensaje(input: {
    cuenta: string;
    pack_id: string;
    buyer_id: string;
    texto: string;
  }): Promise<{ ok: boolean }> {
    const texto_respuesta = texto(input.texto);
    if (!texto_respuesta) throw new MercadoLibreError("respuesta_vacia", "El mensaje va escrito a mano.");
    const cred = await this.credencial(input.cuenta);
    const res = await this.api(
      input.cuenta,
      "POST",
      `/messages/packs/${encodeURIComponent(input.pack_id)}/sellers/${encodeURIComponent(cred.user_id)}?tag=post_sale`,
      {
        body: {
          from: { user_id: cred.user_id },
          to: { user_id: input.buyer_id },
          text: texto_respuesta,
        },
      },
    );
    await this.data.insert("bandeja_ml", {
      id: new_id("ms"),
      cuenta_id: input.cuenta,
      tipo: "mensaje",
      external_id: input.pack_id,
      texto: texto_respuesta,
      estado: "respondida",
      respuesta: texto_respuesta,
    });
    return { ok: res.status >= 200 && res.status < 300 };
  }

  async leer_reclamo(cuenta: string, claim_id: string): Promise<{
    tipo: string;
    estado_hub: "cancelado" | "devuelto" | "en_reclamo";
    pedido: string;
  }> {
    const res = await this.api(cuenta, "GET", `/post-purchase/v1/claims/${encodeURIComponent(claim_id)}`);
    const claim = (res.json ?? {}) as { type?: string; status?: string; resource_id?: string | number };
    const tipo = texto(claim.type) || "mediations";
    const estado_hub = estado_por_reclamo(tipo, texto(claim.status));
    const pedido = texto(claim.resource_id);
    await this.data.insert("postventa_ml", {
      id: new_id("pv"),
      cuenta_id: cuenta,
      tipo: tipo === "return" ? "devolucion" : tipo === "cancel_purchase" ? "cancelacion" : "reclamo",
      external_id: claim_id,
      estado: estado_hub,
      pedido_externo: pedido,
    });
    if (tipo === "return") {
      await this.api(cuenta, "GET", `/post-purchase/v1/claims/${encodeURIComponent(claim_id)}/returns`);
    }
    return { tipo, estado_hub, pedido };
  }

  async permitir_devolucion(cuenta: string, claim_id: string): Promise<{ ok: boolean }> {
    const res = await this.api(
      cuenta,
      "POST",
      `/post-purchase/v1/claims/${encodeURIComponent(claim_id)}/expected-resolutions/allow-return`,
    );
    return { ok: res.status >= 200 && res.status < 300 };
  }

  async recibir_webhook(body_text: string): Promise<{ status: number; body: unknown }> {
    const handler = this.handler_webhook();
    const response = await handler(this.ctx_webhook(body_text));
    const body = await response.json();
    return { status: response.status, body };
  }

  handler_webhook(): (ctx: KirletCtx) => Promise<Response> {
    return async (ctx) => {
      const body_text = await ctx.req.text();
      let body_json: unknown = null;
      if (body_text.trim()) {
        try {
          body_json = JSON.parse(body_text) as unknown;
        } catch {
          body_json = null;
        }
      }
      const nota = notificacion_ml(body_json);
      if (!nota || nota.application_id !== this.config.application_id) {
        return json_response({ error: "webhook_rejected", message: "Webhook rechazado." }, 401);
      }
      const conectada = await this.data.findOne("credencial_cuenta", { user_id: nota.user_id });
      if (!conectada || texto(conectada.estado) !== "activa") {
        return json_response({ error: "webhook_rejected", message: "Webhook rechazado." }, 401);
      }
      if (!topico_conocido(nota.topic)) {
        return json_response({ ok: true, ignored: true }, 200);
      }
      const input: WebhookEventInput = {
        method: ctx.method,
        path: ctx.path,
        params: ctx.params,
        query: ctx.query,
        headers: ctx.req.headers,
        body_text,
        body_json,
        received_at: new Date(this.ahora()).toISOString(),
      };
      const stored = await store_webhook_event(ctx.data, {
        conector: "mercadolibre",
        table: "evento_entrante",
        dedupe_key: () =>
          nota._id
            ? `ml:${nota.application_id}:${nota._id}`
            : webhook_dedupe_key({
                conector: "mercadolibre",
                topic: nota.topic,
                resource: nota.resource,
                cuenta_ext: nota.user_id,
                body_text,
              }),
        topic: () => nota.topic,
        resource: () => nota.resource,
        cuenta_ext: () => nota.user_id,
      }, input);
      return json_response({ ok: true, duplicate: stored.duplicate }, 200);
    };
  }

  async recuperar_perdidos(): Promise<{ guardados: number; duplicados: number }> {
    const consultas = [
      `/missed_feeds?app_id=${encodeURIComponent(this.config.application_id)}`,
      `/missed_feeds?app_id=${encodeURIComponent(this.config.application_id)}&topic=items&site_id=MLM`,
    ];
    let guardados = 0;
    let duplicados = 0;
    for (const path of consultas) {
      const res = await this.api_app("GET", path);
      const mensajes = ((res.json ?? {}) as { messages?: unknown[] }).messages ?? [];
      for (const mensaje of mensajes) {
        const recibido = await this.recibir_webhook(JSON.stringify(mensaje));
        const body = recibido.body as { duplicate?: boolean; ignored?: boolean };
        if (body.duplicate) duplicados += 1;
        else if (recibido.status === 200 && !body.ignored) guardados += 1;
      }
    }
    return { guardados, duplicados };
  }

  async purgar_direcciones(ahora = this.ahora(), dias = RETENCION_DIRECCION_DIAS): Promise<number> {
    const filas = await this.data.findMany("pedido_direccion_ml");
    let n = 0;
    for (const fila of filas) {
      const cerrado = texto(fila.cerrado_en);
      if (!cerrado || !direccion_vencida(cerrado, ahora, dias)) continue;
      await this.data.update("pedido_direccion_ml", { id: texto(fila.id) }, { direccion_enc: null });
      n += 1;
    }
    return n;
  }

  async drenar_inbox_full(cuenta_id: string): Promise<OperacionFull[]> {
    const eventos = await this.data.findMany("evento_entrante", {
      where: { topic: "fbm_stock_operations", estado: "nuevo" },
    });
    const ops: OperacionFull[] = [];
    for (const evento of eventos) {
      const resource = texto(evento.resource);
      const res = resource
        ? await this.api(cuenta_id, "GET", resource.startsWith("/") ? resource : `/${resource}`)
        : null;
      const op = res ? parsear_operacion(res.json) : null;
      if (!op || res!.status < 200 || res!.status >= 300) {
        await this.data.update("evento_entrante", { id: texto(evento.id) }, {
          estado: "error",
          intentos: Number(evento.intentos ?? 0) + 1,
        });
        continue;
      }
      ops.push(op);
      await this.data.update("evento_entrante", { id: texto(evento.id) }, { estado: "procesado" });
    }
    return ops;
  }

  async barrer_operaciones_full(
    cuenta_id: string,
    filtro: { inventory_id?: string; date_from?: string; date_to?: string; type?: string } = {},
  ): Promise<OperacionFull[]> {
    const cred = await this.credencial(cuenta_id);
    const ventana = ventana_operaciones(this.ahora(), filtro.date_from, filtro.date_to);
    return recolectar_operaciones(async (scroll_id) => {
      const path = ruta_operaciones_full({
        seller_id: texto(cred.user_id),
        inventory_id: filtro.inventory_id,
        date_from: ventana.date_from,
        date_to: ventana.date_to,
        type: filtro.type,
        scroll_id: scroll_id || undefined,
      });
      const res = await this.exigir(await this.api(cuenta_id, "GET", path), "buscar operaciones de Full");
      return res.json;
    });
  }

  async sincronizar_stock_full(
    cuenta_id: string,
    filtro: { inventory_id?: string; date_from?: string; date_to?: string; type?: string } = {},
  ): Promise<{ operaciones: OperacionFull[]; nuevas: number; repetidas: number }> {
    const de_inbox = await this.drenar_inbox_full(cuenta_id);
    const de_barrido = await this.barrer_operaciones_full(cuenta_id, filtro);
    return guardar_operaciones_full(this.data, cuenta_id, [...de_inbox, ...de_barrido]);
  }

  async leer_snapshot_full(cuenta_id: string, inventory_id: string): Promise<SnapshotFull> {
    const path = ruta_snapshot_full(inventory_id);
    const res = await this.exigir(
      await this.api(cuenta_id, "GET", path),
      "leer el stock de Full",
    );
    const snapshot = parsear_snapshot(inventory_id, res.json);
    await guardar_snapshot_full(this.data, cuenta_id, snapshot, new Date(this.ahora()).toISOString());
    return snapshot;
  }

  async excel_envio_full(envio_id: string): Promise<Uint8Array> {
    return excel_de_envio(this.data, envio_id);
  }

  async vista_cuenta(cuenta_id: string): Promise<VistaCuentaMl> {
    const vista = await this.vista_o_vacia(cuenta_id);
    if (!vista) throw new MercadoLibreError("cuenta_desconectada", "La cuenta no está conectada.");
    return vista;
  }

  async filas(tabla: string): Promise<DomainRow[]> {
    return this.data.findMany(tabla);
  }

  private async vista_o_vacia(cuenta_id: string): Promise<VistaCuentaMl | null> {
    const row = await this.data.findOne("credencial_cuenta", { cuenta_id });
    if (!row) return null;
    return {
      cuenta_id: texto(row.cuenta_id),
      user_id: texto(row.user_id),
      expira_en: texto(row.expira_en) || null,
      estado: texto(row.estado),
      multiorigen: row.multiorigen === true,
      scopes: texto(row.scopes),
    };
  }

  private async empujar_stock(cuenta: string, item: ItemStock): Promise<void> {
    const cred = await this.credencial(cuenta);
    const pub = await this.data.findOne("publicacion_ml", { cuenta_id: cuenta, external_id: item.publicacion });
    const user_product = texto(pub?.user_product_id);
    if (cred.multiorigen && user_product) {
      await this.empujar_multiorigen(cuenta, user_product, item.cantidad, texto(item.version));
      return;
    }
    await this.exigir(
      await this.api(cuenta, "PUT", `/items/${encodeURIComponent(item.publicacion)}`, {
        body: { available_quantity: Math.max(0, Math.floor(Number(item.cantidad) || 0)) },
      }),
      "actualizar el stock",
    );
  }

  private async empujar_multiorigen(cuenta: string, user_product_id: string, cantidad: number, version_inicial: string): Promise<void> {
    let version = version_inicial;
    let locations: Array<{ store_id?: string; network_node_id?: string; type?: string; quantity?: number }> = [];
    for (let intento = 0; intento < 3; intento += 1) {
      if (!version || !locations.length) {
        const leido = await this.api(cuenta, "GET", `/user-products/${encodeURIComponent(user_product_id)}/stock/type/seller_warehouse`);
        version = texto(leido.headers.get("x-version")) || version;
        locations = ((leido.json ?? {}) as { locations?: typeof locations }).locations ?? [];
      }
      const cuerpo = { locations: aplicar_cantidad(locations, cantidad) };
      const res = await this.api(
        cuenta,
        "PUT",
        `/user-products/${encodeURIComponent(user_product_id)}/stock/type/seller_warehouse`,
        { body: cuerpo, headers: { "x-version": version } },
      );
      if (res.status === 409) {
        version = "";
        locations = [];
        continue;
      }
      await this.exigir(res, "actualizar el stock");
      return;
    }
    throw new MercadoLibreError("stock_conflicto", "No se pudo actualizar el stock tras reintentar el conflicto de versión.");
  }

  private async categoria_de(cuenta: string, producto: ProductoNormalizado): Promise<string> {
    const q = encodeURIComponent(producto.titulo || producto.familia || producto.sku);
    const res = await this.api(cuenta, "GET", `/sites/MLM/domain_discovery/search?q=${q}`);
    const primera = (Array.isArray(res.json) ? res.json[0] : null) as { category_id?: string } | null;
    const category_id = texto(primera?.category_id);
    if (!category_id) throw new MercadoLibreError("sin_categoria", "No hubo categoría para la publicación.");
    return category_id;
  }

  private async buscar_items(cuenta: string, user_id: string): Promise<string[]> {
    const ids: string[] = [];
    let scroll = "";
    for (let pagina = 0; pagina < 20; pagina += 1) {
      const path = scroll
        ? `/users/${encodeURIComponent(user_id)}/items/search?search_type=scan&scroll_id=${encodeURIComponent(scroll)}`
        : `/users/${encodeURIComponent(user_id)}/items/search?search_type=scan`;
      const res = await this.api(cuenta, "GET", path);
      const body = (res.json ?? {}) as { results?: string[]; scroll_id?: string };
      const lote = body.results ?? [];
      ids.push(...lote.map((id) => texto(id)).filter(Boolean));
      if (!body.scroll_id || !lote.length) break;
      scroll = body.scroll_id;
    }
    return ids;
  }

  private async leer_items(cuenta: string, ids: string[]): Promise<ItemMl[]> {
    const items: ItemMl[] = [];
    for (let i = 0; i < ids.length; i += 20) {
      const lote = ids.slice(i, i + 20);
      const res = await this.api(cuenta, "GET", `/items?ids=${lote.map(encodeURIComponent).join(",")}`);
      const filas = Array.isArray(res.json) ? res.json : [];
      for (const fila of filas) {
        const body = (fila && typeof fila === "object" && "body" in (fila as object)
          ? (fila as { body?: ItemMl }).body
          : fila) as ItemMl | undefined;
        if (body?.id) items.push(body);
      }
    }
    return items;
  }

  private async upsert_publicacion(cuenta_id: string, vinculo: VinculoMl): Promise<void> {
    const previa = await this.data.findOne("publicacion_ml", { cuenta_id, external_id: vinculo.external_id });
    const fila = {
      cuenta_id,
      external_id: vinculo.external_id,
      producto_id: vinculo.producto_id,
      sku: vinculo.sku,
      gtin: vinculo.gtin,
      inventory_id: vinculo.inventory_id,
      user_product_id: vinculo.user_product_id,
      family_name: vinculo.family_name,
      logistica: vinculo.logistica,
      origen: vinculo.origen,
    };
    if (previa) await this.data.update("publicacion_ml", { id: texto(previa.id) }, fila);
    else await this.data.insert("publicacion_ml", { id: new_id("pub"), ...fila });
  }

  private async guardar_direccion(cuenta_id: string, external_order_id: string, direccion_enc: string, estado: string): Promise<void> {
    const cerrar = estado === "cancelado" || estado === "entregado" || estado === "devuelto";
    const previa = await this.data.findOne("pedido_direccion_ml", { cuenta_id, external_order_id });
    const cerrado_en = cerrar ? (texto(previa?.cerrado_en) || new Date(this.ahora()).toISOString()) : texto(previa?.cerrado_en) || null;
    if (previa) {
      await this.data.update("pedido_direccion_ml", { id: texto(previa.id) }, { direccion_enc, cerrado_en });
      return;
    }
    await this.data.insert("pedido_direccion_ml", {
      id: new_id("dir"),
      cuenta_id,
      external_order_id,
      direccion_enc,
      cerrado_en,
    });
  }

  private async una_vez(clave: string | undefined, fn: () => Promise<void>): Promise<ResultadoPush> {
    if (!clave) {
      await fn();
      return { ok: true };
    }
    return this.candado.correr(`idem:${clave}`, async () => {
      const previa = await this.data.findOne("idempotencia_ml", { clave });
      if (previa) return { ok: true, repetido: true };
      await fn();
      await this.data.insert("idempotencia_ml", {
        id: new_id("idem"),
        clave,
        aplicado_en: new Date(this.ahora()).toISOString(),
      });
      return { ok: true };
    });
  }

  private async api(
    cuenta_id: string,
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string>; form?: FormData } = {},
  ): Promise<RespuestaMl> {
    const token = await this.access_vigente(cuenta_id);
    return this.api_con_token(token, method, path, opts, cuenta_id);
  }

  private async api_app(method: string, path: string): Promise<RespuestaMl> {
    const cuentas = await this.data.findMany("credencial_cuenta");
    const activa = cuentas.find((row) => texto(row.estado) === "activa");
    if (!activa) throw new MercadoLibreError("cuenta_desconectada", "No hay una cuenta activa para consultar la API.");
    return this.api(texto(activa.cuenta_id), method, path);
  }

  private async api_con_token(
    token: string,
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string>; form?: FormData } = {},
    cuenta_id = "",
  ): Promise<RespuestaMl> {
    const headers = new Headers(opts.headers);
    headers.set("Authorization", `Bearer ${token}`);
    let body: BodyInit | undefined;
    if (opts.form) body = opts.form;
    else if (opts.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(opts.body);
    }
    return this.enviar(method, path, headers, body, cuenta_id);
  }

  private async enviar(
    method: string,
    path: string,
    headers: Headers,
    body: BodyInit | undefined,
    cuenta_id: string,
    intento = 0,
  ): Promise<RespuestaMl> {
    const inicio = this.ahora();
    const url = path.startsWith("http") ? path : `${this.api_base}${path.startsWith("/") ? path : `/${path}`}`;
    const response = await this.config.fetch(url, { method, headers, body });
    const bytes = new Uint8Array(await response.arrayBuffer());
    let json: unknown = null;
    const tipo = response.headers.get("content-type") ?? "";
    if (tipo.includes("json") || (bytes[0] === 0x7b || bytes[0] === 0x5b)) {
      try {
        json = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      } catch {
        json = null;
      }
    }
    const ruta = new URL(url).pathname;
    await this.data.insert("bitacora_ml", {
      id: new_id("bit"),
      cuenta_id,
      endpoint: `${method} ${ruta}`,
      status: String(response.status),
      ms: this.ahora() - inicio,
      rate_remaining: Number(response.headers.get("x-ratelimit-remaining")) || null,
      ts: new Date(this.ahora()).toISOString(),
    });
    if (response.status === 429 && intento < 2) {
      await (this.config.esperar ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(200 * 2 ** intento);
      return this.enviar(method, path, headers, body, cuenta_id, intento + 1);
    }
    return { status: response.status, headers: response.headers, json, bytes, path: ruta };
  }

  private async access_vigente(cuenta_id: string): Promise<string> {
    return this.candado.correr(cuenta_id, async () => {
      const row = await this.credencial(cuenta_id);
      const expira = Date.parse(texto(row.expira_en));
      if (Number.isFinite(expira) && expira - this.ahora() > MARGEN_REFRESH_MS) {
        return decrypt_token(texto(row.access_token_enc), this.config.keyring);
      }
      const refresh = decrypt_token(texto(row.refresh_token_enc), this.config.keyring);
      const tokens = await this.pedir_token({ grant_type: "refresh_token", refresh_token: refresh });
      if (!tokens.access_token || !tokens.refresh_token) {
        await this.data.update("credencial_cuenta", { id: texto(row.id) }, { estado: "token_vencido" });
        throw new MercadoLibreError("token_vencido", "No se pudo renovar el token. Hay que volver a autorizar la cuenta.");
      }
      await this.guardar_tokens(cuenta_id, texto(row.user_id), tokens, row.multiorigen === true);
      return tokens.access_token;
    });
  }

  private async pedir_token(campos: Record<string, string>): Promise<TokenRespuesta> {
    const body = new URLSearchParams({
      client_id: this.config.client_id,
      client_secret: this.config.client_secret,
      ...campos,
    });
    const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
    const res = await this.enviar("POST", "/oauth/token", headers, body, "");
    const tokens = (res.json ?? {}) as TokenRespuesta;
    if (res.status >= 500) {
      throw new MercadoLibreError("ml_no_disponible", "Mercado Libre no pudo renovar el token. Se reintenta con el mismo candado.");
    }
    return tokens;
  }

  private async exigir(res: RespuestaMl, accion: string): Promise<RespuestaMl> {
    if (res.status >= 200 && res.status < 300) return res;
    throw new MercadoLibreError("ml_rechazo", `Mercado Libre respondió ${res.status} al ${accion}.`);
  }

  private async guardar_tokens(
    cuenta_id: string,
    user_id: string,
    tokens: TokenRespuesta,
    multiorigen: boolean,
  ): Promise<void> {
    const previa = await this.data.findOne("credencial_cuenta", { cuenta_id });
    const expira_en = new Date(this.ahora() + Number(tokens.expires_in ?? 21600) * 1000).toISOString();
    const fila = {
      cuenta_id,
      user_id,
      access_token_enc: encrypt_token(texto(tokens.access_token), this.config.keyring),
      refresh_token_enc: encrypt_token(texto(tokens.refresh_token), this.config.keyring),
      expira_en,
      scopes: texto(tokens.scope) || "offline_access read write",
      version: Number(previa?.version ?? 0) + 1,
      rotada_en: new Date(this.ahora()).toISOString(),
      multiorigen,
      estado: "activa",
    };
    if (previa) await this.data.update("credencial_cuenta", { id: texto(previa.id) }, fila);
    else await this.data.insert("credencial_cuenta", { id: new_id("cr"), ...fila });
  }

  private async credencial(cuenta_id: string): Promise<DomainRow> {
    const row = await this.data.findOne("credencial_cuenta", { cuenta_id });
    if (!row || texto(row.estado) === "token_vencido") {
      throw new MercadoLibreError("cuenta_desconectada", "La cuenta no está conectada.");
    }
    return row;
  }

  private ctx_webhook(body_text: string): KirletCtx {
    const req = new Request("https://tenant.example/api/p/m/subject-canal-mercadolibre/webhooks/mercadolibre", {
      method: "POST",
      body: body_text,
      headers: { "content-type": "application/json" },
    });
    return {
      req,
      url: new URL(req.url),
      path: "/webhooks/mercadolibre",
      method: "POST",
      params: {},
      query: new URLSearchParams(),
      list_query: () => {
        throw new MercadoLibreError("no_aplica", "El webhook no lista.");
      },
      body: async () => JSON.parse(body_text) as unknown,
      multipart: async () => {
        throw new MercadoLibreError("no_aplica", "El webhook no es multipart.");
      },
      identity: null,
      actor: null,
      data: this.data,
      repo: () => {
        throw new MercadoLibreError("no_aplica", "El webhook no abre un repositorio.");
      },
      nox: { logs: { record() {} } } as KirletCtx["nox"],
      files: {} as KirletCtx["files"],
      json: (data, status) => json_response(data, status),
      created: (data) => json_response(data, 201),
      fail: (code, message, status) => json_response({ error: code, message }, status ?? 400),
      not_found: (path) => json_response({ error: "not_found", path }, 404),
    };
  }

  private ahora(): number {
    return (this.config.now ?? Date.now)();
  }
}
