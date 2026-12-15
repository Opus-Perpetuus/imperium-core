/**
 * Conector Amazon MX (marketplace A1AM78C64UM0Y8, región NA).
 * Una app por cliente: client_id y client_secret solo entran por config,
 * que en producción sale del entorno del contenedor.
 */
import type { KirletDataClient, DomainRow } from "./data-client.js";
import { new_id } from "./http.js";
import { encrypt_token, decrypt_token, mask_secret_row, type TokenKeyring } from "./secret-field.js";
import { pending_webhook_events, store_webhook_event } from "./webhook-inbox.js";
import type {
  CapacidadesConector,
  ConectorCanal,
  ItemPrecio,
  ItemStock,
  ProductoNormalizado,
  ResultadoPush,
} from "./connector-contract.js";
import {
  AmazonCanalError,
  abrir_state,
  cuerpo_grantless,
  cuerpo_refresh,
  cuerpo_token_codigo,
  firmar_state,
  LWA_TOKEN_URL,
  pkce_par,
  SPAPI_HOST_NA,
  STATE_TTL_MS,
  url_autorizacion,
  type ConfigAmazon,
} from "./amazon-lwa.js";
import { MAX_CUENTAS_AMAZON, MARKETPLACE_AMAZON_MX, RETENCION_DIRECCION_AMAZON_DIAS } from "./amazon-schema.js";
import {
  AVISOS_SQS,
  ORDERS_INCLUDED,
  ORDERS_INCLUDED_SIN_TAX,
  cuerpo_confirmacion_envio,
  cuerpo_listing,
  firmar_sigv4,
  mapear_pedido,
  parche_precio,
  parche_stock,
  parsear_inventario_fba,
  parsear_transacciones,
  sku_padre,
  tema_variacion,
  url_busqueda_pedidos,
  url_confirmacion_envio,
  url_finanzas,
  url_inventario_fba,
  url_listings,
  url_pedido,
  type PedidoAmazon,
  type ResumenFba,
  type TransaccionFinanzas,
} from "./amazon-spapi.js";

export type AmazonFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type CuentaInicial = {
  id: string;
  selling_partner_id: string;
  refresh_token: string;
  access_token?: string;
  expira_en?: string;
  alias?: string;
};

export type LlamadaHttp = { method: string; url: string; body: string };

export type MensajeSqs = { message_id: string; body: string; receipt_handle: string };

export type LectorSqs = {
  recibir(): Promise<MensajeSqs[]>;
  borrar(receipt_handle: string): Promise<void>;
};

export type AvisoAmazon = {
  dedupe_key: string;
  cuenta_ext: string;
  topic: string;
  resource: string;
};

const CAPACIDADES: CapacidadesConector = {
  multi_account: true,
  variants: true,
  multi_location: false,
  webhooks: true,
  fulfillment_types: ["mfn", "fba"],
  invoices: true,
  messages: false,
};

type TokenLwa = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
};

function texto(value: unknown): string {
  return value == null ? "" : String(value).trim();
}

export class ConectorAmazon implements ConectorCanal {
  readonly llamadas: LlamadaHttp[] = [];
  private readonly config: ConfigAmazon;
  private readonly data: KirletDataClient;
  private readonly keyring: TokenKeyring;
  private readonly fetch_http: AmazonFetch;
  private readonly ahora: () => Date;
  private readonly refrescos = new Map<string, Promise<string>>();
  private readonly items_pedido = new Map<string, Array<{ orderItemId: string; quantity: number }>>();
  private readonly logistica_pedido = new Map<string, string>();
  private readonly lector: LectorSqs | null;

  constructor(opts: {
    config: ConfigAmazon;
    data: KirletDataClient;
    keyring: TokenKeyring;
    fetch?: AmazonFetch;
    ahora?: () => Date;
    cuentas?: CuentaInicial[];
    lector?: LectorSqs;
  }) {
    this.config = opts.config;
    this.data = opts.data;
    this.keyring = opts.keyring;
    this.fetch_http = opts.fetch ?? fetch;
    this.ahora = opts.ahora ?? (() => new Date());
    this.lector = opts.lector ?? null;
    for (const cuenta of opts.cuentas ?? []) this.sembrar(cuenta);
  }

  capabilities(): CapacidadesConector {
    return { ...CAPACIDADES, fulfillment_types: [...CAPACIDADES.fulfillment_types] };
  }

