import { describe, expect, test } from 'bun:test';
import { assert_http_access, HttpAccessDeniedError, HttpAuthRequiredError } from './auth.ts';
import { normalizar_ean } from './catalogo-ean.ts';
import { consultar_catalogo_por_ean, reportar_observacion_catalogo } from './catalogo-externo.ts';
import extra_routes from './extra-routes.json';
import type { ImperiumStore } from './store.ts';

const ENV = { CATALOGO_BASE_URL: 'http://catalogo.test/', CATALOGO_API_TOKEN: 'tok-tenant' };
const EAN = '7501055363278';

type Llamada = { url: string; headers: Record<string, string>; signal: AbortSignal };

function fetch_que(responde: (llamada: Llamada) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>) {
	const llamadas: Llamada[] = [];
	const impl = async (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => {
		const llamada = { url, ...init };
		llamadas.push(llamada);
		return responde(llamada);
	};
	return { impl, llamadas };
}

const respuesta = (status: number, cuerpo: unknown) => async () => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => cuerpo,
});

describe('normalizar_ean', () => {
	test('acepta EAN-13 y EAN-8 válidos y pasa UPC-A a EAN-13', () => {
		expect(normalizar_ean(` ${EAN} `)).toEqual({ ok: true, ean: EAN });
		expect(normalizar_ean('96385074')).toEqual({ ok: true, ean: '96385074' });
		expect(normalizar_ean('036000291452')).toEqual({ ok: true, ean: '0036000291452' });
	});

	test('rechaza vacío, alfanumérico, longitud y dígito verificador', () => {
		expect(normalizar_ean('')).toEqual({ ok: false, motivo: 'vacio' });
		expect(normalizar_ean('SKU-0001')).toEqual({ ok: false, motivo: 'no_numerico' });
		expect(normalizar_ean('12345')).toEqual({ ok: false, motivo: 'longitud_invalida' });
		expect(normalizar_ean('7501055363279')).toEqual({ ok: false, motivo: 'digito_verificador_invalido' });
	});
});

