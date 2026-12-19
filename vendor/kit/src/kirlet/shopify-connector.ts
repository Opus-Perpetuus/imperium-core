/**
 * Conector Shopify (Admin GraphQL 2026-10). Cumple el contrato §3.5.
 * Cada tienda es una instalación con su token. La app es la del cliente.
 */
import type {
  CapacidadesConector,
  ConectorCanal,
  ItemPrecio,
  ItemStock,
  PedidoNormalizado,
  ProductoNormalizado,
  ResultadoPush,
} from "./connector-contract.js";
import { normalizar_shop, shopify_app_env, type ShopifyAppEnv, type ShopifyFetch } from "./shopify-env.js";
import {
  CandadoPorCuenta,
  canjear_codigo,
  crear_pkce,
  CredencialesShopify,
  leer_state,
  renovar_token,
  state_oauth,
  token_por_vencer,
  url_autorizacion,
  type TokenShopify,
  type VistaCredencial,
} from "./shopify-oauth.js";
import { ShopifyApiError, clave_idempotente, errores_usuario, shopify_graphql } from "./shopify-graphql.js";
import { fijar_cantidades, leer_disponible, listar_ubicaciones, SHOPIFY_LOTE_MAX } from "./shopify-inventory.js";
import { armar_product_set, precio_a_pesos, publicar_product_set, type VariantePublicada } from "./shopify-products.js";
import { leer_orden, type PedidoShopify } from "./shopify-orders.js";
import { adjuntar_factura, crear_entrega, crear_reembolso, type LineaReembolso } from "./shopify-fulfillment.js";
import {
  arrancar_importacion,
  consultar_operacion as consultar_operacion_shopify,
  descargar_jsonl as descargar_jsonl_shopify,
} from "./shopify-bulk.js";
import { MUTACION_SUSCRIPCION, TOPICOS_SHOPIFY, topic_graphql } from "./shopify-webhooks.js";

type VarianteLocal = VariantePublicada & {
  publicacion: string;
  producto_id: string;
  location_id: string | null;
  cantidad_canal: number | null;
};

type UbicacionLocal = { location_id: string; almacen_id: string; nombre: string };

export type OpcionesConectorShopify = {
  env: Record<string, string | undefined>;
  fetch?: ShopifyFetch;
  ahora?: () => Date;
  credenciales?: CredencialesShopify;
};

function gid_item(publicacion: string): string {
  if (publicacion.startsWith("gid://")) return publicacion;
  return `gid://shopify/InventoryItem/${publicacion}`;
}

function version_numerica(version: ItemStock["version"]): number | null {
  if (typeof version === "number" && Number.isFinite(version)) return Math.floor(version);
  if (typeof version === "string" && version.trim() !== "" && Number.isFinite(Number(version))) {
    return Math.floor(Number(version));
  }
  return null;
}

export class ConectorShopify implements ConectorCanal {
  readonly app: ShopifyAppEnv;
  readonly fetch: ShopifyFetch;
  readonly credenciales: CredencialesShopify;
  private readonly ahora: () => Date;
  private readonly candado = new CandadoPorCuenta();
  private readonly variantes = new Map<string, VarianteLocal>();
  private readonly ubicaciones = new Map<string, UbicacionLocal[]>();
  private readonly tiendas = new Map<string, string>();
  private readonly aplicados = new Set<string>();
  private webhooks_ok = false;
  private rate: number | null = null;

  constructor(opts: OpcionesConectorShopify) {
    this.app = shopify_app_env(opts.env);
    this.fetch = opts.fetch ?? fetch;
    this.ahora = opts.ahora ?? (() => new Date());
    this.credenciales = opts.credenciales ?? CredencialesShopify.crear(opts.env);
  }

  capabilities(): CapacidadesConector {
    return {
      multi_account: true,
      variants: true,
      multi_location: true,
      webhooks: true,
      fulfillment_types: ["manual", "shipping"],
      invoices: true,
      messages: false,
    };
  }

  registrar_shop(cuenta_id: string, shop: string): void {
    this.tiendas.set(cuenta_id, normalizar_shop(shop));
  }

