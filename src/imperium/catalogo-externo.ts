import { normalizar_ean, type ProductoCatalogo } from './catalogo-ean.ts';

// Corto a propósito: el alta y el POS no esperan al catálogo; si tarda, se sigue a mano.
export const CATALOGO_TIMEOUT_MS = 2_500;

const URL_IMAGEN_MAX = 250;

export type ConsultaCatalogo = {
	status: number;
	body:
		| { encontrado: true; producto: ProductoCatalogo }
		| { encontrado: false; motivo: string; error?: string };
};

type CatalogoFetch = (
	input: string,
	init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const texto = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const texto_o_null = (v: unknown) => texto(v) || null;

function url_imagen(v: unknown): string | null {
	const url = texto(v);
	if (!url || url.length > URL_IMAGEN_MAX || !/^https?:\/\//i.test(url)) return null;
	return url;
}

// Solo campos conocidos y tipados: el catálogo es otro servicio, no se reenvía su cuerpo.
function producto_de(payload: unknown, ean: string): ProductoCatalogo | null {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
	const p = payload as Record<string, unknown>;
	const nombre = texto(p.nombre);
	if (!nombre) return null;
	const precio = typeof p.precio_sugerido === 'number' ? p.precio_sugerido : NaN;
	return {
		ean,
		nombre,
		presentacion: texto(p.presentacion),
		unidad_sat: texto(p.unidad_sat).toUpperCase(),
		vertical: texto(p.vertical),
		marca: texto(p.marca),
		precio_sugerido: Number.isFinite(precio) && precio >= 0 ? precio : null,
		precio_fuente: texto_o_null(p.precio_fuente),
		precio_fecha: texto_o_null(p.precio_fecha),
		url_imagen: url_imagen(p.url_imagen),
	};
}

const sin_resultado = (motivo: string): ConsultaCatalogo => ({
	status: 200,
	body: { encontrado: false, motivo },
});

export async function consultar_catalogo_por_ean(
	entrada: string,
	deps: {
		env?: Record<string, string | undefined>;
		fetch?: CatalogoFetch;
		timeout_ms?: number;
	} = {},
): Promise<ConsultaCatalogo> {
	const normalizado = normalizar_ean(entrada);
	if (!normalizado.ok) {
		return {
			status: 400,
			body: { encontrado: false, error: 'ean_invalido', motivo: normalizado.motivo },
		};
	}
	const env = deps.env ?? process.env;
	const base = texto(env.CATALOGO_BASE_URL).replace(/\/+$/, '');
	if (!/^https?:\/\//i.test(base)) return sin_resultado('no_configurado');
	const headers: Record<string, string> = { accept: 'application/json' };
	const token = texto(env.CATALOGO_API_TOKEN);
	if (token) headers.authorization = `Bearer ${token}`;
	const fetch_impl: CatalogoFetch = deps.fetch ?? fetch;
	try {
		const upstream = await fetch_impl(`${base}/api/v1/catalogo/barcode/${normalizado.ean}`, {
			headers,
			signal: AbortSignal.timeout(deps.timeout_ms ?? CATALOGO_TIMEOUT_MS),
		});
		if (upstream.status === 404) return sin_resultado('no_encontrado');
		if (!upstream.ok) return sin_resultado('no_disponible');
		const producto = producto_de(await upstream.json().catch(() => null), normalizado.ean);
		if (!producto) return sin_resultado('no_disponible');
		return { status: 200, body: { encontrado: true, producto } };
	} catch {
		return sin_resultado('no_disponible');
	}
}
