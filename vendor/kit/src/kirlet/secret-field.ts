//   #region SECRET FIELD (cifrado de tokens por app)

/**
 * Cifrado de tokens de cuenta con AES-256-GCM y rotación por `key_id`.
 *
 * La llave vive solo en una variable de entorno de la app
 * (`CANAL_<SLUG>_TOKEN_KEY`, nunca en la base) y el texto guardado lleva el
 * `key_id` con el que se cifró: `enc:v1:<key_id>:<base64(iv|tag|cuerpo)>`.
 * Para rotar se publica la llave nueva como actual y la anterior en
 * `CANAL_<SLUG>_TOKEN_KEYS` (JSON `key_id -> material`) durante la ventana
 * de rotación, se corre `rotate_stored_tokens` y se retira la vieja.
 *
 * `secret_field()` es el descriptor para `define_crud`: cifra al escribir y
 * `define_crud` enmascara el campo en toda respuesta (GET lista/detalle y
 * respuestas de escritura) con «configurado». Nunca sale el token ni el
 * texto cifrado. Este módulo es solo de servidor (node:crypto): no forma
 * parte de la entrada `./browser`.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { KirletDataClient, DomainRow } from "./data-client.js";
import type { CrudFieldSpec } from "./define-crud.js";
import { KirletHttpError } from "./errors.js";
import type { KirletColumnDecl } from "./schema.js";

export type TokenKeyEnv = Record<string, string | undefined>;

/** Anillo de llaves en memoria: `key_id` -> material. Nunca se serializa. */
export type TokenKeyring = {
  current_key_id: string;
  keys: Readonly<Record<string, string>>;
};

export class TokenCipherError extends Error {
  readonly code = "token_cipher_error";
  constructor(message: string) {
    super(message);
    this.name = "TokenCipherError";
  }
}

/** Prefijo del texto cifrado guardado en la base: `enc:v1:<key_id>:…`. */
export const TOKEN_CIPHERTEXT_PREFIX = "enc:v1:";
/** Lo que ve quien lee un campo secreto configurado en una respuesta. */
export const SECRET_CONFIGURED_LABEL = "configurado";
/** Centinela de `normalize`: el cliente reenvió la máscara; no tocar el valor guardado. */
export const SECRET_FIELD_UNCHANGED: unique symbol = Symbol("secret_field_unchanged");

const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function derive_key(material: string): Buffer {
  // Mismo criterio que el `secret-box` del núcleo: HMAC-SHA256 lleva el
  // material del entorno a los 32 bytes que pide AES-256.
  return createHmac("sha256", material).digest();
}

function check_key_id(key_id: string, where: string): void {
  if (!KEY_ID_RE.test(key_id)) {
    throw new TokenCipherError(
      `key_id inválido en ${where}: "${key_id}" (usa letras, números, punto, guion o guion bajo, sin ":").`,
    );
  }
}

/** Nombre de la variable de entorno de la llave de una app: `CANAL_<SLUG>_TOKEN_KEY`. */
export function token_key_env_name(slug: string): string {
  const normalized = String(slug ?? "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!normalized) {
    throw new TokenCipherError("Falta el slug de la app para derivar la variable de la llave del token.");
  }
  return `CANAL_${normalized}_TOKEN_KEY`;
}

export function create_token_keyring(opts: {
  keys: Record<string, string>;
  current_key_id: string;
}): TokenKeyring {
  const keys: Record<string, string> = {};
  for (const [key_id, material] of Object.entries(opts.keys ?? {})) {
    check_key_id(key_id, "el anillo de llaves");
    const value = String(material ?? "").trim();
    if (!value) {
      throw new TokenCipherError(`La llave del token "${key_id}" está vacía en el entorno de la app.`);
    }
    keys[key_id] = value;
  }
  check_key_id(opts.current_key_id, "el anillo de llaves");
  if (!keys[opts.current_key_id]) {
    throw new TokenCipherError(
      `La llave actual "${opts.current_key_id}" no está en el anillo de llaves (disponibles: ${
        Object.keys(keys).sort().join(", ") || "ninguna"
      }).`,
    );
  }
  return Object.freeze({ current_key_id: opts.current_key_id, keys: Object.freeze(keys) });
}

/**
 * Anillo desde el entorno. La llave actual sale de `CANAL_<SLUG>_TOKEN_KEY`
 * (su `key_id` de `…_TOKEN_KEY_ID`, «v1» si falta) y las anteriores de
 * `CANAL_<SLUG>_TOKEN_KEYS` (JSON) mientras dura la rotación. Los mensajes
 * de error nombran la variable, nunca su valor.
 */
