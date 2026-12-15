/**
 * Suite reutilizable: cualquier conector que la pase cumple el contrato §3.5.
 */
import type { ConectorCanal, PedidoNormalizado } from "./connector-contract.js";

export class ConectorConformanceError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(issues.join("\n"));
    this.name = "ConectorConformanceError";
    this.issues = issues;
  }
}

function pedido_valido(pedido: PedidoNormalizado, external_order_id: string): string | null {
  if (pedido.external_order_id !== external_order_id) return "external_order_id no coincide";
  if (!pedido.comprador_min?.nombre || !pedido.comprador_min.ciudad || !pedido.comprador_min.cp) {
    return "comprador_min incompleto";
  }
  if (!pedido.moneda || !Number.isFinite(pedido.total)) return "total o moneda inválidos";
  if (!Array.isArray(pedido.lineas) || pedido.lineas.length < 1) return "sin líneas";
  for (const linea of pedido.lineas) {
    if (!linea.external_line_id || !Number.isFinite(linea.cantidad) || linea.cantidad <= 0) {
      return "línea inválida";
    }
  }
  return null;
}

/**
 * Corre el contrato contra un conector. Lanza `ConectorConformanceError`
 * con cada fallo; el conector falso del kit la deja vacía.
 */
export async function assert_connector_conformance(
  conector: ConectorCanal,
  opts: { broker_prohibido?: string; cuenta?: string } = {},
): Promise<void> {
  const issues: string[] = [];
  const cuenta = opts.cuenta ?? "cuenta-prueba";
  const broker = (opts.broker_prohibido ?? "canales.codice-progressio.online").toLowerCase();
  const anotar = (condicion: boolean, mensaje: string) => {
    if (!condicion) issues.push(mensaje);
  };

  const caps = await conector.capabilities();
  anotar(typeof caps.multi_account === "boolean", "capabilities.multi_account");
  anotar(typeof caps.variants === "boolean", "capabilities.variants");
  anotar(typeof caps.multi_location === "boolean", "capabilities.multi_location");
  anotar(typeof caps.webhooks === "boolean", "capabilities.webhooks");
  anotar(Array.isArray(caps.fulfillment_types), "capabilities.fulfillment_types");
  anotar(typeof caps.invoices === "boolean", "capabilities.invoices");
  anotar(typeof caps.messages === "boolean", "capabilities.messages");

  const oauth = await conector.start_oauth(cuenta);
  let autoriza: URL | null = null;
  try {
    autoriza = new URL(oauth.authorize_url);
  } catch {
    issues.push("start-oauth no devuelve una URL");
  }
  if (autoriza) {
    anotar(autoriza.protocol === "https:", "start-oauth debe ser https");
    anotar(!autoriza.host.toLowerCase().includes(broker), "start-oauth no pasa por un broker central");
    anotar(Boolean(autoriza.searchParams.get("state")), "start-oauth incluye state");
    anotar(Boolean(autoriza.searchParams.get("client_id")), "start-oauth incluye client_id de la app del cliente");
    anotar(Boolean(autoriza.searchParams.get("redirect_uri")), "start-oauth incluye redirect_uri");
    anotar(Boolean(autoriza.searchParams.get("code_challenge")), "start-oauth incluye PKCE");
  }

  const salud = await conector.health(cuenta);
  anotar(typeof salud.token_ok === "boolean", "health.token_ok");
  anotar(typeof salud.webhooks_ok === "boolean", "health.webhooks_ok");
  anotar(salud.expira_en == null || typeof salud.expira_en === "string", "health.expira_en");
  anotar(salud.rate == null || typeof salud.rate === "number", "health.rate");

  const job = await conector.import_listings(cuenta);
  anotar(Boolean(job.job_id), "import-listings devuelve job_id");

  const stock = await conector.push_stock({
    cuenta,
    items: [{ publicacion: "pub-1", cantidad: 4, version: "v1" }],
    idempotency_key: "stock-prueba-1",
  });
  anotar(stock.ok === true && stock.repetido !== true, "push-stock aplica la primera vez");
  const stock_repetido = await conector.push_stock({
    cuenta,
    items: [{ publicacion: "pub-1", cantidad: 9, version: "v2" }],
    idempotency_key: "stock-prueba-1",
  });
  anotar(stock_repetido.ok === true && stock_repetido.repetido === true, "push-stock es idempotente");

  const precio = await conector.push_price({
    cuenta,
    items: [{ publicacion: "pub-1", precio: 120 }],
    idempotency_key: "precio-prueba-1",
  });
  anotar(precio.ok === true && precio.repetido !== true, "push-price aplica la primera vez");
  const precio_repetido = await conector.push_price({
    cuenta,
    items: [{ publicacion: "pub-1", precio: 1 }],
    idempotency_key: "precio-prueba-1",
  });
  anotar(precio_repetido.repetido === true, "push-price es idempotente");

  const publicado = await conector.publish({
    cuenta,
    producto: {
      producto_id: "p1",
      sku: "SKU-1",
      titulo: "Playera prueba",
      precio: 120,
      cantidad: 4,
      familia: "Prueba",
    },
  });
  anotar(publicado.ok === true && Boolean(publicado.external_id), "publish devuelve external_id");

  const pedido = await conector.fetch_order({ cuenta, external_order_id: "ORD-1" });
  const falla_pedido = pedido_valido(pedido, "ORD-1");
  if (falla_pedido) issues.push(`fetch-order: ${falla_pedido}`);

  const envio = await conector.ship({ cuenta, pedido: "ORD-1", guia: "GUIA-1" });
  anotar(envio.ok === true, "ship");
  const factura = await conector.invoice({
    cuenta,
    pedido: "ORD-1",
    pdf_ref: "pdf-prueba",
    xml_ref: "xml-prueba",
  });
  anotar(factura.ok === true, "invoice");

  if (issues.length) throw new ConectorConformanceError(issues);
}