  async start_oauth(cuenta_id: string): Promise<{ authorize_url: string }> {
    await this.exigir_cupo(cuenta_id);
    const { verifier, challenge } = pkce_par();
    const nonce = new_id("nonce");
    const exp = this.ahora().getTime() + STATE_TTL_MS;
    const material = this.keyring.keys[this.keyring.current_key_id] ?? "";
    const state = firmar_state({ cuenta_id, nonce, exp }, material);
    await this.data.insert("oauth_pendiente", {
      id: new_id("oauth"),
      cuenta_id,
      nonce,
      code_verifier_enc: encrypt_token(verifier, this.keyring),
      expira_en: new Date(exp).toISOString(),
    });
    return { authorize_url: url_autorizacion({ config: this.config, state, code_challenge: challenge }) };
  }

  async completar_oauth(input: { state: string; code: string; selling_partner_id: string }): Promise<{ cuenta_id: string }> {
    const material = this.keyring.keys[this.keyring.current_key_id] ?? "";
    const payload = abrir_state(input.state, material, this.ahora().getTime());
    const pendiente = await this.data.findOne("oauth_pendiente", { nonce: payload.nonce });
    if (!pendiente) throw new AmazonCanalError("state", "El state de OAuth no es válido o ya venció.");
    const token = await this.pedir_token(cuerpo_token_codigo(this.config, input.code));
    if (!token.refresh_token || !token.access_token) {
      throw new AmazonCanalError("lwa", "LWA no devolvió access_token y refresh_token.");
    }
    const selling = texto(input.selling_partner_id);
    const previa = await this.data.findOne("credencial_cuenta", { selling_partner_id: selling });
    if (!previa) await this.exigir_cupo(payload.cuenta_id, true);
    const expira = new Date(this.ahora().getTime() + Number(token.expires_in ?? 3600) * 1000).toISOString();
    const patch = {
      selling_partner_id: selling,
      estado: "activa",
      marketplace_id: this.marketplace(),
      sitio: "MX",
      access_token_enc: encrypt_token(token.access_token, this.keyring),
      refresh_token_enc: encrypt_token(token.refresh_token, this.keyring),
      expira_en: expira,
      version: Number(previa?.version ?? 0) + 1,
      rotada_en: this.ahora().toISOString(),
    };
    if (previa) await this.data.update("credencial_cuenta", { id: previa.id }, patch);
    else {
      await this.data.insert("credencial_cuenta", {
        id: payload.cuenta_id,
        alias: "",
        scopes: "",
        ultimo_rate: null,
        ...patch,
      });
    }
    await this.proyectar_cuenta(String(previa?.id ?? payload.cuenta_id));
    await this.data.delete("oauth_pendiente", { id: pendiente.id as string });
    return { cuenta_id: payload.cuenta_id };
  }

  async health(cuenta_id: string): Promise<{
    token_ok: boolean;
    expira_en: string | null;
    webhooks_ok: boolean;
    rate: number | null;
  }> {
    const cred = await this.data.findOne("credencial_cuenta", { id: cuenta_id });
    if (!cred) return { token_ok: false, expira_en: null, webhooks_ok: false, rate: null };
    const suscripciones = await this.data.findMany("suscripcion_sqs", { where: { cuenta_id } });
    const rate = cred.ultimo_rate;
    return {
      token_ok: Boolean(texto(cred.refresh_token_enc)),
      expira_en: texto(cred.expira_en) || null,
      webhooks_ok: suscripciones.length > 0,
      rate: typeof rate === "number" ? rate : null,
    };
  }

  async import_listings(cuenta_id: string): Promise<{ job_id: string }> {
    return { job_id: `job-${cuenta_id}-${new_id("imp")}` };
  }

  async push_stock(input: { cuenta: string; items: ItemStock[]; idempotency_key?: string }): Promise<ResultadoPush> {
    return this.empujar(input.cuenta, "stock", input.idempotency_key, input.items, async (item) => {
      const sku = item.publicacion;
      const cache = await this.cache_de(input.cuenta, sku);
      if (cache && Number(cache.cantidad) === item.cantidad) return false;
      await this.patch_listing(input.cuenta, sku, parche_stock(item.cantidad));
      await this.guardar_cache(input.cuenta, sku, { cantidad: item.cantidad, precio: cache?.precio ?? null });
      return true;
    });
  }