export function token_keyring_from_env(opts?: {
  slug?: string;
  env_name?: string;
  env?: TokenKeyEnv;
  current_key_id?: string;
}): TokenKeyring {
  const env = opts?.env ?? process.env;
  const env_name = opts?.env_name ?? (opts?.slug ? token_key_env_name(opts.slug) : "");
  if (!env_name) {
    throw new TokenCipherError(
      "Falta indicar slug o env_name para leer la llave del token (p. ej. slug «mercadolibre» → CANAL_MERCADOLIBRE_TOKEN_KEY).",
    );
  }
  const keys_name = `${env_name}S`;
  const keys: Record<string, string> = {};
  const raw_keys = String(env[keys_name] ?? "").trim();
  if (raw_keys) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw_keys);
    } catch {
      throw new TokenCipherError(
        `${keys_name} no es JSON válido: se espera un objeto {"v1":"…","v2":"…"} con las llaves de la ventana de rotación.`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TokenCipherError(`${keys_name} debe ser un objeto {"v1":"…","v2":"…"}, no otro JSON.`);
    }
    for (const [key_id, material] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof material !== "string") {
        throw new TokenCipherError(`${keys_name}: la llave "${key_id}" no es texto.`);
      }
      keys[key_id] = material;
    }
  }
  const from_env_id = String(env[`${env_name}_ID`] ?? "").trim();
  const current_id = opts?.current_key_id || from_env_id || "v1";
  const main = String(env[env_name] ?? "").trim();
  if (main) keys[current_id] = main;
  if (!Object.keys(keys).length) {
    throw new TokenCipherError(
      `Falta ${env_name} en el entorno de la app (la llave del token nunca viene de la base).`,
    );
  }
  try {
    return create_token_keyring({ keys, current_key_id: current_id });
  } catch (err) {
    if (err instanceof TokenCipherError) {
      throw new TokenCipherError(`${err.message} Revisa ${env_name} / ${keys_name}.`);
    }
    throw err;
  }
}

/** `key_id` con el que se cifró un texto, sin descifrarlo; `null` si no es un texto cifrado del kit. */
export function token_key_id(value: unknown): string | null {
  const parsed = parse_ciphertext(value);
  return parsed?.key_id ?? null;
}

export function is_token_ciphertext(value: unknown): boolean {
  return token_key_id(value) !== null;
}

