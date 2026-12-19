import { createHash, createHmac, randomBytes } from "node:crypto";

export const TTL_STATE_MS = 10 * 60 * 1000;
export const AUTH_ML = "https://auth.mercadolibre.com.mx/authorization";
export const API_ML = "https://api.mercadolibre.com";
export const MARGEN_REFRESH_MS = 30 * 60 * 1000;

export const ENV_ML = {
  client_id: "ML_CLIENT_ID",
  client_secret: "ML_CLIENT_SECRET",
  redirect_uri: "ML_REDIRECT_URI",
  application_id: "ML_APP_ID",
  state_key: "ML_OAUTH_STATE_KEY",
  token_key: "CANAL_MERCADOLIBRE_TOKEN_KEY",
} as const;

export class MercadoLibreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MercadoLibreError";
    this.code = code;
  }
}

export type StateMl = {
  cuenta_id: string;
  exp: number;
  nonce: string;
  code_challenge: string;
};

export type ParPkce = { verifier: string; challenge: string };

export function crear_pkce(): ParPkce {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function firmar_state(payload: StateMl, key: string): string {
  if (!key) throw new MercadoLibreError("state_sin_llave", "Falta la llave para firmar el state.");
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", key).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function leer_state(state: string, key: string, ahora: number): StateMl {
  const partes = String(state ?? "").split(".");
  if (partes.length !== 2 || !partes[0] || !partes[1]) {
    throw new MercadoLibreError("state_invalido", "El state no tiene el formato firmado.");
  }
  const esperado = createHmac("sha256", key).update(partes[0]).digest("base64url");
  if (esperado.length !== partes[1].length || !timing_igual(esperado, partes[1])) {
    throw new MercadoLibreError("state_invalido", "La firma del state no coincide.");
  }
  let payload: StateMl;
  try {
    payload = JSON.parse(Buffer.from(partes[0], "base64url").toString("utf8")) as StateMl;
  } catch {
    throw new MercadoLibreError("state_invalido", "El state no se puede leer.");
  }
  if (!payload?.cuenta_id || !payload.nonce || !payload.code_challenge || !Number.isFinite(payload.exp)) {
    throw new MercadoLibreError("state_invalido", "El state no trae la cuenta.");
  }
  if (ahora > payload.exp) {
    throw new MercadoLibreError("state_vencido", "El state venció. Vuelve a conectar la cuenta.");
  }
  return payload;
}

function timing_igual(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function url_autorizacion(opts: {
  client_id: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
  auth_url?: string;
}): string {
  const url = new URL(opts.auth_url ?? AUTH_ML);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", opts.client_id);
  url.searchParams.set("redirect_uri", opts.redirect_uri);
  url.searchParams.set("state", opts.state);
  url.searchParams.set("code_challenge", opts.code_challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", "offline_access read write");
  return url.toString();
}

export class CandadoPorCuenta {
  private readonly cola = new Map<string, Promise<void>>();

  correr<T>(cuenta_id: string, fn: () => Promise<T>): Promise<T> {
    const anterior = this.cola.get(cuenta_id) ?? Promise.resolve();
    const resultado = anterior.then(fn, fn);
    this.cola.set(
      cuenta_id,
      resultado.then(
        () => undefined,
        () => undefined,
      ),
    );
    return resultado;
  }
}

export type EnvMl = Record<string, string | undefined>;

export function config_ml_desde_entorno(env: EnvMl): {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  application_id: string;
  state_key: string;
  token_key: string;
} {
  const faltan: string[] = [];
  const leer = (nombre: string, obligatorio = true): string => {
    const valor = String(env[nombre] ?? "").trim();
    if (!valor && obligatorio) faltan.push(nombre);
    return valor;
  };
  const client_id = leer(ENV_ML.client_id);
  const client_secret = leer(ENV_ML.client_secret);
  const redirect_uri = leer(ENV_ML.redirect_uri);
  const application_id = leer(ENV_ML.application_id, false) || client_id;
  const state_key = leer(ENV_ML.state_key);
  const token_key = leer(ENV_ML.token_key);
  if (faltan.length) {
    throw new MercadoLibreError(
      "env_incompleto",
      `Faltan variables del conector: ${faltan.join(", ")}.`,
    );
  }
  return { client_id, client_secret, redirect_uri, application_id, state_key, token_key };
}
