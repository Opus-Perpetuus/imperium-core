import { describe, expect, test } from "bun:test";
import {
  SECRET_CONFIGURED_LABEL,
  SECRET_FIELD_UNCHANGED,
  TokenCipherError,
  create_token_keyring,
  decrypt_token,
  encrypt_token,
  is_token_ciphertext,
  mask_secret_row,
  mask_secret_rows,
  mask_secret_value,
  rotate_stored_tokens,
  rotate_token,
  rotate_tokens,
  secret_field,
  token_key_env_name,
  token_key_id,
  token_keyring_from_env,
} from "./secret-field.js";
import { MemoryKirletDataClient } from "./memory-data-client.js";
import { define_module } from "./define-module.js";
import { define_crud } from "./define-crud.js";
import { define_kirlet } from "./define-kirlet.js";
import { create_kirlet_test_context } from "./serve.js";
import { MemoryNoxServices } from "./memory-nox-services.js";

// Materiales y tokens inventados, solo para estas specs.
const MAT_V1 = "material-falso-v1-para-specs";
const MAT_V2 = "material-falso-v2-para-specs";
const TOKEN = "tok-falso-de-prueba-001";

const ring_v1 = () => create_token_keyring({ keys: { v1: MAT_V1 }, current_key_id: "v1" });
const ring_v2 = () =>
  create_token_keyring({ keys: { v1: MAT_V1, v2: MAT_V2 }, current_key_id: "v2" });

