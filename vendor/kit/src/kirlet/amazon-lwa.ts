/**
 * Login with Amazon de la app del cliente. El secreto no sale del entorno
 * del contenedor: no se guarda y no viaja en la URL de consentimiento.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const LWA_TOKEN_URL = "https://api.amazon.com/auth/o2/token";
export const SELLER_CENTRAL_MX = "https://sellercentral.amazon.com.mx";
export const SPAPI_HOST_NA = "https://sellingpartnerapi-na.amazon.com";
export const STATE_TTL_MS = 10 * 60 * 1000;

export const ENV_AMAZON = {
  client_id: "AMAZON_LWA_CLIENT_ID",
  client_secret: "AMAZON_LWA_CLIENT_SECRET",
  application_id: "AMAZON_LWA_APPLICATION_ID",
  redirect_uri: "AMAZON_LWA_REDIRECT_URI",
  token_key: "CANAL_AMAZON_TOKEN_KEY",
  sqs_arn: "AMAZON_SQS_QUEUE_ARN",
  aws_access_key_id: "AMAZON_AWS_ACCESS_KEY_ID",
  aws_secret_access_key: "AMAZON_AWS_SECRET_ACCESS_KEY",
  aws_region: "AMAZON_AWS_REGION",
  draft: "AMAZON_LWA_DRAFT",
} as const;

export type ConfigAmazon = {
  client_id: string;
  client_secret: string;
  application_id: string;
  redirect_uri: string;
  borrador?: boolean;
  seller_central?: string;
  lwa_token_url?: string;
  spapi_host?: string;
  marketplace_id?: string;
  region?: string;
  aws_access_key_id?: string;
  aws_secret_access_key?: string;
  sqs_arn?: string;
};

export class AmazonCanalError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AmazonCanalError";
    this.code = code;
  }
}

function exigir(env: Record<string, string | undefined>, nombre: string): string {
  const valor = env[nombre];
  if (!valor || !valor.trim()) {
    throw new AmazonCanalError("env", `Falta la variable de entorno ${nombre}`);
  }
  return valor;
}

/** Lee la app del cliente. El mensaje nombra la variable que falta, nunca su valor. */
export function config_desde_entorno(env: Record<string, string | undefined>): ConfigAmazon {
  return {
    client_id: exigir(env, ENV_AMAZON.client_id),
    client_secret: exigir(env, ENV_AMAZON.client_secret),
    application_id: exigir(env, ENV_AMAZON.application_id),
    redirect_uri: exigir(env, ENV_AMAZON.redirect_uri),
    borrador: (env[ENV_AMAZON.draft] ?? "1") !== "0",
    region: env[ENV_AMAZON.aws_region]?.trim() || "us-east-1",
    aws_access_key_id: env[ENV_AMAZON.aws_access_key_id],
    aws_secret_access_key: env[ENV_AMAZON.aws_secret_access_key],
    sqs_arn: env[ENV_AMAZON.sqs_arn],
  };
}

export function pkce_par(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

type StatePayload = { cuenta_id: string; nonce: string; exp: number };

export function firmar_state(payload: StatePayload, material: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", material).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function abrir_state(state: string, material: string, ahora: number): StatePayload {
  const [body, sig] = String(state ?? "").split(".");
  if (!body || !sig) throw new AmazonCanalError("state", "El state de OAuth no es válido o ya venció.");
  const esperado = createHmac("sha256", material).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(esperado);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AmazonCanalError("state", "El state de OAuth no es válido o ya venció.");
  }
  let payload: StatePayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as StatePayload;
  } catch {
    throw new AmazonCanalError("state", "El state de OAuth no es válido o ya venció.");
  }
  if (!payload.cuenta_id || !payload.nonce || !Number.isFinite(payload.exp) || payload.exp < ahora) {
    throw new AmazonCanalError("state", "El state de OAuth no es válido o ya venció.");
  }
  return payload;
}

/**
 * Consentimiento de Seller Central MX más los parámetros que exige el
 * contrato del hub. Amazon ignora los que no documenta. `version=beta`
 * solo mientras la app sigue en Draft.
 */
export function url_autorizacion(opts: {
  config: ConfigAmazon;
  state: string;
  code_challenge: string;
}): string {
  const base = (opts.config.seller_central ?? SELLER_CENTRAL_MX).replace(/\/$/, "");
  const url = new URL(`${base}/apps/authorize/consent`);
  url.searchParams.set("application_id", opts.config.application_id);
  url.searchParams.set("state", opts.state);
  url.searchParams.set("client_id", opts.config.client_id);
  url.searchParams.set("redirect_uri", opts.config.redirect_uri);
  url.searchParams.set("code_challenge", opts.code_challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (opts.config.borrador !== false) url.searchParams.set("version", "beta");
  return url.toString();
}

/** Intercambio LWA. Sin `code_verifier`: el PKCE queda del lado del contrato del hub. */
export function cuerpo_token_codigo(config: ConfigAmazon, code: string): string {
  const body = new URLSearchParams();
  body.set("grant_type", "authorization_code");
  body.set("code", code);
  body.set("redirect_uri", config.redirect_uri);
  body.set("client_id", config.client_id);
  body.set("client_secret", config.client_secret);
  return body.toString();
}

export function cuerpo_refresh(config: ConfigAmazon, refresh_token: string): string {
  const body = new URLSearchParams();
  body.set("grant_type", "refresh_token");
  body.set("refresh_token", refresh_token);
  body.set("client_id", config.client_id);
  body.set("client_secret", config.client_secret);
  return body.toString();
}

export function cuerpo_grantless(config: ConfigAmazon): string {
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("scope", "sellingpartnerapi::notifications");
  body.set("client_id", config.client_id);
  body.set("client_secret", config.client_secret);
  return body.toString();
}