function parse_ciphertext(value: unknown): { key_id: string; raw: Buffer } | null {
  if (typeof value !== "string" || !value.startsWith(TOKEN_CIPHERTEXT_PREFIX)) return null;
  const rest = value.slice(TOKEN_CIPHERTEXT_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const key_id = rest.slice(0, sep);
  if (!KEY_ID_RE.test(key_id)) return null;
  const raw = Buffer.from(rest.slice(sep + 1), "base64");
  // iv (12) + tag (16) + al menos 1 byte de cuerpo.
  if (raw.length < 29) return null;
  return { key_id, raw };
}

export function encrypt_token(plain: string, keyring: TokenKeyring): string {
  if (typeof plain !== "string" || plain === "") {
    throw new TokenCipherError("No se puede cifrar un token vacío.");
  }
  const material = keyring.keys[keyring.current_key_id];
  if (!material) {
    throw new TokenCipherError(
      `La llave actual "${keyring.current_key_id}" no está en el anillo de llaves (disponibles: ${
        Object.keys(keyring.keys).sort().join(", ") || "ninguna"
      }).`,
    );
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derive_key(material), iv);
  cipher.setAAD(Buffer.from(keyring.current_key_id, "utf8"));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const packed = Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
  return `${TOKEN_CIPHERTEXT_PREFIX}${keyring.current_key_id}:${packed}`;
}

export function decrypt_token(ciphertext: string, keyring: TokenKeyring): string {
  const parsed = parse_ciphertext(ciphertext);
  if (!parsed) {
    throw new TokenCipherError("El token guardado no tiene el formato de cifrado del kit (enc:v1:<key_id>:…).");
  }
  const material = keyring.keys[parsed.key_id];
  if (!material) {
    throw new TokenCipherError(
      `Llave de token desconocida: key_id "${parsed.key_id}" no está en el anillo de esta app ` +
        `(disponibles: ${Object.keys(keyring.keys).sort().join(", ") || "ninguna"}). ` +
        `Súbela al entorno (…_TOKEN_KEYS durante la rotación) antes de descifrar.`,
    );
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", derive_key(material), parsed.raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(parsed.key_id, "utf8"));
    decipher.setAuthTag(parsed.raw.subarray(12, 28));
    return Buffer.concat([decipher.update(parsed.raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new TokenCipherError("No se pudo descifrar el token (llave incorrecta o texto alterado).");
  }
}

/** Descifra con el `key_id` del texto y vuelve a cifrar con la llave actual (IV nuevo siempre). */
export function rotate_token(ciphertext: string, keyring: TokenKeyring): string {
  return encrypt_token(decrypt_token(ciphertext, keyring), keyring);
}

/** Rota una lista conservando `null`/vacío tal cual (columnas sin token). */
export function rotate_tokens(
  values: Iterable<string | null | undefined>,
  keyring: TokenKeyring,
): Array<string | null | undefined> {
  return [...values].map((value) => (value ? rotate_token(value, keyring) : value));
}

/**
 * Vuelve a cifrar todos los campos indicados de una tabla con la llave
 * actual. Es el paso de la rotación para `credencial_cuenta`-like: corre con
 * el anillo viejo+nuevo, y al terminar la llave vieja se retira del entorno.
 * Si una fila no se puede rotar, la corrida se corta con el error claro
 * (tabla/campo/fila, nunca el valor) y se puede repetir: ya rotado no rompe.
 */
export async function rotate_stored_tokens(
  data: KirletDataClient,
  opts: { table: string; fields: string[]; keyring: TokenKeyring; pk?: string; limit?: number },
): Promise<{ scanned: number; updated: number }> {
  const pk = opts.pk ?? "id";
  const rows = await data.findMany(opts.table, opts.limit ? { limit: opts.limit } : undefined);
  let updated = 0;
  for (const row of rows as DomainRow[]) {
    const pk_value = row[pk];
    if (pk_value === undefined || pk_value === null || pk_value === "") {
      throw new TokenCipherError(
        `rotate_stored_tokens: una fila de ${opts.table} no trae ${pk}; sin pk no se rota en silencio.`,
      );
    }
    const patch: DomainRow = {};
    for (const field of opts.fields) {
      const value = row[field];
      if (value === null || value === undefined || value === "") continue;
      if (typeof value !== "string") {
        throw new TokenCipherError(
          `rotate_stored_tokens: ${opts.table}.${field} (fila ${String(pk_value)}) no es texto cifrado.`,
        );
      }
      try {
        patch[field] = rotate_token(value, opts.keyring);
      } catch (err) {
        if (err instanceof TokenCipherError) {
          throw new TokenCipherError(`${err.message} (${opts.table}.${field}, fila ${String(pk_value)})`);
        }
        throw err;
      }
    }
    if (Object.keys(patch).length) {
      await data.update(opts.table, { [pk]: pk_value as string | number }, patch);
      updated += 1;
    }
  }
  return { scanned: rows.length, updated };
}

/** Valor público de un secreto: «configurado» si hay algo guardado, `null` si no. Nunca devuelve el valor. */
export function mask_secret_value(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return SECRET_CONFIGURED_LABEL;
}

export function mask_secret_row<T extends DomainRow>(row: T, fields: Iterable<string>): T {
  const copy: DomainRow = { ...row };
  for (const field of fields) {
    if (field in copy) copy[field] = mask_secret_value(copy[field]);
  }
  return copy as T;
}

export function mask_secret_rows<T extends DomainRow>(rows: T[], fields: Iterable<string>): T[] {
  const names = [...fields];
  return rows.map((row) => mask_secret_row(row, names));
}

export type SecretField = {
  /** Spec para `fields` de `define_crud` (cifra al escribir, se enmascara al responder). */
  spec: CrudFieldSpec;
  encrypt(plain: string): string;
  decrypt(ciphertext: string): string;
  mask(value: unknown): string | null;
  is_configured(value: unknown): boolean;
  /** Columna de texto para la tabla (`*_enc`): el DDL lo aplica el núcleo. */
  column(name: string): KirletColumnDecl;
  /** Copia de la fila con este campo enmascarado; requiere `name` en las opciones. */
  mask_row<T extends DomainRow>(row: T): T;
};

/**
 * Descriptor de campo secreto. Con `keyring` explícito o por entorno
 * (`slug` → `CANAL_<SLUG>_TOKEN_KEY`). En `define_crud`, reenviar la máscara
 * «configurado» en un PATCH no toca el valor guardado; el texto vacío en un
 * PATCH lo borra (queda `null`).
 */
export function secret_field(opts?: {
  name?: string;
  keyring?: TokenKeyring;
  slug?: string;
  env_name?: string;
  env?: TokenKeyEnv;
  required?: boolean;
}): SecretField {
  const resolve = (): TokenKeyring =>
    opts?.keyring ?? token_keyring_from_env({ slug: opts?.slug, env_name: opts?.env_name, env: opts?.env });
  const encrypt = (plain: string): string => encrypt_token(plain, resolve());
  const decrypt = (ciphertext: string): string => decrypt_token(ciphertext, resolve());
  const field: SecretField = {
    spec: {
      type: "string",
      required: opts?.required ?? false,
      secret: true,
      secret_field: true,
      search: false,
      sortable: false,
      normalize: (value: unknown) => {
        if (value === null || value === undefined || value === "") return null;
        const text = String(value);
        if (text === SECRET_CONFIGURED_LABEL) return SECRET_FIELD_UNCHANGED;
        if (is_token_ciphertext(text)) return text;
        try {
          return encrypt(text);
        } catch (err) {
          if (err instanceof TokenCipherError) {
            throw new KirletHttpError(503, "token_cipher_unavailable", err.message);
          }
          throw err;
        }
      },
    },
    encrypt,
    decrypt,
    mask: (value: unknown) => mask_secret_value(value),
    is_configured: (value: unknown) => is_token_ciphertext(value),
    column: (name: string) => {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name)) {
        throw new Error(`secret_field.column: nombre de columna inválido: ${name}`);
      }
      return { name, type: "text" };
    },
    mask_row: (row) => {
      if (!opts?.name) {
        throw new Error("secret_field sin name: usa mask_secret_row(row, [\"campo\"]) en su lugar.");
      }
      return mask_secret_row(row, [opts.name]);
    },
  };
  return field;
}

//   #endregion SECRET FIELD (cifrado de tokens por app)