  private shop_de(cuenta_id: string): string {
    const registrada = this.tiendas.get(cuenta_id) ?? this.credenciales.leer(cuenta_id)?.shop;
    if (registrada) return normalizar_shop(registrada);
    return normalizar_shop(cuenta_id);
  }

  async start_oauth(cuenta_id: string): Promise<{ authorize_url: string }> {
    const shop = this.shop_de(cuenta_id);
    const pkce = crear_pkce();
    const { state, payload } = state_oauth({
      cuenta_id,
      shop,
      secret: this.app.client_secret,
      ahora: this.ahora(),
    });
    this.credenciales.guardar_pendiente({
      nonce: payload.nonce,
      cuenta_id,
      shop,
      verifier: pkce.verifier,
      expira_en: new Date(payload.exp).toISOString(),
    });
    return {
      authorize_url: url_autorizacion({
        shop,
        client_id: this.app.client_id,
        redirect_uri: this.app.redirect_uri,
        scopes: this.app.scopes,
        state,
        code_challenge: pkce.challenge,
      }),
    };
  }

  async completar_oauth(input: { shop: string; code: string; state: string }): Promise<VistaCredencial> {
    const payload = leer_state(input.state, this.app.client_secret, this.ahora().getTime());
    const shop = normalizar_shop(input.shop);
    if (shop !== payload.shop) throw new ShopifyApiError("shop", "La tienda no coincide con el state.");
    const verifier = this.credenciales.tomar_verifier(payload.nonce);
    if (!verifier) throw new ShopifyApiError("pkce", "El verifier de esta autorización ya no está.");
    const token = await canjear_codigo({
      shop,
      app: this.app,
      code: input.code,
      code_verifier: verifier,
      fetch: this.fetch,
      ahora: this.ahora(),
    });
    this.tiendas.set(payload.cuenta_id, shop);
    const previa = this.credenciales.leer(payload.cuenta_id);
    this.credenciales.guardar_tokens(payload.cuenta_id, shop, token, previa?.version ?? null, this.ahora());
    const vista = this.credenciales.vista(payload.cuenta_id);
    if (!vista) throw new ShopifyApiError("credencial", "No se pudo guardar la credencial.");
    return vista;
  }

  vista(cuenta_id: string): VistaCredencial | null {
    return this.credenciales.vista(cuenta_id);
  }

  async health(cuenta_id: string): Promise<{
    token_ok: boolean;
    expira_en: string | null;
    webhooks_ok: boolean;
    rate: number | null;
  }> {
    const fila = this.credenciales.leer(cuenta_id);
    const token_ok = Boolean(fila?.access_token_enc) && !token_por_vencer(fila?.expira_en ?? null, this.ahora(), 0);
    return {
      token_ok,
      expira_en: fila?.expira_en ?? null,
      webhooks_ok: this.webhooks_ok,
      rate: this.rate,
    };
  }

  async renovar_token(cuenta_id: string): Promise<{ expira_en: string }> {
    const vista = await this.renovar_token_cuenta(cuenta_id);
    return { expira_en: vista.expira_en ?? "" };
  }

  async renovar_token_cuenta(cuenta_id: string): Promise<VistaCredencial> {
    await this.asegurar_token(cuenta_id);
    const vista = this.credenciales.vista(cuenta_id);
    if (!vista) throw new ShopifyApiError("sin_token", "La cuenta no tiene token.");
    return vista;
  }

  private async asegurar_token(cuenta_id: string): Promise<{ shop: string; token: string }> {
    return this.candado.correr(cuenta_id, async () => {
      const fila = this.credenciales.leer(cuenta_id);
      if (!fila?.access_token_enc) throw new ShopifyApiError("sin_token", "La cuenta no tiene token.");
      const vigente = this.credenciales.token_en_claro(cuenta_id);
      if (!vigente) throw new ShopifyApiError("sin_token", "La cuenta no tiene token.");
      if (!token_por_vencer(fila.expira_en, this.ahora())) return { shop: fila.shop, token: vigente };
      const refresh = this.credenciales.refresh_en_claro(cuenta_id);
      if (!refresh) throw new ShopifyApiError("token_vencido", "El token venció y no hay refresh.");
      const nuevo: TokenShopify = await renovar_token({
        shop: fila.shop,
        app: this.app,
        refresh_token: refresh,
        fetch: this.fetch,
        ahora: this.ahora(),
      });
      this.credenciales.guardar_tokens(cuenta_id, fila.shop, nuevo, fila.version, this.ahora());
      return { shop: fila.shop, token: nuevo.access_token };
    });
  }

