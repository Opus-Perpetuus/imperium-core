/**
 * Conector hacia subject-tienda. Una app OAuth por cliente: client_id y
 * client_secret solo llegan por el entorno del contenedor.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  type ConectorCanal,
  type LineaNormalizada,
  type PedidoNormalizado,
  type ProductoNormalizado,
  RUTAS_CONECTOR,
} from "./connector-contract.js";
import { call_subject, type CallSubjectOptions } from "./subject-client.js";
import {
  decrypt_token,
  encrypt_token,
  mask_secret_value,
  type TokenKeyring,
} from "./secret-field.js";
import { webhook_inbox_handler } from "./webhook-inbox.js";

export const SUJETO_TIENDA = "subject-tienda";
export const BROKER_HOST = "canales.codice-progressio.online";

export const ENV_CLIENT_ID = "TIENDA_PROPIA_CLIENT_ID";
export const ENV_CLIENT_SECRET = "TIENDA_PROPIA_CLIENT_SECRET";
export const ENV_REDIRECT = "TIENDA_PROPIA_REDIRECT_URI";
export const ENV_AUTHORIZE_ORIGIN = "TIENDA_PROPIA_AUTHORIZE_ORIGIN";

export const RUTAS_SUBJECT_TIENDA = {
  publicar: "POST /catalog/inventario",
  stock: "POST /catalog/inventario/stock",
  precio: "POST /catalog/inventario/precio",
  listar: "GET /catalog/inventario",
  pedido: "GET /orders/:id",
  envio: "POST /orders/:id/fulfillment",
  factura: "POST /orders/:id/fiscal-document",
  token: "POST /cuenta/token",
  autorizar: "/cuenta/autorizar",
} as const;

export const CAPACIDADES_TIENDA_PROPIA = {
  multi_account: true,
  variants: true,
  multi_location: true,
  webhooks: true,
  fulfillment_types: ["recoger_sucursal", "envio_local"],
  invoices: true,
  messages: false,
} as const;

export type LlamadaTienda = (route: string, body?: unknown) => Promise<unknown>;

export type CredencialCuenta = {
  cuenta_id: string;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  expira_en: string | null;
  scopes: string;
  version: number;
};

export type CredencialPublica = {
  cuenta_id: string;
  expira_en: string | null;
  scopes: string;
  version: number;
  token: "configurado" | null;
};

export type RepositorioCredencial = {
  leer: (cuenta_id: string) => Promise<CredencialCuenta | null>;
  guardar: (row: CredencialCuenta) => Promise<void>;
};

export type EntornoTiendaPropia = Record<string, string | undefined>;

const STATE_TTL_MS = 10 * 60 * 1000;

type OauthState = { verifier: string; cuenta_id: string; vence: number };

function texto(value: unknown): string {
  return value == null ? "" : String(value).trim();
}

function registro(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function numero(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function falta_env(nombre: string): never {
  throw new Error(`Falta ${nombre} en el entorno del conector.`);
}

export function origin_autorizacion(env: EntornoTiendaPropia): string {
  const origin = (texto(env[ENV_AUTHORIZE_ORIGIN]) || "https://tienda.example").replace(/\/$/, "");
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error(`${ENV_AUTHORIZE_ORIGIN} no es un origen https.`);
  }
  if (url.protocol !== "https:" || url.host === BROKER_HOST) {
    throw new Error(`${ENV_AUTHORIZE_ORIGIN} no es un origen https de la tienda del cliente.`);
  }
  return url.origin;
}

export function vista_credencial(row: CredencialCuenta | null, cuenta_id: string): CredencialPublica {
  return {
    cuenta_id,
    expira_en: row?.expira_en ?? null,
    scopes: row?.scopes ?? "",
    version: row?.version ?? 0,
    token: mask_secret_value(row?.access_token_enc),
  };
}

export function normalizar_pedido(raw: unknown, id: string): PedidoNormalizado {
  const row = registro(raw);
  const comprador = registro(row.comprador_min ?? row.buyer ?? row.customer);
  const lineas_raw = Array.isArray(row.lineas)
    ? row.lineas
    : Array.isArray(row.lines)
      ? row.lines
      : [];
  const lineas: LineaNormalizada[] = lineas_raw.map((linea, index) => {
    const item = registro(linea);
    return {
      external_line_id: texto(item.external_line_id ?? item.id ?? item.external_id) || `${id}-${index + 1}`,
      ...(texto(item.external_id) ? { external_id: texto(item.external_id) } : {}),
      ...(texto(item.sku) ? { sku: texto(item.sku) } : {}),
      cantidad: numero(item.cantidad ?? item.qty ?? item.quantity),
      precio: numero(item.precio ?? item.price ?? item.unit_price),
    };
  });
  const total_directo = row.total == null ? null : numero(row.total);
  const total = total_directo == null && row.total_cents != null ? numero(row.total_cents) / 100 : numero(total_directo);
  return {
    external_order_id: texto(row.external_order_id ?? row.folio ?? row.id) || id,
    estado_canal: texto(row.estado_canal ?? row.status) || "pagado",
    estado: texto(row.estado) || "confirmado",
    moneda: texto(row.moneda ?? row.currency) || "MXN",
    total,
    comprador_min: {
      nombre: texto(comprador.nombre ?? comprador.name),
      ciudad: texto(comprador.ciudad ?? comprador.city),
      cp: texto(comprador.cp ?? comprador.zip),
    },
    lineas,
  };
}

export function llamar_subject_tienda(opts: CallSubjectOptions = {}): LlamadaTienda {
  return (route, body) => call_subject(SUJETO_TIENDA, route, { ...opts, body });
}

export function webhook_tienda_propia(opts: { now?: () => string } = {}) {
  return webhook_inbox_handler({
    conector: "tienda-propia",
    topic: (event) => texto(registro(event.body_json).topic) || texto(registro(event.body_json).type),
    resource: (event) => texto(registro(event.body_json).resource) || texto(registro(event.body_json).id),
    cuenta_ext: (event) => texto(registro(event.body_json).cuenta) || texto(registro(event.body_json).account_id),
    now: opts.now,
  });
}

function ruta_con_id(plantilla: string, id: string): string {
  return plantilla.replace(":id", encodeURIComponent(id));
}

export class ConectorTiendaPropia implements ConectorCanal {
  readonly slug = "tienda-propia";
  private readonly env: EntornoTiendaPropia;
  private readonly llamar: LlamadaTienda;
  private readonly credenciales: RepositorioCredencial;
  private readonly keyring: TokenKeyring | null;
  private readonly now: () => number;
  private readonly states = new Map<string, OauthState>();
  private readonly inflight = new Map<string, Promise<{ expira_en: string }>>();
  private readonly jobs = new Map<string, number>();
  private readonly aplicados = new Set<string>();

  constructor(opts: {
    env?: EntornoTiendaPropia;
    llamar?: LlamadaTienda;
    credenciales?: RepositorioCredencial;
    keyring?: TokenKeyring;
    now?: () => number;
  } = {}) {
    this.env = opts.env ?? process.env;
    this.llamar = opts.llamar ?? llamar_subject_tienda();
    this.credenciales = opts.credenciales ?? memoria_credenciales();
    this.keyring = opts.keyring ?? null;
    this.now = opts.now ?? Date.now;
  }

  capabilities() {
    return CAPACIDADES_TIENDA_PROPIA;
  }

  async start_oauth(cuenta_id: string) {
    const client_id = texto(this.env[ENV_CLIENT_ID]) || falta_env(ENV_CLIENT_ID);
    const redirect_uri = texto(this.env[ENV_REDIRECT]) || falta_env(ENV_REDIRECT);
    const { verifier, challenge } = pkce();
    const state = b64url(randomBytes(16));
    this.states.set(state, { verifier, cuenta_id, vence: this.now() + STATE_TTL_MS });
    const url = new URL(RUTAS_SUBJECT_TIENDA.autorizar, origin_autorizacion(this.env));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", client_id);
    url.searchParams.set("redirect_uri", redirect_uri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return { authorize_url: url.toString() };
  }

  async health(cuenta_id: string) {
    const row = await this.credenciales.leer(cuenta_id);
    const expira = row?.expira_en ? Date.parse(row.expira_en) : NaN;
    return {
      token_ok: Boolean(row?.access_token_enc) && Number.isFinite(expira) && expira > this.now(),
      expira_en: row?.expira_en ?? null,
      webhooks_ok: true,
      rate: null,
    };
  }

  async import_listings(cuenta_id: string) {
    const n = (this.jobs.get(cuenta_id) ?? 0) + 1;
    this.jobs.set(cuenta_id, n);
    await this.llamar(`${RUTAS_SUBJECT_TIENDA.listar}?source=inventario`);
    return { job_id: `job-${cuenta_id}-${n}` };
  }

  async push_stock(input: { cuenta: string; items: Array<{ publicacion: string; cantidad: number; version?: string | number | null }>; idempotency_key?: string }) {
    return this.empujar("stock", input.cuenta, input.idempotency_key, () =>
      this.llamar(RUTAS_SUBJECT_TIENDA.stock, { source: "inventario", items: input.items }),
    );
  }

  async push_price(input: { cuenta: string; items: Array<{ publicacion: string; precio: number }>; idempotency_key?: string }) {
    return this.empujar("precio", input.cuenta, input.idempotency_key, () =>
      this.llamar(RUTAS_SUBJECT_TIENDA.precio, { items: input.items }),
    );
  }

  async publish(input: { cuenta: string; producto: ProductoNormalizado }) {
    const producto = input.producto;
    const raw = registro(
      await this.llamar(RUTAS_SUBJECT_TIENDA.publicar, {
        source: "inventario",
        sku: producto.sku,
        title: producto.titulo,
        base_price_cents: Math.round(producto.precio * 100),
        stock: producto.cantidad,
        producto_id: producto.producto_id,
        familia: producto.familia ?? "",
        atributos: producto.atributos ?? {},
        is_published: true,
      }),
    );
    const external_id = texto(raw.external_id ?? raw.id) || (producto.sku ? `tp-${producto.sku}` : `tp-${input.cuenta}`);
    return { ok: true as const, external_id };
  }

  async fetch_order(input: { cuenta: string; external_order_id: string }): Promise<PedidoNormalizado> {
    const raw = await this.llamar(ruta_con_id(RUTAS_SUBJECT_TIENDA.pedido, input.external_order_id));
    return normalizar_pedido(raw, input.external_order_id);
  }

  async ship(input: { cuenta: string; pedido: string; guia?: string; etiqueta?: string }) {
    await this.llamar(ruta_con_id(RUTAS_SUBJECT_TIENDA.envio, input.pedido), {
      guia: input.guia ?? null,
      etiqueta: input.etiqueta ?? null,
    });
    return { ok: true as const };
  }

  async invoice(input: { cuenta: string; pedido: string; pdf_ref: string; xml_ref: string }) {
    await this.llamar(ruta_con_id(RUTAS_SUBJECT_TIENDA.factura, input.pedido), {
      pdf_ref: input.pdf_ref,
      xml_ref: input.xml_ref,
    });
    return { ok: true as const };
  }

  refrescar(cuenta_id: string): Promise<{ expira_en: string }> {
    const en_curso = this.inflight.get(cuenta_id);
    if (en_curso) return en_curso;
    let resolver!: (value: { expira_en: string }) => void;
    let rechazar!: (err: unknown) => void;
    const job = new Promise<{ expira_en: string }>((resolve, reject) => {
      resolver = resolve;
      rechazar = reject;
    });
    this.inflight.set(cuenta_id, job);
    void this.refrescar_una(cuenta_id).then(resolver, rechazar).finally(() => {
      if (this.inflight.get(cuenta_id) === job) this.inflight.delete(cuenta_id);
    });
    return job;
  }

  async guardar_tokens(
    cuenta_id: string,
    tokens: { access_token: string; refresh_token: string; expira_en: string; scopes?: string },
  ): Promise<CredencialPublica> {
    const keyring = this.anillo();
    const previa = await this.credenciales.leer(cuenta_id);
    const row: CredencialCuenta = {
      cuenta_id,
      access_token_enc: encrypt_token(tokens.access_token, keyring),
      refresh_token_enc: encrypt_token(tokens.refresh_token, keyring),
      expira_en: tokens.expira_en,
      scopes: tokens.scopes ?? previa?.scopes ?? "",
      version: (previa?.version ?? 0) + 1,
    };
    await this.credenciales.guardar(row);
    return vista_credencial(row, cuenta_id);
  }

  async credencial_publica(cuenta_id: string): Promise<CredencialPublica> {
    return vista_credencial(await this.credenciales.leer(cuenta_id), cuenta_id);
  }

  private async refrescar_una(cuenta_id: string): Promise<{ expira_en: string }> {
    const row = await this.credenciales.leer(cuenta_id);
    if (!row?.refresh_token_enc) throw new Error(`La cuenta ${cuenta_id} no tiene refresh token.`);
    const client_id = texto(this.env[ENV_CLIENT_ID]) || falta_env(ENV_CLIENT_ID);
    const client_secret = texto(this.env[ENV_CLIENT_SECRET]) || falta_env(ENV_CLIENT_SECRET);
    const refresh_token = decrypt_token(row.refresh_token_enc, this.anillo());
    const raw = registro(
      await this.llamar(RUTAS_SUBJECT_TIENDA.token, {
        grant_type: "refresh_token",
        refresh_token,
        client_id,
        client_secret,
      }),
    );
    const access = texto(raw.access_token);
    const refresh = texto(raw.refresh_token) || refresh_token;
    if (!access) throw new Error("La tienda no devolvió access_token.");
    const expira_en = texto(raw.expira_en) || new Date(this.now() + 3600_000).toISOString();
    await this.guardar_tokens(cuenta_id, { access_token: access, refresh_token: refresh, expira_en });
    return { expira_en };
  }

  private anillo(): TokenKeyring {
    if (!this.keyring) throw new Error("Falta el anillo de cifrado del conector.");
    return this.keyring;
  }

  private async empujar(
    tipo: string,
    cuenta: string,
    idempotency_key: string | undefined,
    enviar: () => Promise<unknown>,
  ): Promise<{ ok: true; repetido?: boolean }> {
    const llave = idempotency_key ? `${tipo}:${cuenta}:${idempotency_key}` : "";
    if (llave && this.aplicados.has(llave)) return { ok: true, repetido: true };
    await enviar();
    if (llave) this.aplicados.add(llave);
    return { ok: true };
  }
}

export async function despachar_conector(
  conector: ConectorCanal,
  route: string,
  body: Record<string, unknown> = {},
): Promise<unknown> {
  const space = route.indexOf(" ");
  const method = route.slice(0, space).toUpperCase();
  const path = route.slice(space + 1);
  if (method === "GET" && path === "/connector/capabilities") return conector.capabilities();
  const cuenta = path.match(/^\/connector\/accounts\/([^/]+)\/(start-oauth|health|import-listings)$/);
  if (cuenta) {
    const id = decodeURIComponent(cuenta[1]!);
    if (cuenta[2] === "start-oauth" && method === "POST") return conector.start_oauth(id);
    if (cuenta[2] === "health" && method === "GET") return conector.health(id);
    if (cuenta[2] === "import-listings" && method === "POST") return conector.import_listings(id);
  }
  if (method === "POST" && path === "/connector/push-stock") return conector.push_stock(body as never);
  if (method === "POST" && path === "/connector/push-price") return conector.push_price(body as never);
  if (method === "POST" && path === "/connector/publish") return conector.publish(body as never);
  if (method === "POST" && path === "/connector/fetch-order") return conector.fetch_order(body as never);
  if (method === "POST" && path === "/connector/ship") return conector.ship(body as never);
  if (method === "POST" && path === "/connector/invoice") return conector.invoice(body as never);
  throw new Error(`Ruta de conector no reconocida: ${route}`);
}

export const RUTAS_DESPACHO = Object.values(RUTAS_CONECTOR);

function memoria_credenciales(): RepositorioCredencial {
  const rows = new Map<string, CredencialCuenta>();
  return {
    leer: async (cuenta_id) => rows.get(cuenta_id) ?? null,
    guardar: async (row) => {
      rows.set(row.cuenta_id, row);
    },
  };
}
