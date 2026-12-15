/**
 * Conector en memoria para la conformance. No habla con ninguna tienda.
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

export type OpcionesConectorFalso = {
  canal?: string;
  client_id?: string;
  redirect_uri?: string;
  /** Host que no debe aparecer: un broker central. */
  broker_prohibido?: string;
};

type PushAplicado = { tipo: "stock" | "precio"; cuenta: string; clave: string };

export class ConectorFalso implements ConectorCanal {
  readonly canal: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly broker_prohibido: string;
  readonly stocks = new Map<string, ItemStock>();
  readonly precios = new Map<string, ItemPrecio>();
  readonly publicaciones = new Map<string, { external_id: string; producto: ProductoNormalizado }>();
  readonly envios: Array<{ cuenta: string; pedido: string; guia?: string }> = [];
  readonly facturas: Array<{ cuenta: string; pedido: string; pdf_ref: string; xml_ref: string }> = [];
  private readonly aplicados: PushAplicado[] = [];
  private jobs = 0;

  constructor(opts: OpcionesConectorFalso = {}) {
    this.canal = opts.canal ?? "mercadolibre";
    this.client_id = opts.client_id ?? "app-cliente-prueba";
    this.redirect_uri = opts.redirect_uri ?? "https://tenant.example/canales/oauth/callback";
    this.broker_prohibido = opts.broker_prohibido ?? "canales.codice-progressio.online";
  }

  capabilities(): CapacidadesConector {
    return {
      multi_account: true,
      variants: true,
      multi_location: false,
      webhooks: true,
      fulfillment_types: ["me2", "flex"],
      invoices: true,
      messages: false,
    };
  }

  async start_oauth(cuenta_id: string): Promise<{ authorize_url: string }> {
    const url = new URL("https://auth.mercadolibre.com.mx/authorization");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.client_id);
    url.searchParams.set("redirect_uri", this.redirect_uri);
    url.searchParams.set("state", `prueba.${cuenta_id}`);
    url.searchParams.set("code_challenge", "pkce-prueba");
    url.searchParams.set("code_challenge_method", "S256");
    return { authorize_url: url.toString() };
  }

  async health(): Promise<{
    token_ok: boolean;
    expira_en: string | null;
    webhooks_ok: boolean;
    rate: number | null;
  }> {
    return {
      token_ok: true,
      expira_en: "2026-12-15T12:00:00.000Z",
      webhooks_ok: true,
      rate: 80,
    };
  }

  async import_listings(cuenta_id: string): Promise<{ job_id: string }> {
    this.jobs += 1;
    return { job_id: `job-${cuenta_id}-${this.jobs}` };
  }

  async push_stock(input: {
    cuenta: string;
    items: ItemStock[];
    idempotency_key?: string;
  }): Promise<ResultadoPush> {
    return this.aplicar("stock", input.cuenta, input.idempotency_key, () => {
      for (const item of input.items) this.stocks.set(`${input.cuenta}:${item.publicacion}`, item);
    });
  }

  async push_price(input: {
    cuenta: string;
    items: ItemPrecio[];
    idempotency_key?: string;
  }): Promise<ResultadoPush> {
    return this.aplicar("precio", input.cuenta, input.idempotency_key, () => {
      for (const item of input.items) this.precios.set(`${input.cuenta}:${item.publicacion}`, item);
    });
  }

  async publish(input: { cuenta: string; producto: ProductoNormalizado }): Promise<{
    ok: boolean;
    external_id: string;
  }> {
    const external_id = `MLM-FAKE-${input.producto.sku}`;
    this.publicaciones.set(`${input.cuenta}:${input.producto.producto_id}`, {
      external_id,
      producto: input.producto,
    });
    return { ok: true, external_id };
  }

  async fetch_order(input: { cuenta: string; external_order_id: string }): Promise<PedidoNormalizado> {
    return {
      external_order_id: input.external_order_id,
      estado_canal: "paid",
      estado: "pagado",
      comprador_min: { nombre: "Ana Pérez", ciudad: "Guadalajara", cp: "44100" },
      moneda: "MXN",
      total: 199,
      logistica: "me2",
      lineas: [
        {
          external_line_id: `${input.external_order_id}-1`,
          sku: "SKU-1",
          cantidad: 1,
          precio: 199,
        },
      ],
    };
  }

  async ship(input: { cuenta: string; pedido: string; guia?: string }): Promise<{ ok: boolean }> {
    this.envios.push(input);
    return { ok: true };
  }

  async invoice(input: {
    cuenta: string;
    pedido: string;
    pdf_ref: string;
    xml_ref: string;
  }): Promise<{ ok: boolean }> {
    this.facturas.push(input);
    return { ok: true };
  }

  private aplicar(
    tipo: PushAplicado["tipo"],
    cuenta: string,
    clave: string | undefined,
    efecto: () => void,
  ): ResultadoPush {
    const id = clave?.trim() || "";
    if (id && this.aplicados.some((row) => row.tipo === tipo && row.cuenta === cuenta && row.clave === id)) {
      return { ok: true, repetido: true };
    }
    efecto();
    if (id) this.aplicados.push({ tipo, cuenta, clave: id });
    return { ok: true, repetido: false };
  }
}