  async push_price(input: { cuenta: string; items: ItemPrecio[]; idempotency_key?: string }): Promise<ResultadoPush> {
    return this.empujar(input.cuenta, "precio", input.idempotency_key, input.items, async (item) => {
      const sku = item.publicacion;
      const cache = await this.cache_de(input.cuenta, sku);
      if (cache && Number(cache.precio) === item.precio) return false;
      await this.patch_listing(input.cuenta, sku, parche_precio(item.precio, this.marketplace()));
      await this.guardar_cache(input.cuenta, sku, { cantidad: cache?.cantidad ?? null, precio: item.precio });
      return true;
    });
  }

  async publish(input: { cuenta: string; producto: ProductoNormalizado }): Promise<{ ok: boolean; external_id: string }> {
    const seller = await this.seller_de(input.cuenta);
    const token = await this.access_token(input.cuenta);
    const tema = tema_variacion(input.producto.atributos);
    if (tema) {
      await this.listings(seller, sku_padre(input.producto), "PUT", cuerpo_listing(input.producto, true, this.marketplace()), token);
    }
    await this.listings(seller, input.producto.sku, "PUT", cuerpo_listing(input.producto, false, this.marketplace()), token);
    return { ok: true, external_id: input.producto.sku };
  }

  async fetch_order(input: { cuenta: string; external_order_id: string }): Promise<PedidoAmazon> {
    const token = await this.access_token(input.cuenta);
    const host = this.host();
    let respuesta = await this.http("GET", url_pedido(host, input.external_order_id, ORDERS_INCLUDED), token);
    if (respuesta.status === 403) {
      respuesta = await this.http("GET", url_pedido(host, input.external_order_id, ORDERS_INCLUDED_SIN_TAX), token);
    }
    if (respuesta.status >= 400) {
      throw new AmazonCanalError("orders", `SP-API respondió ${respuesta.status} en /orders/2026-01-01/orders`);
    }
    const pedido = mapear_pedido(respuesta.json, input.external_order_id);
    this.items_pedido.set(`${input.cuenta}:${pedido.external_order_id}`, pedido.lineas.map((linea) => ({
      orderItemId: linea.external_line_id,
      quantity: linea.cantidad,
    })));
    this.logistica_pedido.set(`${input.cuenta}:${pedido.external_order_id}`, pedido.logistica ?? "mfn");
    return pedido;
  }

  async ship(input: { cuenta: string; pedido: string; guia?: string }): Promise<{ ok: boolean }> {
    const llave = `${input.cuenta}:${input.pedido}`;
    if (this.logistica_pedido.get(llave) === "fba") return { ok: true };
    let items = this.items_pedido.get(llave);
    if (!items) {
      const pedido = await this.fetch_order({ cuenta: input.cuenta, external_order_id: input.pedido });
      items = pedido.lineas.map((linea) => ({ orderItemId: linea.external_line_id, quantity: linea.cantidad }));
    }
    if (this.logistica_pedido.get(llave) === "fba") return { ok: true };
    const token = await this.access_token(input.cuenta);
    const body = cuerpo_confirmacion_envio({
      marketplace_id: this.marketplace(),
      guia: texto(input.guia) || "SIN-GUIA",
      ship_date: this.ahora().toISOString(),
      items: items.length ? items : [{ orderItemId: "1", quantity: 1 }],
    });
    const respuesta = await this.http("POST", url_confirmacion_envio(this.host(), input.pedido), token, JSON.stringify(body));
    if (respuesta.status >= 400) {
      throw new AmazonCanalError("ship", `SP-API respondió ${respuesta.status} en shipmentConfirmation`);
    }
    return { ok: true };
  }

  async invoice(input: { cuenta: string; pedido: string; pdf_ref: string; xml_ref: string }): Promise<{ ok: boolean }> {
    await this.data.insert("factura_canal", {
      id: new_id("fac"),
      cuenta_id: input.cuenta,
      external_order_id: input.pedido,
      pdf_ref: input.pdf_ref,
      xml_ref: input.xml_ref,
      registrada_en: this.ahora().toISOString(),
    });
    return { ok: true };
  }

  async inventario_fba(cuenta_id: string): Promise<ResumenFba[]> {
    const token = await this.access_token(cuenta_id);
    const respuesta = await this.http("GET", url_inventario_fba(this.host(), this.marketplace()), token);
    if (respuesta.status >= 400) {
      throw new AmazonCanalError("fba", `SP-API respondió ${respuesta.status} en /fba/inventory/v1/summaries`);
    }
    return parsear_inventario_fba(respuesta.json);
  }

