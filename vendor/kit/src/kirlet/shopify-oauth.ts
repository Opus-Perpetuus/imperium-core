/**
 * OAuth de custom distribution: una app por cliente, state firmado, PKCE y
 * candado por cuenta al renovar. El verifier y los tokens no viajan en un GET.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { secret_field, type SecretField } from "./secret-field.js";
import { SHOPIFY_SLUG } from "./shopify-schema.js";
import { normalizar_shop, type ShopifyAppEnv, type ShopifyFetch } from "./shopify-env.js";

const STATE_TTL_MS = 10 * 60 * 1000;
const RENOVACION_ANTES_MS = 30 * 60 * 1000;

export class ShopifyOAuthError extends Error {
  readonly codigo: string;

  constructor(codigo: string, message: string) {
    super(message);
    this.name = "ShopifyOAuthError";
    this.codigo = codigo;
  }
}

export class VersionCredencialError extends Error {
  constructor() {
    super("La credencial cambió: otro proceso renovó el token de esta cuenta.");
    this.name = "VersionCredencialError";
  }
}

export function crear_pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

type StatePayload = { cuenta_id: string; shop: string; nonce: string; exp: number };

export function firmar_state(payload: StatePayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `v1.${body}.${sig}`;
}

export function leer_state(state: string, secret: string, ahora_ms: number): StatePayload {
  const partes = String(state ?? "").split(".");
  if (partes.length !== 3 || partes[0] !== "v1" || !partes[1] || !partes[2]) {
    throw new ShopifyOAuthError("state_invalido", "El state de OAuth no es válido.");
  }
  const esperado = createHmac("sha256", secret).update(partes[1]).digest("base64url");
  const recibido = Buffer.from(partes[2]);
  const firma = Buffer.from(esperado);
  if (recibido.length !== firma.length || !timingSafeEqual(recibido, firma)) {
    throw new ShopifyOAuthError("state_invalido", "El state de OAuth no es válido.");
  }
  let payload: StatePayload;
  try {
    payload = JSON.parse(Buffer.from(partes[1], "base64url").toString("utf8")) as StatePayload;
  } catch {
    throw new ShopifyOAuthError("state_invalido", "El state de OAuth no es válido.");
  }
  if (!payload?.cuenta_id || !payload.shop || !payload.nonce || !Number.isFinite(payload.exp)) {
    throw new ShopifyOAuthError("state_invalido", "El state de OAuth no es válido.");
  }
  if (payload.exp < ahora_ms) throw new ShopifyOAuthError("state_vencido", "El state de OAuth ya venció.");
  return payload;
}

export function url_autorizacion(opts: {
  shop: string;
  client_id: string;
  redirect_uri: string;
  scopes: string;
  state: string;
  code_challenge: string;
}): string {
  const shop = normalizar_shop(opts.shop);
  const url = new URL(`https://${shop}/admin/oauth/authorize`);
  url.searchParams.set("client_id", opts.client_id);
  url.searchParams.set("scope", opts.scopes);
  url.searchParams.set("redirect_uri", opts.redirect_uri);
  url.searchParams.set("state", opts.state);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", opts.code_challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (url.searchParams.has("client_secret") || url.searchParams.has("code_verifier")) {
    throw new ShopifyOAuthError("url_insegura", "La URL de autorización no puede llevar secretos.");
  }
  return url.toString();
}

export type TokenShopify = {
  access_token: string;
  refresh_token: string | null;
  expira_en: string | null;
  scopes: string;
};

function iso_desde_expires(expires_in: unknown, ahora: Date): string | null {
  const segundos = Number(expires_in);
  if (!Number.isFinite(segundos) || segundos <= 0) return null;
  return new Date(ahora.getTime() + segundos * 1000).toISOString();
}

async function post_token(
  shop: string,
  body: URLSearchParams,
  fetch_impl: ShopifyFetch,
): Promise<Record<string, unknown>> {
  const response = await fetch_impl(`https://${normalizar_shop(shop)}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
  });
  const texto = await response.text();
  let json: Record<string, unknown> = {};
  if (texto.trim()) {
    try {
      json = JSON.parse(texto) as Record<string, unknown>;
    } catch {
      json = {};
    }
  }
  if (!response.ok || typeof json.access_token !== "string" || !json.access_token) {
    throw new ShopifyOAuthError("token_rechazado", "Shopify no entregó un token de acceso.");
  }
  return json;
}

export async function canjear_codigo(opts: {
  shop: string;
  app: ShopifyAppEnv;
  code: string;
  code_verifier?: string;
  fetch: ShopifyFetch;
  ahora?: Date;
}): Promise<TokenShopify> {
  const body = new URLSearchParams({
    client_id: opts.app.client_id,
    client_secret: opts.app.client_secret,
    code: opts.code,
    expiring: "1",
  });
  if (opts.code_verifier) body.set("code_verifier", opts.code_verifier);
  const json = await post_token(opts.shop, body, opts.fetch);
  return {
    access_token: String(json.access_token),
    refresh_token: typeof json.refresh_token === "string" ? json.refresh_token : null,
    expira_en: iso_desde_expires(json.expires_in, opts.ahora ?? new Date()),
    scopes: typeof json.scope === "string" ? json.scope : opts.app.scopes,
  };
}

export async function renovar_token(opts: {
  shop: string;
  app: ShopifyAppEnv;
  refresh_token: string;
  fetch: ShopifyFetch;
  ahora?: Date;
}): Promise<TokenShopify> {
  const body = new URLSearchParams({
    client_id: opts.app.client_id,
    client_secret: opts.app.client_secret,
    grant_type: "refresh_token",
    refresh_token: opts.refresh_token,
  });
  const json = await post_token(opts.shop, body, opts.fetch);
  return {
    access_token: String(json.access_token),
    refresh_token: typeof json.refresh_token === "string" ? json.refresh_token : opts.refresh_token,
    expira_en: iso_desde_expires(json.expires_in, opts.ahora ?? new Date()),
    scopes: typeof json.scope === "string" ? json.scope : opts.app.scopes,
  };
}

export function token_por_vencer(expira_en: string | null, ahora: Date, margen_ms = RENOVACION_ANTES_MS): boolean {
  if (!expira_en) return false;
  const ms = Date.parse(expira_en);
  if (!Number.isFinite(ms)) return true;
  return ms - ahora.getTime() <= margen_ms;
}

export type FilaCredencial = {
  id: string;
  cuenta_id: string;
  shop: string;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  expira_en: string | null;
  scopes: string;
  version: number;
  rotada_en: string | null;
};

export type VistaCredencial = {
  cuenta_id: string;
  shop: string;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  expira_en: string | null;
  scopes: string;
  version: number;
};

export type OauthPendiente = {
  nonce: string;
  cuenta_id: string;
  shop: string;
  code_verifier_enc: string;
  expira_en: string;
};

export class CredencialesShopify {
  private readonly filas = new Map<string, FilaCredencial>();
  private readonly pendientes = new Map<string, OauthPendiente>();

  constructor(private readonly secretos: SecretField) {}

  static crear(env: Record<string, string | undefined>): CredencialesShopify {
    return new CredencialesShopify(secret_field({ slug: SHOPIFY_SLUG, env }));
  }

  vista(cuenta_id: string): VistaCredencial | null {
    const fila = this.filas.get(cuenta_id);
    if (!fila) return null;
    return {
      cuenta_id: fila.cuenta_id,
      shop: fila.shop,
      access_token_enc: this.secretos.mask(fila.access_token_enc),
      refresh_token_enc: this.secretos.mask(fila.refresh_token_enc),
      expira_en: fila.expira_en,
      scopes: fila.scopes,
      version: fila.version,
    };
  }

  listar(): VistaCredencial[] {
    return [...this.filas.keys()].map((cuenta) => this.vista(cuenta)!);
  }

  leer(cuenta_id: string): FilaCredencial | null {
    const fila = this.filas.get(cuenta_id);
    return fila ? { ...fila } : null;
  }

  guardar_tokens(
    cuenta_id: string,
    shop: string,
    token: TokenShopify,
    version_esperada: number | null,
    ahora: Date,
  ): FilaCredencial {
    const actual = this.filas.get(cuenta_id);
    if (actual && version_esperada != null && actual.version !== version_esperada) {
      throw new VersionCredencialError();
    }
    const fila: FilaCredencial = {
      id: actual?.id ?? `cred-${cuenta_id}`,
      cuenta_id,
      shop: normalizar_shop(shop),
      access_token_enc: this.secretos.encrypt(token.access_token),
      refresh_token_enc: token.refresh_token ? this.secretos.encrypt(token.refresh_token) : actual?.refresh_token_enc ?? null,
      expira_en: token.expira_en,
      scopes: token.scopes,
      version: (actual?.version ?? 0) + 1,
      rotada_en: ahora.toISOString(),
    };
    this.filas.set(cuenta_id, fila);
    return { ...fila };
  }

  token_en_claro(cuenta_id: string): string | null {
    const fila = this.filas.get(cuenta_id);
    if (!fila?.access_token_enc) return null;
    return this.secretos.decrypt(fila.access_token_enc);
  }

  refresh_en_claro(cuenta_id: string): string | null {
    const fila = this.filas.get(cuenta_id);
    if (!fila?.refresh_token_enc) return null;
    return this.secretos.decrypt(fila.refresh_token_enc);
  }

  revocar(cuenta_id: string, ahora: Date): void {
    const actual = this.filas.get(cuenta_id);
    if (!actual) return;
    this.filas.set(cuenta_id, {
      ...actual,
      access_token_enc: null,
      refresh_token_enc: null,
      expira_en: null,
      version: actual.version + 1,
      rotada_en: ahora.toISOString(),
    });
  }

  guardar_pendiente(pendiente: { nonce: string; cuenta_id: string; shop: string; verifier: string; expira_en: string }): void {
    this.pendientes.set(pendiente.nonce, {
      nonce: pendiente.nonce,
      cuenta_id: pendiente.cuenta_id,
      shop: pendiente.shop,
      code_verifier_enc: this.secretos.encrypt(pendiente.verifier),
      expira_en: pendiente.expira_en,
    });
  }

  tomar_verifier(nonce: string): string | null {
    const pendiente = this.pendientes.get(nonce);
    if (!pendiente) return null;
    this.pendientes.delete(nonce);
    return this.secretos.decrypt(pendiente.code_verifier_enc);
  }

  pendiente_cifrado(nonce: string): string | null {
    return this.pendientes.get(nonce)?.code_verifier_enc ?? null;
  }
}

export class CandadoPorCuenta {
  private readonly cola = new Map<string, Promise<unknown>>();

  correr<T>(cuenta_id: string, fn: () => Promise<T>): Promise<T> {
    const previa = this.cola.get(cuenta_id) ?? Promise.resolve();
    const actual = previa.then(() => fn());
    this.cola.set(
      cuenta_id,
      actual.then(
        () => undefined,
        () => undefined,
      ),
    );
    return actual;
  }
}

export function state_oauth(opts: {
  cuenta_id: string;
  shop: string;
  secret: string;
  ahora: Date;
}): { state: string; payload: StatePayload } {
  const payload: StatePayload = {
    cuenta_id: opts.cuenta_id,
    shop: normalizar_shop(opts.shop),
    nonce: randomBytes(16).toString("base64url"),
    exp: opts.ahora.getTime() + STATE_TTL_MS,
  };
  return { state: firmar_state(payload, opts.secret), payload };
}

export { STATE_TTL_MS };