  private anotar_rate(rate: number | null): void {
    if (rate != null) this.rate = rate;
  }

  mapear_ubicacion(cuenta_id: string, location_id: string, almacen_id: string, nombre = ""): void {
    const lista = this.ubicaciones.get(cuenta_id) ?? [];
    const siguiente = lista.filter((fila) => fila.location_id !== location_id);
    siguiente.push({ location_id, almacen_id, nombre });
    this.ubicaciones.set(cuenta_id, siguiente);
  }

  private async ubicacion_de(cuenta_id: string, shop: string, token: string, almacen_id?: string): Promise<string> {
    const lista = this.ubicaciones.get(cuenta_id) ?? [];
    if (almacen_id) {
      const mapa = lista.find((fila) => fila.almacen_id === almacen_id);
      if (mapa) return mapa.location_id;
    }
    if (lista[0]) return lista[0].location_id;
    const remotas = await listar_ubicaciones({ shop, token, fetch: this.fetch });
    this.anotar_rate(remotas.rate);
    const activa = remotas.ubicaciones.find((fila) => fila.activa) ?? remotas.ubicaciones[0];
    if (!activa) throw new ShopifyApiError("sin_ubicacion", "La tienda no tiene ubicaciones.");
    return activa.id;
  }

  async import_listings(cuenta_id: string): Promise<{ job_id: string }> {
    const acceso = await this.asegurar_token(cuenta_id);
    const corrida = await arrancar_importacion({ shop: acceso.shop, token: acceso.token, fetch: this.fetch });
    this.anotar_rate(corrida.rate);
    return { job_id: corrida.job_id };
  }

  async consultar_operacion(
    cuenta_id: string,
    job_id: string,
  ): Promise<{ status: string; url: string | null; error: string | null }> {
    const acceso = await this.asegurar_token(cuenta_id);
    const corrida = await consultar_operacion_shopify({
      shop: acceso.shop,
      token: acceso.token,
      fetch: this.fetch,
      job_id,
    });
    this.anotar_rate(corrida.rate);
    return { status: corrida.status, url: corrida.url, error: corrida.error };
  }

  async descargar_jsonl(url: string): Promise<string> {
    return descargar_jsonl_shopify({ url, fetch: this.fetch });
  }

  private async una_vez(
    tipo: "stock" | "precio",
    cuenta: string,
    clave: string | undefined,
    efecto: () => Promise<void>,
  ): Promise<ResultadoPush> {
    const id = clave?.trim() ?? "";
    const llave = id ? `${tipo}:${cuenta}:${id}` : "";
    if (llave && this.aplicados.has(llave)) return { ok: true, repetido: true };
    await efecto();
    if (llave) this.aplicados.add(llave);
    return { ok: true, repetido: false };
  }