describe('consultar_catalogo_por_ean', () => {
	test('200: normaliza, manda el token y devuelve solo campos conocidos', async () => {
		const { impl, llamadas } = fetch_que(
			respuesta(200, {
				ean: EAN,
				nombre: ' Refresco cola 600 ml ',
				presentacion: '600 ml',
				unidad_sat: 'h87',
				vertical: 'abarrotes',
				marca: 'Marca X',
				precio_sugerido: 18.5,
				precio_fuente: 'PROFECO QQP',
				precio_fecha: '2026-12-01',
				url_imagen: 'https://img.test/7501055363278.webp',
				fuente_sync: 'off',
				secreto_interno: 'no-debe-salir',
			}),
		);
		const r = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: impl });
		expect(r.status).toBe(200);
		expect(r.body).toEqual({
			encontrado: true,
			producto: {
				ean: EAN,
				nombre: 'Refresco cola 600 ml',
				presentacion: '600 ml',
				unidad_sat: 'H87',
				vertical: 'abarrotes',
				marca: 'Marca X',
				precio_sugerido: 18.5,
				precio_fuente: 'PROFECO QQP',
				precio_fecha: '2026-12-01',
				url_imagen: 'https://img.test/7501055363278.webp',
			},
		});
		expect(llamadas).toHaveLength(1);
		expect(llamadas[0]!.url).toBe(`http://catalogo.test/api/v1/catalogo/barcode/${EAN}`);
		expect(llamadas[0]!.headers.authorization).toBe('Bearer tok-tenant');
		expect(llamadas[0]!.signal).toBeInstanceOf(AbortSignal);
	});

	test('propaga aviso_marketplace solo si el catálogo lo manda', async () => {
		const aviso = 'Precio de referencia de marketplace (Mercado Libre MLM); puede variar respecto al precio de tienda.';
		const { impl } = fetch_que(
			respuesta(200, { nombre: 'Café', precio_sugerido: 129.5, precio_fuente: 'ml_mlm', aviso_marketplace: aviso }),
		);
		const r = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: impl });
		expect(r.body).toMatchObject({ producto: { precio_fuente: 'ml_mlm', aviso_marketplace: aviso } });
		const { impl: sin } = fetch_que(respuesta(200, { nombre: 'Café', aviso_marketplace: null }));
		const r2 = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: sin });
		expect('aviso_marketplace' in (r2.body as { producto: object }).producto).toBe(false);
	});

	test('UPC-A se consulta ya como EAN-13', async () => {
		const { impl, llamadas } = fetch_que(respuesta(404, { error: 'no_encontrado' }));
		await consultar_catalogo_por_ean('036000291452', { env: ENV, fetch: impl });
		expect(llamadas[0]!.url.endsWith('/barcode/0036000291452')).toBe(true);
	});

	test('imagen sin http(s) o de más de 250 caracteres y precio negativo quedan en null', async () => {
		const { impl } = fetch_que(
			respuesta(200, {
				nombre: 'Algo',
				precio_sugerido: -3,
				url_imagen: `https://img.test/${'a'.repeat(250)}`,
			}),
		);
		const r = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: impl });
		expect(r.body).toMatchObject({ encontrado: true, producto: { precio_sugerido: null, url_imagen: null } });
		const { impl: js } = fetch_que(respuesta(200, { nombre: 'Algo', url_imagen: 'javascript:alert(1)' }));
		const r2 = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: js });
		expect(r2.body).toMatchObject({ producto: { url_imagen: null } });
	});

	test('404 del catálogo: 200 con encontrado false', async () => {
		const { impl } = fetch_que(respuesta(404, { error: 'no_encontrado' }));
		const r = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: impl });
		expect(r).toEqual({ status: 200, body: { encontrado: false, motivo: 'no_encontrado' } });
	});

	test('EAN inválido: 400 sin tocar la red', async () => {
		const { impl, llamadas } = fetch_que(respuesta(200, {}));
		const r = await consultar_catalogo_por_ean('7501055363279', { env: ENV, fetch: impl });
		expect(r).toEqual({
			status: 400,
			body: { encontrado: false, error: 'ean_invalido', motivo: 'digito_verificador_invalido' },
		});
		expect(llamadas).toHaveLength(0);
	});

	test('sin CATALOGO_BASE_URL no consulta y no rompe', async () => {
		const { impl, llamadas } = fetch_que(respuesta(200, {}));
		const r = await consultar_catalogo_por_ean(EAN, { env: {}, fetch: impl });
		expect(r).toEqual({ status: 200, body: { encontrado: false, motivo: 'no_configurado' } });
		expect(llamadas).toHaveLength(0);
	});

	test('red caída: encontrado false', async () => {
		const { impl } = fetch_que(async () => {
			throw new TypeError('fetch failed');
		});
		const r = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: impl });
		expect(r).toEqual({ status: 200, body: { encontrado: false, motivo: 'no_disponible' } });
	});

	test('timeout: aborta a tiempo y responde encontrado false', async () => {
		const { impl } = fetch_que(
			({ signal }) =>
				new Promise((_, reject) => {
					signal.addEventListener('abort', () => reject(signal.reason));
				}),
		);
		const inicio = Date.now();
		const r = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: impl, timeout_ms: 20 });
		expect(Date.now() - inicio).toBeLessThan(1_000);
		expect(r).toEqual({ status: 200, body: { encontrado: false, motivo: 'no_disponible' } });
	});

	test('401/500 del catálogo o cuerpo sin nombre: encontrado false', async () => {
		for (const [status, cuerpo] of [
			[401, { error: 'unauthorized' }],
			[500, { error: 'internal_error' }],
			[200, { ean: EAN }],
		] as const) {
			const { impl } = fetch_que(respuesta(status, cuerpo));
			const r = await consultar_catalogo_por_ean(EAN, { env: ENV, fetch: impl });
			expect(r).toEqual({ status: 200, body: { encontrado: false, motivo: 'no_disponible' } });
		}
	});
});

