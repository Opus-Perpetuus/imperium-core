import { describe, expect, test } from "bun:test";
import { SchemaDdlBuilder } from "./schema.js";
import { create_token_keyring, secret_field } from "./secret-field.js";
import {
  CAMPOS_SECRETOS_CANALES,
  CANALES_TECHNICAL_ID,
  PERMISOS_CANALES,
  TABLA_PEDIDO_EXTERNO,
  TABLA_PUBLICACION,
  TABLA_RESERVA_CANAL,
  UnicidadCanalError,
  canales_schema_bundle,
  insertar_unico,
  tabla_evento_entrante,
  tablas_canales,
} from "./canales-schema.js";

describe("esquema subject_canales", () => {
  test("no declara credencial_cuenta", () => {
    expect(tablas_canales().map((table) => table.name)).not.toContain("credencial_cuenta");
  });

  test("unicidades del plan y el inbox del kit", () => {
    const por_nombre = new Map(tablas_canales().map((table) => [table.name, table]));
    expect(por_nombre.get("publicacion")?.indexes).toEqual([
      { name: "uq_publicacion_cuenta_external", columns: ["cuenta_id", "external_id"], unique: true },
      {
        name: "uq_publicacion_cuenta_producto_logistica",
        columns: ["cuenta_id", "producto_id", "logistica"],
        unique: true,
      },
    ]);
    expect(por_nombre.get("pedido_externo")?.indexes?.[0]).toMatchObject({
      name: "uq_pedido_externo_cuenta_orden",
      unique: true,
    });
    expect(por_nombre.get("reserva_canal")?.indexes?.[0]).toEqual({
      name: "uq_reserva_canal_dedupe_key",
      columns: ["dedupe_key"],
      unique: true,
    });
    expect(tabla_evento_entrante().indexes).toEqual([
      { name: "uq_evento_entrante_dedupe_key", columns: ["dedupe_key"], unique: true },
    ]);
  });

  test("el DDL crea los índices únicos y no borra", () => {
    const { statements } = new SchemaDdlBuilder().build_with_warnings(canales_schema_bundle());
    const sql = statements.join("\n");
    expect(sql).toContain("CREATE SCHEMA IF NOT EXISTS \"subject_canales\"");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS \"uq_publicacion_cuenta_external\"");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS \"uq_pedido_externo_cuenta_orden\"");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS \"uq_reserva_canal_dedupe_key\"");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS \"uq_evento_entrante_dedupe_key\"");
    expect(sql.toLowerCase()).not.toContain("drop ");
    expect(canales_schema_bundle().technicalId).toBe(CANALES_TECHNICAL_ID);
  });

  test("direccion y payload crudo se cifran con el helper y no salen en claro", () => {
    const columnas = new Set(TABLA_PEDIDO_EXTERNO.columns.map((column) => column.name));
    for (const campo of CAMPOS_SECRETOS_CANALES) expect(columnas.has(campo)).toBe(true);
    const field = secret_field({
      name: "direccion_enc",
      keyring: create_token_keyring({
        keys: { v1: "material-de-prueba-no-es-secreto" },
        current_key_id: "v1",
      }),
    });
    const cifrado = field.encrypt("Calle Falsa 123");
    expect(cifrado.startsWith("enc:v1:")).toBe(true);
    expect(field.mask(cifrado)).toBe("configurado");
    expect(field.decrypt(cifrado)).toBe("Calle Falsa 123");
  });

  test("publicacion, pedido, reserva y evento rechazan el duplicado", () => {
    const publicaciones: Array<Record<string, unknown>> = [];
    insertar_unico(TABLA_PUBLICACION, publicaciones, {
      id: "a",
      cuenta_id: "c1",
      producto_id: "p1",
      external_id: "MLM1",
      logistica: "me2",
    });
    expect(() =>
      insertar_unico(TABLA_PUBLICACION, publicaciones, {
        id: "b",
        cuenta_id: "c1",
        producto_id: "p2",
        external_id: "MLM1",
        logistica: "flex",
      }),
    ).toThrow(UnicidadCanalError);
    expect(() =>
      insertar_unico(TABLA_PUBLICACION, publicaciones, {
        id: "c",
        cuenta_id: "c1",
        producto_id: "p1",
        external_id: "MLM2",
        logistica: "me2",
      }),
    ).toThrow(UnicidadCanalError);
    expect(publicaciones).toHaveLength(1);

    const pedidos: Array<Record<string, unknown>> = [];
    insertar_unico(TABLA_PEDIDO_EXTERNO, pedidos, {
      id: "o1",
      cuenta_id: "c1",
      external_order_id: "ORD-1",
    });
    expect(() =>
      insertar_unico(TABLA_PEDIDO_EXTERNO, pedidos, {
        id: "o2",
        cuenta_id: "c1",
        external_order_id: "ORD-1",
      }),
    ).toThrow(UnicidadCanalError);

    const reservas: Array<Record<string, unknown>> = [];
    insertar_unico(TABLA_RESERVA_CANAL, reservas, {
      id: "r1",
      dedupe_key: "canal:c1:ORD-1:l1",
      cantidad: 1,
    });
    expect(() =>
      insertar_unico(TABLA_RESERVA_CANAL, reservas, {
        id: "r2",
        dedupe_key: "canal:c1:ORD-1:l1",
        cantidad: 2,
      }),
    ).toThrow(UnicidadCanalError);

    const eventos: Array<Record<string, unknown>> = [];
    const inbox = tabla_evento_entrante();
    insertar_unico(inbox, eventos, {
      id: "e1",
      conector: "mercadolibre",
      dedupe_key: "abc",
      recibido_en: "2026-12-15T00:00:00.000Z",
      estado: "nuevo",
      intentos: 0,
      payload: "cifrado",
    });
    expect(() =>
      insertar_unico(inbox, eventos, {
        id: "e2",
        conector: "mercadolibre",
        dedupe_key: "abc",
        recibido_en: "2026-12-15T00:00:01.000Z",
        estado: "nuevo",
        intentos: 0,
        payload: "otro",
      }),
    ).toThrow(UnicidadCanalError);
  });

  test("permisos de lectura y escritura por recurso", () => {
    expect(PERMISOS_CANALES.some((permiso) => permiso.id === "subject.canales.cuenta-canal.read")).toBe(true);
    expect(PERMISOS_CANALES.some((permiso) => permiso.id === "subject.canales.bitacora-api.write")).toBe(true);
    expect(PERMISOS_CANALES.some((permiso) => permiso.id.includes("credencial"))).toBe(false);
  });
});