  async push_stock(input: {
    cuenta: string;
    items: Array<ItemStock & { almacen_id?: string }>;
    idempotency_key?: string;
  }): Promise<ResultadoPush> {
    if (!input.items.length) throw new ShopifyApiError("vacio", "No hay cantidades para publicar.");
    if (input.items.length > SHOPIFY_LOTE_MAX) {
      throw new ShopifyApiError("lote", `Shopify acepta hasta ${SHOPIFY_LOTE_MAX} cantidades por llamada.`);
    }
    return this.una_vez("stock", input.cuenta, input.idempotency_key, async () => {
      const acceso = await this.asegurar_token(input.cuenta);
      const cantidades = [];
      for (const item of input.items) {
        const variante = this.variantes.get(`${input.cuenta}:${item.publicacion}`);
        const inventory_item_id = variante?.inventory_item_gid || gid_item(item.publicacion);
        const location_id = await this.ubicacion_de(input.cuenta, acceso.shop, acceso.token, item.almacen_id);
        let change_from = version_numerica(item.version);
        if (change_from == null) change_from = variante?.cantidad_canal ?? null;
        if (change_from == null) {
          const nivel = await leer_disponible({
            shop: acceso.shop,
            token: acceso.token,
            fetch: this.fetch,
            inventory_item_id,
            location_id,
          });
          this.anotar_rate(nivel.rate);
          change_from = nivel.cantidad;
        }
        cantidades.push({
          inventory_item_id,
          location_id,
          cantidad: item.cantidad,
          change_from,
          publicacion: item.publicacion,
        });
      }
      const clave = input.idempotency_key?.trim()
        ? clave_idempotente(input.idempotency_key)
        : clave_idempotente(`stock-${input.cuenta}-${this.ahora().getTime()}`);
      let puesto = await fijar_cantidades({
        shop: acceso.shop,
        token: acceso.token,
        fetch: this.fetch,
        cuenta: input.cuenta,
        items: cantidades,
        idempotency_key: clave,
      });
      this.anotar_rate(puesto.rate);
      if (puesto.stale) {
        const relecturas = [];
        for (const item of cantidades) {
          const nivel = await leer_disponible({
            shop: acceso.shop,
            token: acceso.token,
            fetch: this.fetch,
            inventory_item_id: item.inventory_item_id,
            location_id: item.location_id,
          });
          this.anotar_rate(nivel.rate);
          relecturas.push({ ...item, change_from: nivel.cantidad });
        }
        puesto = await fijar_cantidades({
          shop: acceso.shop,
          token: acceso.token,
          fetch: this.fetch,
          cuenta: input.cuenta,
          items: relecturas,
          idempotency_key: clave_idempotente(`${clave}:cas`),
        });
        this.anotar_rate(puesto.rate);
        if (!puesto.ok) throw new ShopifyApiError("cas", "La cantidad de Shopify cambió otra vez.");
      }
      for (const item of cantidades) {
        const clave_var = `${input.cuenta}:${item.publicacion}`;
        const previa = this.variantes.get(clave_var);
        this.variantes.set(clave_var, {
          publicacion: item.publicacion,
          producto_id: previa?.producto_id ?? "",
          product_gid: previa?.product_gid ?? "",
          variant_gid: previa?.variant_gid ?? "",
          inventory_item_gid: item.inventory_item_id,
          sku: previa?.sku ?? "",
          location_id: item.location_id,
          cantidad_canal: Math.max(0, Math.floor(item.cantidad)),
        });
      }
    });
  }

  async push_price(input: {
    cuenta: string;
    items: ItemPrecio[];
    idempotency_key?: string;
  }): Promise<ResultadoPush> {
    if (!input.items.length) throw new ShopifyApiError("vacio", "No hay precios para publicar.");
    return this.una_vez("precio", input.cuenta, input.idempotency_key, async () => {
      const acceso = await this.asegurar_token(input.cuenta);
      for (const item of input.items) {
        const variante = this.variantes.get(`${input.cuenta}:${item.publicacion}`);
        const producto: ProductoNormalizado = {
          producto_id: variante?.producto_id || item.publicacion,
          sku: variante?.sku || item.publicacion,
          titulo: variante?.sku || item.publicacion,
          precio: precio_a_pesos(item.precio),
          cantidad: variante?.cantidad_canal ?? 0,
        };
        const publicado = await publicar_product_set({
          shop: acceso.shop,
          token: acceso.token,
          fetch: this.fetch,
          input: armar_product_set([producto]),
        });
        this.anotar_rate(publicado.rate);
      }
    });
  }