  async liquidaciones(cuenta_id: string, posted_after: string): Promise<TransaccionFinanzas[]> {
    const token = await this.access_token(cuenta_id);
    const respuesta = await this.http("GET", url_finanzas(this.host(), posted_after, this.marketplace()), token);
    if (respuesta.status >= 400) {
      throw new AmazonCanalError("finances", `SP-API respondió ${respuesta.status} en /finances/2024-06-19/transactions`);
    }
    const filas = parsear_transacciones(respuesta.json);
    for (const fila of filas) {
      const previa = await this.data.findOne("liquidacion", {
        cuenta_id,
        transaction_id: fila.transaction_id,
      });
      const doc = { cuenta_id, ...fila };
      if (previa) await this.data.update("liquidacion", { id: previa.id }, doc);
      else await this.data.insert("liquidacion", { id: new_id("liq"), ...doc });
    }
    return filas;
  }

  async sondear_pedidos(cuenta_id: string, last_updated_after: string): Promise<unknown> {
    const token = await this.access_token(cuenta_id);
    const respuesta = await this.http(
      "GET",
      url_busqueda_pedidos(this.host(), { lastUpdatedAfter: last_updated_after }, this.marketplace()),
      token,
    );
    if (respuesta.status >= 400) {
      throw new AmazonCanalError("orders", `SP-API respondió ${respuesta.status} en searchOrders`);
    }
    return respuesta.json;
  }

  async asegurar_suscripciones(cuenta_id: string): Promise<{ destination_id: string }> {
    const arn = texto(this.config.sqs_arn);
    if (!arn) throw new AmazonCanalError("env", "Falta la variable de entorno AMAZON_SQS_QUEUE_ARN");
    const grantless = await this.pedir_token(cuerpo_grantless(this.config));
    if (!grantless.access_token) throw new AmazonCanalError("lwa", "LWA no devolvió el token de notificaciones.");
    const destino = await this.http(
      "POST",
      `${this.host()}/notifications/v1/destinations`,
      grantless.access_token,
      JSON.stringify({ name: `imperium-${cuenta_id}`, resourceSpecification: { sqs: { arn } } }),
    );
    if (destino.status >= 400) {
      throw new AmazonCanalError("sqs", `SP-API respondió ${destino.status} en /notifications/v1/destinations`);
    }
    const destination_id = texto((destino.json as { payload?: { destinationId?: string } }).payload?.destinationId);
    const seller = await this.access_token(cuenta_id);
    for (const tipo of AVISOS_SQS) {
      const alta = await this.http(
        "POST",
        `${this.host()}/notifications/v1/subscriptions/${tipo}`,
        seller,
        JSON.stringify({ payloadVersion: "1.0", destinationId: destination_id }),
      );
      if (alta.status >= 400) {
        throw new AmazonCanalError("sqs", `SP-API respondió ${alta.status} en /notifications/v1/subscriptions/${tipo}`);
      }
      const subscription_id = texto((alta.json as { payload?: { subscriptionId?: string } }).payload?.subscriptionId);
      const previa = await this.data.findOne("suscripcion_sqs", { cuenta_id, tipo });
      const doc = { cuenta_id, tipo, destination_id, subscription_id };
      if (previa) await this.data.update("suscripcion_sqs", { id: previa.id }, doc);
      else await this.data.insert("suscripcion_sqs", { id: new_id("sub"), ...doc });
    }
    return { destination_id };
  }

  /** Días que la cuenta conserva la dirección. Vacío vale 30, desde la entrega. */
  async retencion_direccion_dias(cuenta_id: string): Promise<number> {
    const row = await this.data.findOne("cuenta_amazon", { id: cuenta_id });
    const n = Number(row?.retencion_direccion_dias);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    return RETENCION_DIRECCION_AMAZON_DIAS;
  }

  /**
   * El job de inbox llama aquí. Lee la cola, guarda y devuelve lo nuevo.
   * No consulta Orders: eso lo hace el mismo job después, con fetch_order.
   */
  async tomar_avisos(): Promise<AvisoAmazon[]> {
    if (this.lector) await this.ingerir_avisos(this.lector);
    const rows = await pending_webhook_events(this.data);
    return rows.map((row) => ({
      dedupe_key: texto(row.dedupe_key),
      cuenta_ext: texto(row.cuenta_ext),
      topic: texto(row.topic),
      resource: texto(row.resource),
    })).filter((aviso) => aviso.dedupe_key.length > 0);
  }