describe("cifrado de tokens (AES-256-GCM con key_id)", () => {
  test("cifra y descifra; el texto lleva el key_id y no el token", () => {
    const enc = encrypt_token(TOKEN, ring_v1());
    expect(enc.startsWith("enc:v1:v1:")).toBe(true);
    expect(enc).not.toContain(TOKEN);
    expect(token_key_id(enc)).toBe("v1");
    expect(is_token_ciphertext(enc)).toBe(true);
    expect(decrypt_token(enc, ring_v1())).toBe(TOKEN);
  });

  test("cada cifrado usa IV nuevo", () => {
    const ring = ring_v1();
    expect(encrypt_token(TOKEN, ring)).not.toBe(encrypt_token(TOKEN, ring));
  });

  test("descifrar con key_id desconocido falla con error claro", () => {
    const enc = encrypt_token(TOKEN, ring_v1());
    let err: unknown;
    try {
      decrypt_token(enc, create_token_keyring({ keys: { v2: MAT_V2 }, current_key_id: "v2" }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TokenCipherError);
    expect(String((err as Error).message)).toContain('"v1"');
    expect(String((err as Error).message)).toContain("desconocida");
  });

  test("llave equivocada, texto alterado o formato roto fallan sin devolver nada", () => {
    const enc = encrypt_token(TOKEN, ring_v1());
    expect(() =>
      decrypt_token(enc, create_token_keyring({ keys: { v1: "otra-llave-falsa" }, current_key_id: "v1" })),
    ).toThrow(TokenCipherError);
    const tampered = enc.slice(0, -2) + (enc.endsWith("AA") ? "BB" : "AA");
    expect(() => decrypt_token(tampered, ring_v1())).toThrow("No se pudo descifrar");
    expect(() => decrypt_token("texto-en-claro", ring_v1())).toThrow("formato");
    expect(() => decrypt_token("", ring_v1())).toThrow(TokenCipherError);
    expect(() => encrypt_token("", ring_v1())).toThrow("vacío");
  });

  test("el anillo exige la llave actual y key_id sanos", () => {
    expect(() => create_token_keyring({ keys: { v1: MAT_V1 }, current_key_id: "v9" })).toThrow(
      'La llave actual "v9" no está',
    );
    expect(() => create_token_keyring({ keys: { "v:1": MAT_V1 }, current_key_id: "v:1" })).toThrow(
      "key_id inválido",
    );
  });
});

describe("llave por entorno (CANAL_<SLUG>_TOKEN_KEY)", () => {
  test("deriva el nombre desde el slug", () => {
    expect(token_key_env_name("mercadolibre")).toBe("CANAL_MERCADOLIBRE_TOKEN_KEY");
    expect(token_key_env_name("tienda-propia")).toBe("CANAL_TIENDA_PROPIA_TOKEN_KEY");
  });

  test("lee la llave actual y las anteriores de la ventana de rotación", () => {
    const ring = token_keyring_from_env({
      slug: "mercadolibre",
      env: {
        CANAL_MERCADOLIBRE_TOKEN_KEY: MAT_V2,
        CANAL_MERCADOLIBRE_TOKEN_KEY_ID: "v2",
        CANAL_MERCADOLIBRE_TOKEN_KEYS: JSON.stringify({ v1: MAT_V1 }),
      },
    });
    expect(ring.current_key_id).toBe("v2");
    const viejo = encrypt_token(TOKEN, ring_v1());
    expect(decrypt_token(viejo, ring)).toBe(TOKEN);
    expect(token_key_id(encrypt_token(TOKEN, ring))).toBe("v2");
  });

  test("sin la variable de entorno falla nombrándola, sin filtrar valores", () => {
    expect(() => token_keyring_from_env({ slug: "mercadolibre", env: {} })).toThrow(
      "Falta CANAL_MERCADOLIBRE_TOKEN_KEY",
    );
    expect(() =>
      token_keyring_from_env({ slug: "mercadolibre", env: { CANAL_MERCADOLIBRE_TOKEN_KEYS: "no-json" } }),
    ).toThrow("CANAL_MERCADOLIBRE_TOKEN_KEYS no es JSON válido");
  });
});

describe("rotación de llaves", () => {
  test("vuelve a cifrar con la llave nueva y conserva el token", () => {
    const original = encrypt_token(TOKEN, ring_v1());
    const rotado = rotate_token(original, ring_v2());
    expect(token_key_id(rotado)).toBe("v2");
    expect(rotado).not.toBe(original);
    // Ya solo con la nueva, sin la vieja en el anillo.
    expect(decrypt_token(rotado, create_token_keyring({ keys: { v2: MAT_V2 }, current_key_id: "v2" }))).toBe(
      TOKEN,
    );
  });

  test("rotate_tokens conserva null y vacío", () => {
    const enc = encrypt_token(TOKEN, ring_v1());
    const out = rotate_tokens([enc, null, "", undefined], ring_v2());
    expect(token_key_id(out[0])).toBe("v2");
    expect(out.slice(1)).toEqual([null, "", undefined]);
  });

  test("rotate_stored_tokens vuelve a cifrar toda la tabla", async () => {
    const data = new MemoryKirletDataClient();
    const a1 = encrypt_token("tok-a-access", ring_v1());
    const a2 = encrypt_token("tok-a-refresh", ring_v1());
    const b1 = encrypt_token("tok-b-access", ring_v1());
    data.seed("credencial_cuenta", [
      { id: "c1", access_token_enc: a1, refresh_token_enc: a2 },
      { id: "c2", access_token_enc: b1, refresh_token_enc: null },
    ]);

    const res = await rotate_stored_tokens(data, {
      table: "credencial_cuenta",
      fields: ["access_token_enc", "refresh_token_enc"],
      keyring: ring_v2(),
    });
    expect(res).toEqual({ scanned: 2, updated: 2 });

    const rows = await data.findMany("credencial_cuenta");
    const solo_v2 = create_token_keyring({ keys: { v2: MAT_V2 }, current_key_id: "v2" });
    expect(token_key_id(rows[0]!.access_token_enc)).toBe("v2");
    expect(token_key_id(rows[0]!.refresh_token_enc)).toBe("v2");
    expect(decrypt_token(String(rows[0]!.access_token_enc), solo_v2)).toBe("tok-a-access");
    expect(decrypt_token(String(rows[0]!.refresh_token_enc), solo_v2)).toBe("tok-a-refresh");
    expect(token_key_id(rows[1]!.access_token_enc)).toBe("v2");
    expect(rows[1]!.refresh_token_enc).toBeNull();
    expect(rows[0]!.access_token_enc).not.toBe(a1);
  });
});

describe("SecretField: descriptor y máscara", () => {
  test("mask_secret_value nunca devuelve el valor", () => {
    expect(mask_secret_value(TOKEN)).toBe(SECRET_CONFIGURED_LABEL);
    expect(mask_secret_value("enc:v1:v1:xyz")).toBe("configurado");
    expect(mask_secret_value("")).toBeNull();
    expect(mask_secret_value(null)).toBeNull();
    expect(mask_secret_value(undefined)).toBeNull();
  });

  test("mask_secret_row(s) copian y no mutan la fila guardada", () => {
    const row = { id: "c1", alias: "ML 1", access_token_enc: encrypt_token(TOKEN, ring_v1()) };
    const pub = mask_secret_row(row, ["access_token_enc"]);
    expect(pub.access_token_enc).toBe("configurado");
    expect(pub.alias).toBe("ML 1");
    expect(row.access_token_enc).toContain("enc:v1:");
    expect(mask_secret_rows([row], ["access_token_enc"])[0]!.access_token_enc).toBe("configurado");
  });

  test("el descriptor cifra, descifra, enmascara y declara su columna", () => {
    const field = secret_field({ name: "access_token_enc", keyring: ring_v1() });
    const enc = field.encrypt(TOKEN);
    expect(field.decrypt(enc)).toBe(TOKEN);
    expect(field.is_configured(enc)).toBe(true);
    expect(field.is_configured(TOKEN)).toBe(false);
    expect(field.mask(enc)).toBe("configurado");
    expect(field.mask("")).toBeNull();
    expect(field.column("access_token_enc")).toEqual({ name: "access_token_enc", type: "text" });
    expect(field.mask_row({ access_token_enc: enc }).access_token_enc).toBe("configurado");
    expect(field.spec.secret).toBe(true);
    expect(field.spec.secret_field).toBe(true);
    expect(() => secret_field({ keyring: ring_v1() }).mask_row({ x: 1 })).toThrow("sin name");
  });

  test("el normalize del descriptor cifra, respeta la máscara y el texto ya cifrado", () => {
    const field = secret_field({ keyring: ring_v1() });
    const normalize = field.spec.normalize!;
    const enc = normalize(TOKEN);
    expect(typeof enc).toBe("string");
    expect(decrypt_token(String(enc), ring_v1())).toBe(TOKEN);
    // Reenviar la máscara no debe cifrar «configurado» ni borrar el secreto.
    expect(normalize("configurado")).toBe(SECRET_FIELD_UNCHANGED);
    expect(normalize(enc)).toBe(enc);
    expect(normalize("")).toBeNull();
  });
});

describe("SecretField en define_crud: el token nunca sale en una respuesta", () => {
  const credenciales_table = {
    name: "credencial_cuenta",
    columns: [
      { name: "id", type: "text" as const, primaryKey: true },
      { name: "alias", type: "text" as const, notNull: true },
      { name: "access_token_enc", type: "text" as const },
      { name: "created_at", type: "text" as const },
      { name: "updated_at", type: "text" as const },
    ],
  };

  function build() {
    const routes = define_crud({
      resource: "credenciales",
      table: "credencial_cuenta",
      fields: {
        alias: { type: "string", required: true },
        access_token_enc: secret_field({ keyring: ring_v1() }).spec,
      },
    });
    const mod = define_module({
      resource: "credenciales",
      labels: { singular: "Credencial", plural: "Credenciales" },
      routes,
      tables: [credenciales_table],
    });
    return define_kirlet({
      id: "KIRLET-demo-cred",
      name: "Credenciales demo",
      version: "0.1.0",
      image: "kirel/kirlet-demo-cred:0.1.0",
      compat: { nox: ">=0.5.0", kit: "^0.5.0" },
      modules: [mod],
      schema_version: 2,
    });
  }

  test("POST guarda cifrado; POST/GET lista/GET detalle salen enmascarados", async () => {
    const nox = new MemoryNoxServices();
    const server = create_kirlet_test_context(build(), { nox, auth_disabled: true });
    try {
      const create = await server.fetch(
        new Request("http://t/credenciales", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ alias: "ML principal", access_token_enc: TOKEN }),
        }),
      );
      const create_text = await create.text();
      expect(create.status).toBe(201);
      expect(create_text).not.toContain(TOKEN);
      expect(create_text).not.toContain("enc:v1:");
      expect(create_text).toContain("configurado");
      const created = JSON.parse(create_text) as { data: { id: string } };

      // En la base quedó el texto cifrado, descifrable con la llave de la app.
      const stored = await server.data.findOne("credencial_cuenta", { id: created.data.id });
      expect(String(stored!.access_token_enc)).toContain("enc:v1:v1:");
      expect(decrypt_token(String(stored!.access_token_enc), ring_v1())).toBe(TOKEN);
      const stored_enc = String(stored!.access_token_enc);

      for (const url of ["http://t/credenciales", `http://t/credenciales/${created.data.id}`]) {
        const res = await server.fetch(new Request(url));
        const text = await res.text();
        expect(res.status).toBe(200);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain(stored_enc);
        expect(text).toContain("configurado");
      }

      // Reenviar la máscara conserva el secreto guardado.
      const patch_mask = await server.fetch(
        new Request(`http://t/credenciales/${created.data.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ access_token_enc: "configurado" }),
        }),
      );
      expect(patch_mask.status).toBe(200);
      expect(await patch_mask.text()).not.toContain(stored_enc);
      const after_mask = await server.data.findOne("credencial_cuenta", { id: created.data.id });
      expect(decrypt_token(String(after_mask!.access_token_enc), ring_v1())).toBe(TOKEN);

      // Un token nuevo sí sustituye al guardado, y tampoco sale en la respuesta.
      const patch_new = await server.fetch(
        new Request(`http://t/credenciales/${created.data.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ access_token_enc: "tok-falso-nuevo-002" }),
        }),
      );
      const patch_text = await patch_new.text();
      expect(patch_text).not.toContain("tok-falso-nuevo-002");
      expect(patch_text).toContain("configurado");
      const after_new = await server.data.findOne("credencial_cuenta", { id: created.data.id });
      expect(decrypt_token(String(after_new!.access_token_enc), ring_v1())).toBe("tok-falso-nuevo-002");

      // field-values de un campo secreto sigue negado.
      const fv = await server.fetch(
        new Request("http://t/credenciales/field-values/access_token_enc"),
      );
      expect(fv.status).toBe(400);

      // La historia tampoco lleva el token ni el cifrado.
      const hist = await nox.history.list({ resource_prefix: "kirlet.demo-cred." });
      const dumped = JSON.stringify(hist);
      expect(dumped).not.toContain(TOKEN);
      expect(dumped).not.toContain("tok-falso-nuevo-002");
      expect(dumped).not.toContain("enc:v1:");
    } finally {
      server.stop();
    }
  });
});