describe('reportar_observacion_catalogo', () => {
	type Envio = { url: string; method: string; headers: Record<string, string>; body: string; signal: AbortSignal };

	function registro(responde: (envio: Envio) => Promise<unknown> = async () => ({ ok: true })) {
		const envios: Envio[] = [];
		const impl = async (url: string, init: Omit<Envio, 'url'>) => {
			const envio = { url, ...init };
			envios.push(envio);
			return responde(envio);
		};
		return { impl, envios };
	}

	const PRODUCTO = {
		_id: '64f0c0ffee0000000000abcd',
		codigo: EAN,
		name: ' Refresco cola 600 ml ',
		description: '600 ml',
		costoVenta: 18.5,
		costoCompraPromedio: 11.2,
		ultimoCostoCompra: 11,
		existencia: 40,
		codigos_proveedor: [{ proveedor: 'prov-1', proveedor_nombre: 'Distribuidora', codigo: 'X-1' }],
		etiquetas: ['bebidas'],
		created_by: 'usuario-1',
	};

	test('EAN válido: POST con el token y solo EAN, nombre, presentación y precio de venta', async () => {
		const { impl, envios } = registro();
		await reportar_observacion_catalogo(PRODUCTO, { env: ENV, fetch: impl });
		expect(envios).toHaveLength(1);
		const envio = envios[0]!;
		expect(envio.url).toBe('http://catalogo.test/api/v1/catalogo/observaciones');
		expect(envio.method).toBe('POST');
		expect(envio.headers.authorization).toBe('Bearer tok-tenant');
		expect(JSON.parse(envio.body)).toEqual({
			ean: EAN,
			nombre: 'Refresco cola 600 ml',
			presentacion: '600 ml',
			precio_mxn: 18.5,
		});
		for (const privado of ['64f0c0ffee', 'Distribuidora', '11.2', 'usuario-1', 'existencia']) {
			expect(envio.body).not.toContain(privado);
		}
	});

	test('UPC-A va como EAN-13 y un precio 0 o inválido no se manda', async () => {
		const { impl, envios } = registro();
		await reportar_observacion_catalogo({ codigo: '036000291452', name: 'X', costoVenta: 0 }, { env: ENV, fetch: impl });
		await reportar_observacion_catalogo({ codigo: EAN, costoVenta: 'abc' }, { env: ENV, fetch: impl });
		expect(envios.map((e) => JSON.parse(e.body))).toEqual([{ ean: '0036000291452', nombre: 'X' }, { ean: EAN }]);
	});

	test('EAN inválido, SKU alfanumérico o sin config: no hace fetch', async () => {
		const { impl, envios } = registro();
		for (const codigo of ['', 'SKU-0001', '7501055363279', undefined]) {
			await reportar_observacion_catalogo({ ...PRODUCTO, codigo }, { env: ENV, fetch: impl });
		}
		await reportar_observacion_catalogo(null, { env: ENV, fetch: impl });
		await reportar_observacion_catalogo(PRODUCTO, { env: {}, fetch: impl });
		await reportar_observacion_catalogo(PRODUCTO, { env: { CATALOGO_BASE_URL: 'http://catalogo.test' }, fetch: impl });
		expect(envios).toHaveLength(0);
	});

	test('error de red, HTTP de error o timeout: no lanza y termina a tiempo', async () => {
		const caido = registro(async () => {
			throw new TypeError('fetch failed');
		});
		await expect(reportar_observacion_catalogo(PRODUCTO, { env: ENV, fetch: caido.impl })).resolves.toBeUndefined();
		const error = registro(async () => ({ ok: false, status: 500 }));
		await expect(reportar_observacion_catalogo(PRODUCTO, { env: ENV, fetch: error.impl })).resolves.toBeUndefined();

		const colgado = registro(
			({ signal }) =>
				new Promise((_, reject) => {
					signal.addEventListener('abort', () => reject(signal.reason));
				}),
		);
		const inicio = Date.now();
		await expect(
			reportar_observacion_catalogo(PRODUCTO, { env: ENV, fetch: colgado.impl, timeout_ms: 20 }),
		).resolves.toBeUndefined();
		expect(Date.now() - inicio).toBeLessThan(1_000);
	});
});

describe('ruta GET /api/products/catalogo-externo/:ean', () => {
	const store = {
		has: () => true,
		loc: (resource: string) => ({ resource }),
		resource_for_model: () => null,
	} as unknown as ImperiumStore;
	const acceso = (perms: Record<string, Record<string, boolean>>) => ({
		has_full_access: false,
		permissions_by_model: perms,
		user_group_names: ['Caja'],
	}) as never;
	const opts = { extra: true, action: 'read_catalogo_externo' };

	test('está declarada como extra de products', () => {
		expect(
			(extra_routes as Array<Record<string, string>>).find((r) => r.action === 'read_catalogo_externo'),
		).toEqual({
			resource: 'products',
			method: 'get',
			path: '/catalogo-externo/:ean',
			action: 'read_catalogo_externo',
		});
	});

	test('sin sesión: 401', async () => {
		await expect(assert_http_access(store, null, 'products', 'GET', opts)).rejects.toBeInstanceOf(
			HttpAuthRequiredError,
		);
	});

	test('con permiso de leer Productos pasa; sin él, 403', async () => {
		const cajero = { _id: 'u1', email: 'caja@empresa.com' };
		await assert_http_access(store, cajero, 'products', 'GET', {
			...opts,
			access: acceso({ Products: { allow_read: true } }),
		});
		await expect(
			assert_http_access(store, cajero, 'products', 'GET', { ...opts, access: acceso({}) }),
		).rejects.toBeInstanceOf(HttpAccessDeniedError);
	});

	test('un usuario externo (sitio público) no entra', async () => {
		await expect(
			assert_http_access(store, { _id: 'c1', type: 'external' }, 'products', 'GET', {
				...opts,
				access: acceso({ Products: { allow_read: true } }),
			}),
		).rejects.toBeInstanceOf(HttpAccessDeniedError);
	});
});