  async publish(input: { cuenta: string; producto: ProductoNormalizado }): Promise<{ ok: boolean; external_id: string }> {
    const acceso = await this.asegurar_token(input.cuenta);
    const publicado = await publicar_product_set({
      shop: acceso.shop,
      token: acceso.token,
      fetch: this.fetch,
      input: armar_product_set([{ ...input.producto, precio: precio_a_pesos(input.producto.precio) }]),
    });
    this.anotar_rate(publicado.rate);
    const variante = publicado.variantes.find((fila) => fila.sku === input.producto.sku) ?? publicado.variantes[0]!;
    this.variantes.set(`${input.cuenta}:${input.producto.producto_id}`, {
      ...variante,
      publicacion: input.producto.producto_id,
      producto_id: input.producto.producto_id,
      location_id: null,
      cantidad_canal: null,
    });
    this.variantes.set(`${input.cuenta}:${variante.variant_gid}`, {
      ...variante,
      publicacion: variante.variant_gid,
      producto_id: input.producto.producto_id,
      location_id: null,
      cantidad_canal: null,
    });
    return { ok: true, external_id: variante.variant_gid };
  }

  async fetch_order(input: { cuenta: string; external_order_id: string }): Promise<PedidoNormalizado> {
    const pedido = await this.leer_pedido(input.cuenta, input.external_order_id);
    const { direccion_plana: _direccion, pide_factura: _factura, cliente_id: _cliente, ...normalizado } = pedido;
    return normalizado;
  }

  async leer_pedido(cuenta: string, external_order_id: string): Promise<PedidoShopify> {
    const acceso = await this.asegurar_token(cuenta);
    const leido = await leer_orden({
      shop: acceso.shop,
      token: acceso.token,
      fetch: this.fetch,
      external_order_id,
    });
    this.anotar_rate(leido.rate);
    return leido.pedido;
  }

  async ship(input: { cuenta: string; pedido: string; guia?: string }): Promise<{ ok: boolean }> {
    const acceso = await this.asegurar_token(input.cuenta);
    const entrega = await crear_entrega({
      shop: acceso.shop,
      token: acceso.token,
      fetch: this.fetch,
      external_order_id: input.pedido,
      guia: input.guia,
    });
    this.anotar_rate(entrega.rate);
    return { ok: true };
  }

  async reembolsar(input: { cuenta: string; pedido: string; lineas: LineaReembolso[] }): Promise<{ ok: boolean }> {
    const acceso = await this.asegurar_token(input.cuenta);
    const reembolso = await crear_reembolso({
      shop: acceso.shop,
      token: acceso.token,
      fetch: this.fetch,
      external_order_id: input.pedido,
      lineas: input.lineas,
    });
    this.anotar_rate(reembolso.rate);
    return { ok: true };
  }

  async invoice(input: { cuenta: string; pedido: string; pdf_ref: string; xml_ref: string }): Promise<{ ok: boolean }> {
    const acceso = await this.asegurar_token(input.cuenta);
    const factura = await adjuntar_factura({
      shop: acceso.shop,
      token: acceso.token,
      fetch: this.fetch,
      external_order_id: input.pedido,
      pdf_ref: input.pdf_ref,
      xml_ref: input.xml_ref,
    });
    this.anotar_rate(factura.rate);
    return { ok: true };
  }

  marcar_desinstalada(cuenta_id: string): void {
    this.credenciales.revocar(cuenta_id, this.ahora());
    this.webhooks_ok = false;
  }

  async suscribir_webhooks(cuenta_id: string, callback_url: string): Promise<{ ok: true }> {
    const acceso = await this.asegurar_token(cuenta_id);
    for (const topic of TOPICOS_SHOPIFY) {
      const resultado = await shopify_graphql<{ webhookSubscriptionCreate?: unknown }>({
        shop: acceso.shop,
        token: acceso.token,
        fetch: this.fetch,
        query: MUTACION_SUSCRIPCION,
        variables: {
          topic: topic_graphql(topic),
          webhookSubscription: { uri: callback_url, format: "JSON" },
        },
      });
      const errores = errores_usuario(resultado.data.webhookSubscriptionCreate);
      if (errores.length) throw new ShopifyApiError("webhook", errores.map((error) => error.message).join("; "));
      this.anotar_rate(resultado.rate);
    }
    this.webhooks_ok = true;
    return { ok: true };
  }
}