  async cerrar_aviso(dedupe_key: string): Promise<void> {
    const row = await this.data.findOne("evento_entrante", { dedupe_key });
    if (!row?.id) return;
    await this.data.update("evento_entrante", { id: String(row.id) }, { estado: "aplicado" });
  }

  /**
   * El lector de SQS guarda el aviso y lo borra. No llama a SP-API:
   * el sondeo de pedidos es otro trabajo.
   */
  async ingerir_avisos(lector: LectorSqs): Promise<{ guardados: number; duplicados: number }> {
    const mensajes = await lector.recibir();
    let guardados = 0;
    let duplicados = 0;
    for (const mensaje of mensajes) {
      let json: unknown = null;
      try {
        json = JSON.parse(mensaje.body);
      } catch {
        json = null;
      }
      const meta = (json ?? {}) as { NotificationMetadata?: { NotificationId?: string }; NotificationType?: string };
      const notification_id = texto(meta.NotificationMetadata?.NotificationId) || mensaje.message_id;
      const guardado = await store_webhook_event(
        this.data,
        {
          conector: "amazon",
          dedupe_key: () => `amazon:${notification_id}`,
          topic: () => texto(meta.NotificationType) || "SQS",
          resource: (evento) => {
            const body = evento.body_json as { Payload?: Record<string, unknown> } | null;
            const payload = body?.Payload ?? {};
            const order = (payload.OrderChangeNotification ?? {}) as Record<string, unknown>;
            return texto(order.AmazonOrderId) || null;
          },
          cuenta_ext: (evento) => {
            const body = evento.body_json as { Payload?: Record<string, unknown> } | null;
            const payload = body?.Payload ?? {};
            const order = (payload.OrderChangeNotification ?? {}) as Record<string, unknown>;
            return texto(order.SellerId) || null;
          },
          now: () => this.ahora().toISOString(),
        },
        {
          method: "SQS",
          path: "/sqs",
          params: {},
          query: new URLSearchParams(),
          headers: new Headers(),
          body_text: mensaje.body,
          body_json: json,
          received_at: this.ahora().toISOString(),
        },
      );
      if (guardado.duplicate) duplicados += 1;
      else guardados += 1;
      await lector.borrar(mensaje.receipt_handle);
    }
    return { guardados, duplicados };
  }

  async vista(cuenta_id: string): Promise<DomainRow | null> {
    const cred = await this.data.findOne("credencial_cuenta", { id: cuenta_id });
    if (!cred) return null;
    return mask_secret_row(cred, ["access_token_enc", "refresh_token_enc"]);
  }

  private sembrar(cuenta: CuentaInicial): void {
    const expira = cuenta.expira_en ?? new Date(this.ahora().getTime() + 3600_000).toISOString();
    void this.data.insert("cuenta_amazon", {
      id: cuenta.id,
      selling_partner_id: cuenta.selling_partner_id,
      alias: cuenta.alias ?? "",
      sitio: "MX",
      marketplace_id: this.marketplace(),
      estado: "activa",
      expira_en: cuenta.access_token ? expira : null,
      retencion_direccion_dias: RETENCION_DIRECCION_AMAZON_DIAS,
    });
    void this.data.insert("credencial_cuenta", {
      id: cuenta.id,
      selling_partner_id: cuenta.selling_partner_id,
      alias: cuenta.alias ?? "",
      sitio: "MX",
      marketplace_id: this.marketplace(),
      estado: "activa",
      access_token_enc: cuenta.access_token ? encrypt_token(cuenta.access_token, this.keyring) : null,
      refresh_token_enc: encrypt_token(cuenta.refresh_token, this.keyring),
      expira_en: cuenta.access_token ? expira : null,
      scopes: "",
      version: 1,
      rotada_en: null,
      ultimo_rate: null,
    });
  }

