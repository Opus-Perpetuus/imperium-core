import { describe, expect, test } from "bun:test";
import { ConectorFalso } from "./connector-fake.js";
import { assert_connector_conformance } from "./connector-conformance.js";
import { OAUTH_CANAL } from "./connector-contract.js";

describe("conformance del conector", () => {
  test("el conector falso pasa la suite y no usa broker", async () => {
    expect(OAUTH_CANAL).toBe("app_por_cliente");
    const falso = new ConectorFalso();
    await assert_connector_conformance(falso);
    expect(falso.stocks.get("cuenta-prueba:pub-1")?.cantidad).toBe(4);
    expect(falso.precios.get("cuenta-prueba:pub-1")?.precio).toBe(120);
    const otra = await falso.push_stock({
      cuenta: "cuenta-prueba",
      items: [{ publicacion: "pub-1", cantidad: 9 }],
      idempotency_key: "stock-prueba-1",
    });
    expect(otra.repetido).toBe(true);
    expect(falso.stocks.get("cuenta-prueba:pub-1")?.cantidad).toBe(4);
  });
});