  private async proyectar_cuenta(cuenta_id: string): Promise<void> {
    const cred = await this.data.findOne("credencial_cuenta", { id: cuenta_id });
    if (!cred) return;
    const doc = {
      selling_partner_id: cred.selling_partner_id,
      alias: texto(cred.alias),
      sitio: texto(cred.sitio) || "MX",
      marketplace_id: texto(cred.marketplace_id) || this.marketplace(),
      estado: texto(cred.estado) || "activa",
      expira_en: texto(cred.expira_en) || null,
    };
    const previa = await this.data.findOne("cuenta_amazon", { id: cuenta_id });
    const dias = Number(previa?.retencion_direccion_dias);
    const retencion = Number.isFinite(dias) && dias >= 0 ? Math.floor(dias) : RETENCION_DIRECCION_AMAZON_DIAS;
    const publica = { ...doc, retencion_direccion_dias: retencion };
    if (previa) await this.data.update("cuenta_amazon", { id: cuenta_id }, publica);
    else await this.data.insert("cuenta_amazon", { id: cuenta_id, ...publica });
  }

  private marketplace(): string {
    return this.config.marketplace_id ?? MARKETPLACE_AMAZON_MX;
  }

  private host(): string {
    return (this.config.spapi_host ?? SPAPI_HOST_NA).replace(/\/$/, "");
  }

  private async exigir_cupo(cuenta_id: string, alta_nueva = false): Promise<void> {
    const propia = await this.data.findOne("credencial_cuenta", { id: cuenta_id });
    if (propia && !alta_nueva) return;
    const filas = await this.data.findMany("credencial_cuenta");
    const activas = filas.filter((fila) => texto(fila.estado) !== "revocada");
    if (activas.length >= MAX_CUENTAS_AMAZON) {
      throw new AmazonCanalError(
        "cupo",
        `La app pública no listada admite hasta ${MAX_CUENTAS_AMAZON} cuentas. Esta ya tiene ${MAX_CUENTAS_AMAZON}.`,
      );
    }
  }

  private async access_token(cuenta_id: string): Promise<string> {
    const en_curso = this.refrescos.get(cuenta_id);
    if (en_curso) return en_curso;
    const trabajo = this.cargar_token(cuenta_id);
    this.refrescos.set(cuenta_id, trabajo);
    try {
      return await trabajo;
    } finally {
      if (this.refrescos.get(cuenta_id) === trabajo) this.refrescos.delete(cuenta_id);
    }
  }

  private async cargar_token(cuenta_id: string): Promise<string> {
    const cred = await this.data.findOne("credencial_cuenta", { id: cuenta_id });
    if (!cred) throw new AmazonCanalError("cuenta", "La cuenta no tiene refresh token.");
    const expira = Date.parse(texto(cred.expira_en));
    const access = texto(cred.access_token_enc);
    if (access && Number.isFinite(expira) && expira > this.ahora().getTime() + 60_000) {
      return decrypt_token(access, this.keyring);
    }
    const refresh_enc = texto(cred.refresh_token_enc);
    if (!refresh_enc) throw new AmazonCanalError("cuenta", "La cuenta no tiene refresh token.");
    const refresh = decrypt_token(refresh_enc, this.keyring);
    const token = await this.pedir_token(cuerpo_refresh(this.config, refresh));
    if (!token.access_token) throw new AmazonCanalError("lwa", "LWA no devolvió access_token.");
    const version = Number(cred.version ?? 0);
    const actual = await this.data.findOne("credencial_cuenta", { id: cuenta_id });
    if (Number(actual?.version ?? 0) !== version) {
      const vigente = texto(actual?.access_token_enc);
      if (vigente) return decrypt_token(vigente, this.keyring);
    }
    const expira_en = new Date(this.ahora().getTime() + Number(token.expires_in ?? 3600) * 1000).toISOString();
    await this.data.update("credencial_cuenta", { id: cuenta_id }, {
      access_token_enc: encrypt_token(token.access_token, this.keyring),
      refresh_token_enc: token.refresh_token ? encrypt_token(token.refresh_token, this.keyring) : refresh_enc,
      expira_en,
      version: version + 1,
      rotada_en: this.ahora().toISOString(),
    });
    await this.proyectar_cuenta(cuenta_id);
    return token.access_token;
  }

  private async pedir_token(body: string): Promise<TokenLwa> {
    const url = this.config.lwa_token_url ?? LWA_TOKEN_URL;
    const respuesta = await this.http("POST", url, undefined, body, "application/x-www-form-urlencoded");
    if (respuesta.status >= 400) throw new AmazonCanalError("lwa", `LWA respondió ${respuesta.status}`);
    return (respuesta.json ?? {}) as TokenLwa;
  }

  private async seller_de(cuenta_id: string): Promise<string> {
    const cred = await this.data.findOne("credencial_cuenta", { id: cuenta_id });
    const seller = texto(cred?.selling_partner_id);
    if (!seller) throw new AmazonCanalError("cuenta", "La cuenta no tiene selling_partner_id.");
    return seller;
  }

  private async patch_listing(cuenta_id: string, sku: string, body: Record<string, unknown>): Promise<void> {
    const seller = await this.seller_de(cuenta_id);
    const token = await this.access_token(cuenta_id);
    const respuesta = await this.listings(seller, sku, "PATCH", body, token);
    if (respuesta.status >= 400) {
      throw new AmazonCanalError("listings", `SP-API respondió ${respuesta.status} en listings items`);
    }
  }

  private async listings(
    seller: string,
    sku: string,
    method: "PATCH" | "PUT",
    body: Record<string, unknown>,
    token: string,
  ): Promise<{ status: number }> {
    return this.http(method, url_listings(this.host(), seller, sku, this.marketplace()), token, JSON.stringify(body));
  }

  private async cache_de(cuenta_id: string, sku: string): Promise<DomainRow | null> {
    return this.data.findOne("listing_cache", { cuenta_id, sku });
  }

  private async guardar_cache(
    cuenta_id: string,
    sku: string,
    valores: { cantidad: unknown; precio: unknown },
  ): Promise<void> {
    const previa = await this.cache_de(cuenta_id, sku);
    if (previa) await this.data.update("listing_cache", { id: previa.id }, valores);
    else await this.data.insert("listing_cache", { id: new_id("lst"), cuenta_id, sku, ...valores });
  }

  private async empujar<T>(
    cuenta: string,
    tipo: string,
    idempotency_key: string | undefined,
    items: T[],
    aplicar: (item: T) => Promise<boolean>,
  ): Promise<ResultadoPush> {
    const llave = texto(idempotency_key);
    if (llave) {
      const previa = await this.data.findOne("push_aplicado", { cuenta_id: cuenta, tipo, idempotency_key: llave });
      if (previa) return { ok: true, repetido: true };
    }
    for (const item of items) await aplicar(item);
    if (llave) {
      await this.data.insert("push_aplicado", {
        id: new_id("push"),
        cuenta_id: cuenta,
        tipo,
        idempotency_key: llave,
        payload: JSON.stringify(items),
        aplicado_en: this.ahora().toISOString(),
      });
    }
    return { ok: true };
  }

  private async http(
    method: string,
    url: string,
    token?: string,
    body?: string,
    content_type = "application/json",
  ): Promise<{ status: number; json: unknown; headers: Headers }> {
    const headers: Record<string, string> = {};
    if (body != null) headers["content-type"] = content_type;
    if (token) headers["x-amz-access-token"] = token;
    const access = texto(this.config.aws_access_key_id);
    const secret = texto(this.config.aws_secret_access_key);
    if (access && secret && !url.startsWith(this.config.lwa_token_url ?? LWA_TOKEN_URL)) {
      const firma = firmar_sigv4({
        method,
        url,
        headers,
        body,
        access_key: access,
        secret_key: secret,
        region: this.config.region ?? "us-east-1",
        service: "execute-api",
        amz_date: this.ahora().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""),
      });
      Object.assign(headers, firma.signed_headers);
    }
    this.llamadas.push({ method, url, body: body ?? "" });
    const respuesta = await this.fetch_http(url, { method, headers, body });
    const rate = respuesta.headers.get("x-amzn-ratelimit-limit") ?? respuesta.headers.get("x-amzn-RateLimit-Limit");
    if (rate && token) await this.anotar_rate(token, Number(rate));
    const text = await respuesta.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: respuesta.status, json, headers: respuesta.headers };
  }

  private async anotar_rate(token: string, rate: number): Promise<void> {
    if (!Number.isFinite(rate)) return;
    const filas = await this.data.findMany("credencial_cuenta");
    for (const fila of filas) {
      const access = texto(fila.access_token_enc);
      if (!access) continue;
      try {
        if (decrypt_token(access, this.keyring) !== token) continue;
      } catch {
        continue;
      }
      await this.data.update("credencial_cuenta", { id: fila.id }, { ultimo_rate: rate });
      return;
    }
  }
}

export { AmazonCanalError };
