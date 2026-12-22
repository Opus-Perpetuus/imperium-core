import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { MAX_INTENTOS } from './canales-outbox.ts';
import type { ImperiumDoc } from './envelope.ts';
import {
	type AvisoCambios,
	type AvisoFila,
	type AvisoNuevo,
	type OrquestadorBackend,
	type OrquestadorConfig,
	cambio_directorio,
	encolar_aviso_usuario,
	orquestador_config,
	pg_orquestador_backend,
	procesar_avisos,
	retry_after_ms,
} from './orquestador-outbox.ts';
import { ImperiumStore, load_catalog_path } from './store.ts';

const USER_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const VARS = ['IMPERIUM_ORQUESTADOR_URL', 'IMPERIUM_ORQUESTADOR_TENANT_SLUG', 'IMPERIUM_ORQUESTADOR_SYNC_TOKEN'];
const TOKEN = 'token-de-prueba';
const SECRETOS = ['password', '$argon2', 'pin_hash', 'reset_password_token_hash', 'hash-secreto', TOKEN];

type Peticion = {
	method: string;
	path: string;
	auth: string | null;
	ctype: string | null;
	idem: string | null;
	body: Record<string, unknown>;
	raw: string;
};
type Respuesta = number | { status: number; headers: Record<string, string> };

let peticiones: Peticion[] = [];
let respuestas: Respuesta[] = [];
let demora_ms = 0;
let server: ReturnType<typeof Bun.serve>;
let base = '';

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			const raw = await req.text();
			peticiones.push({
				method: req.method,
				path: new URL(req.url).pathname,
				auth: req.headers.get('authorization'),
				ctype: req.headers.get('content-type'),
				idem: req.headers.get('idempotency-key'),
				body: raw ? JSON.parse(raw) : {},
				raw,
			});
			if (demora_ms) await Bun.sleep(demora_ms);
			const r = respuestas.shift() ?? 200;
			const { status, headers } = typeof r === 'number' ? { status: r, headers: {} } : r;
			return Response.json({ ok: status < 300 }, { status, headers });
		},
	});
	base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

beforeEach(() => {
	peticiones = [];
	respuestas = [];
	demora_ms = 0;
});

afterEach(() => {
	for (const name of VARS) delete process.env[name];
});

function env(url = base): Record<string, string> {
	return {
		IMPERIUM_ORQUESTADOR_URL: url,
		IMPERIUM_ORQUESTADOR_TENANT_SLUG: 'alfa',
		IMPERIUM_ORQUESTADOR_SYNC_TOKEN: TOKEN,
	};
}

function config(url = base): OrquestadorConfig {
	return orquestador_config(env(url))!;
}

type FilaMemoria = AvisoFila & { ultimo_error: string | null; enviado_en: Date | null };

function memoria(): OrquestadorBackend & { filas: FilaMemoria[] } {
	const filas: FilaMemoria[] = [];
	let seq = 0;
	return {
		filas,
		async insertar(aviso: AvisoNuevo) {
			filas.push({
				...aviso,
				id: String(++seq),
				estado: 'pendiente',
				intentos: 0,
				proximo_intento: null,
				lease_hasta: null,
				ultimo_error: null,
				enviado_en: null,
			});
		},
		async abiertos(limite: number) {
			return filas
				.filter((f) => f.estado === 'pendiente' || f.estado === 'reintento' || f.estado === 'enviando')
				.slice(0, limite)
				.map((f) => ({ ...f }));
		},
		async actualizar(id: string, desde, cambios: AvisoCambios) {
			const fila = filas.find((f) => f.id === id);
			if (!fila || fila.estado !== desde) return false;
			Object.assign(fila, cambios);
			return true;
		},
	};
}

function usuario(extra: ImperiumDoc = {}): ImperiumDoc {
	return {
		_id: USER_ID,
		name: 'Ana',
		email: 'Ana@Ejemplo.mx ',
		password: '$argon2id$v=19$hash-secreto',
		pin_hash: 'hash-secreto',
		reset_password_token_hash: 'hash-secreto',
		is_active: true,
		...extra,
	};
}

function sin_secretos(texto: string) {
	for (const s of SECRETOS) expect(texto).not.toContain(s);
}

describe('configuración', () => {
	test('sin variables, URL inválida o slug inválido: no-op', () => {
		expect(orquestador_config({})).toBeNull();
		expect(orquestador_config({ ...env(), IMPERIUM_ORQUESTADOR_SYNC_TOKEN: '  ' })).toBeNull();
		expect(orquestador_config({ ...env(), IMPERIUM_ORQUESTADOR_URL: 'ftp://x' })).toBeNull();
		expect(orquestador_config({ ...env(), IMPERIUM_ORQUESTADOR_URL: 'no es url' })).toBeNull();
		expect(orquestador_config({ ...env(), IMPERIUM_ORQUESTADOR_TENANT_SLUG: 'Alfa_1' })).toBeNull();
		expect(orquestador_config({ ...env('http://orquestador:3200/') })).toEqual({
			url: 'http://orquestador:3200',
			tenant_slug: 'alfa',
			token: TOKEN,
		});
	});
});

describe('cambio_directorio', () => {
	test('alta, cambio de correo, baja, reactivación y ediciones sin aviso', () => {
		const ana = usuario();
		expect(cambio_directorio(null, ana)).toEqual({ active: true, email: 'ana@ejemplo.mx', previous_email: null });
		expect(cambio_directorio(ana, { ...ana, email: 'nuevo@ejemplo.mx' })).toEqual({
			active: true,
			email: 'nuevo@ejemplo.mx',
			previous_email: 'ana@ejemplo.mx',
		});
		expect(cambio_directorio(ana, { ...ana, is_active: false })).toEqual({
			active: false,
			email: 'ana@ejemplo.mx',
			previous_email: null,
		});
		expect(cambio_directorio({ ...ana, is_active: false }, ana)?.active).toBe(true);
		expect(cambio_directorio(ana, { ...ana, email: '' })).toEqual({ active: false, email: 'ana@ejemplo.mx', previous_email: null });
		expect(cambio_directorio(ana, { ...ana, name: 'Ana María', email: 'ana@ejemplo.mx' })).toBeNull();
		expect(cambio_directorio({ ...ana, is_active: false }, { ...ana, is_active: false, email: 'x@y.mx' })).toBeNull();
		expect(cambio_directorio(null, { ...ana, email: '' })).toBeNull();
		expect(cambio_directorio(null, { ...ana, is_active: false })).toBeNull();
	});
});

type Consulta = { sql: string; params: unknown[] };

function store_falso(opts: { despues: ImperiumDoc; antes?: ImperiumDoc; falla_outbox?: boolean }) {
	const consultas: Consulta[] = [];
	const sql = {
		unsafe: async (query: string, params: unknown[] = []) => {
			consultas.push({ sql: query, params });
			if (query.includes('imperium_orquestador_outbox')) {
				if (opts.falla_outbox) throw new Error('relation does not exist');
				return [];
			}
			const { _id, ...resto } = opts.despues;
			return [{ id: _id, ...resto, payload: { ...resto } }];
		},
	};
	const store = new ImperiumStore(sql as unknown as Bun.SQL, load_catalog_path());
	store.set_installed_subjects(['subject-configuracion', 'subject-configuraciones-de-vista', 'subject-planeacion']);
	const store_any = store as unknown as {
		find_id: ImperiumStore['find_id'];
		assert_unique_business_keys: ImperiumStore['assert_unique_business_keys'];
	};
	store_any.find_id = async () => (opts.antes ? { ...opts.antes } : null);
	store_any.assert_unique_business_keys = async () => undefined;
	const outbox = () =>
		consultas.filter((c) => c.sql.includes('INSERT INTO public.imperium_orquestador_outbox'));
	return { store, consultas, outbox };
}

describe('hook en el store (SQL falso, sin Postgres)', () => {
	test('alta de usuario activo encola active=true con email y tenant, sin secretos', async () => {
		Object.assign(process.env, env());
		const { store, outbox } = store_falso({ despues: usuario() });
		const created = await store.insert('user', usuario());
		expect(String(created._id)).toBe(USER_ID);
		expect(outbox()).toHaveLength(1);
		expect(outbox()[0]!.params).toEqual([USER_ID, true, 'ana@ejemplo.mx', null, 'alfa']);
		sin_secretos(JSON.stringify(outbox()[0]));
		expect(peticiones).toHaveLength(0);
	});

	test('cambio de correo, baja (remove), reactivación y edición neutra', async () => {
		Object.assign(process.env, env());
		const ana = usuario();

		const correo = store_falso({ antes: ana, despues: { ...ana, email: 'nuevo@ejemplo.mx' } });
		await correo.store.update('user', USER_ID, { email: 'nuevo@ejemplo.mx' });
		expect(correo.outbox()[0]!.params).toEqual([USER_ID, true, 'nuevo@ejemplo.mx', 'ana@ejemplo.mx', 'alfa']);

		const baja = store_falso({ antes: ana, despues: { ...ana, is_active: false } });
		await baja.store.remove('user', USER_ID);
		expect(baja.outbox()[0]!.params).toEqual([USER_ID, false, 'ana@ejemplo.mx', null, 'alfa']);

		const alta = store_falso({ antes: { ...ana, is_active: false }, despues: ana });
		await alta.store.update('usuario', USER_ID, { is_active: true });
		expect(alta.outbox()[0]!.params).toEqual([USER_ID, true, 'ana@ejemplo.mx', null, 'alfa']);

		const neutra = store_falso({ antes: ana, despues: { ...ana, name: 'Ana María' } });
		await neutra.store.update('user', USER_ID, { name: 'Ana María' });
		expect(neutra.outbox()).toHaveLength(0);

		const otro = store_falso({ antes: ana, despues: { ...ana, is_active: false } });
		await otro.store.update('products', USER_ID, { is_active: false }).catch(() => null);
		expect(otro.outbox()).toHaveLength(0);
	});

	test('sin configuración: nada se encola ni se crea la tabla y el CRUD responde', async () => {
		const { store, consultas } = store_falso({ despues: usuario() });
		const created = await store.insert('user', usuario());
		expect(String(created._id)).toBe(USER_ID);
		expect(consultas.some((c) => c.sql.includes('imperium_orquestador_outbox'))).toBe(false);
		expect(peticiones).toHaveLength(0);
	});

	test('si encolar falla, la operación del usuario no falla', async () => {
		Object.assign(process.env, env());
		const { store } = store_falso({ antes: usuario(), despues: usuario({ is_active: false }), falla_outbox: true });
		const saved = await store.remove('user', USER_ID);
		expect(saved?.is_active).toBe(false);
	});

	test('orquestador caído o lento: el CRUD no hace HTTP y responde enseguida', async () => {
		demora_ms = 3_000;
		Object.assign(process.env, env());
		const { store, outbox } = store_falso({ despues: usuario() });
		const t0 = performance.now();
		await store.insert('user', usuario());
		expect(performance.now() - t0).toBeLessThan(1_000);
		expect(outbox()).toHaveLength(1);
		expect(peticiones).toHaveLength(0);
		Object.assign(process.env, env('http://127.0.0.1:1'));
		const caido = store_falso({ despues: usuario() });
		await caido.store.insert('user', usuario());
		expect(caido.outbox()).toHaveLength(1);
	});
});

describe('worker', () => {
	test('PUT /internal/directory/sync con cuerpo B1 exacto, Bearer e Idempotency-Key', async () => {
		const backend = memoria();
		const ana = usuario();
		const nuevo = { ...ana, email: 'nuevo@ejemplo.mx' };
		await encolar_aviso_usuario(backend, 'user', null, ana, env());
		await encolar_aviso_usuario(backend, 'user', ana, nuevo, env());
		await encolar_aviso_usuario(backend, 'user', nuevo, { ...nuevo, is_active: false }, env());
		await encolar_aviso_usuario(backend, 'user', { ...nuevo, is_active: false }, nuevo, env());
		await procesar_avisos(backend, config());
		expect(peticiones).toHaveLength(4);
		for (const p of peticiones) {
			expect(p.method).toBe('PUT');
			expect(p.path).toBe('/internal/directory/sync');
			expect(p.auth).toBe(`Bearer ${TOKEN}`);
			expect(p.ctype).toStartWith('application/json');
			expect(p.raw).not.toContain('tenant_slug');
			sin_secretos(p.raw);
		}
		expect(peticiones.map((p) => p.idem)).toEqual([
			`alfa:${USER_ID}:1`,
			`alfa:${USER_ID}:2`,
			`alfa:${USER_ID}:3`,
			`alfa:${USER_ID}:4`,
		]);
		expect(peticiones.map((p) => p.body)).toEqual([
			{ tenant_id: 'alfa', email: 'ana@ejemplo.mx', active: true },
			{ tenant_id: 'alfa', email: 'nuevo@ejemplo.mx', active: true, previous_email: 'ana@ejemplo.mx' },
			{ tenant_id: 'alfa', email: 'nuevo@ejemplo.mx', active: false },
			{ tenant_id: 'alfa', email: 'nuevo@ejemplo.mx', active: true },
		]);
		expect(peticiones.map((p) => Object.keys(p.body).sort())).toEqual([
			['active', 'email', 'tenant_id'],
			['active', 'email', 'previous_email', 'tenant_id'],
			['active', 'email', 'tenant_id'],
			['active', 'email', 'tenant_id'],
		]);
		for (const f of backend.filas) sin_secretos(JSON.stringify(f));
		expect(backend.filas.map((f) => f.estado)).toEqual(['enviado', 'enviado', 'enviado', 'enviado']);
	});

	test('previous_email nunca viaja con active=false', async () => {
		const backend = memoria();
		await backend.insertar({ clave: USER_ID, active: false, email: 'ana@ejemplo.mx', previous_email: 'x@y.mx', tenant_slug: 'alfa' });
		await procesar_avisos(backend, config());
		expect(peticiones[0]!.body).toEqual({ tenant_id: 'alfa', email: 'ana@ejemplo.mx', active: false });
	});

	test('Retry-After en segundos o fecha HTTP, acotado a 1 h; sin cabecera usa backoff', async () => {
		const at = new Date('2026-12-21T10:00:00Z');
		const opts = { now: () => at, aleatorio: () => 0 };
		const casos: Array<[Respuesta, number | null]> = [
			[{ status: 429, headers: { 'Retry-After': '120' } }, 120_000],
			[{ status: 503, headers: { 'Retry-After': new Date(at.getTime() + 300_000).toUTCString() } }, 300_000],
			[{ status: 429, headers: { 'Retry-After': '999999' } }, 3_600_000],
			[{ status: 503, headers: { 'Retry-After': 'mañana' } }, 60_000],
			[429, 60_000],
			[{ status: 400, headers: { 'Retry-After': '120' } }, null],
		];
		for (const [respuesta, espera] of casos) {
			const backend = memoria();
			await encolar_aviso_usuario(backend, 'user', null, usuario(), env());
			respuestas = [respuesta];
			await procesar_avisos(backend, config(), opts);
			const fila = backend.filas[0]!;
			if (espera == null) {
				expect(fila.estado).toBe('error');
				expect(fila.proximo_intento).toBeNull();
			} else {
				expect(fila.estado).toBe('reintento');
				expect(fila.proximo_intento!.getTime() - at.getTime()).toBe(espera);
			}
		}
		expect(retry_after_ms(null, at)).toBeNull();
		expect(retry_after_ms('0', at)).toBe(0);
		expect(retry_after_ms(new Date(at.getTime() - 5_000).toUTCString(), at)).toBe(0);
	});

	test('5xx reintenta con backoff y después se envía; el orden por usuario se respeta', async () => {
		const backend = memoria();
		const ana = usuario();
		await encolar_aviso_usuario(backend, 'user', null, ana, env());
		await encolar_aviso_usuario(backend, 'user', ana, { ...ana, is_active: false }, env());
		await encolar_aviso_usuario(backend, 'user', null, usuario({ _id: 'b'.repeat(24), email: 'beto@ejemplo.mx' }), env());
		respuestas = [503];
		let at = new Date('2026-12-21T10:00:00Z');
		const opts = { now: () => at, aleatorio: () => 0 };
		await procesar_avisos(backend, config(), opts);
		expect(peticiones.map((p) => [p.body.active, p.body.email])).toEqual([
			[true, 'ana@ejemplo.mx'],
			[true, 'beto@ejemplo.mx'],
		]);
		expect(backend.filas[0]!.estado).toBe('reintento');
		expect(backend.filas[0]!.ultimo_error).toBe('HTTP 503');
		expect(backend.filas[1]!.estado).toBe('pendiente');

		await procesar_avisos(backend, config(), opts);
		expect(peticiones).toHaveLength(2);

		at = new Date(at.getTime() + 61_000);
		await procesar_avisos(backend, config(), opts);
		expect(peticiones.slice(2).map((p) => [p.body.active, p.body.email])).toEqual([
			[true, 'ana@ejemplo.mx'],
			[false, 'ana@ejemplo.mx'],
		]);
		expect(backend.filas.map((f) => f.estado)).toEqual(['enviado', 'enviado', 'enviado']);
	});

	test('error de red y timeout se reintentan', async () => {
		const backend = memoria();
		await encolar_aviso_usuario(backend, 'user', null, usuario(), env());
		await procesar_avisos(backend, config('http://127.0.0.1:1'));
		expect(backend.filas[0]!.estado).toBe('reintento');
		expect(backend.filas[0]!.ultimo_error).toStartWith('red: ');

		const lento = memoria();
		demora_ms = 500;
		await encolar_aviso_usuario(lento, 'user', null, usuario(), env());
		await procesar_avisos(lento, config(), { timeout_ms: 50 });
		expect(lento.filas[0]!.estado).toBe('reintento');
		expect(lento.filas[0]!.ultimo_error).toBe('red: TimeoutError');
	});

	test('4xx no reintentable queda en error y libera al siguiente del usuario', async () => {
		const backend = memoria();
		const ana = usuario();
		await encolar_aviso_usuario(backend, 'user', null, ana, env());
		await encolar_aviso_usuario(backend, 'user', ana, { ...ana, is_active: false }, env());
		respuestas = [400, 401];
		await procesar_avisos(backend, config());
		expect(backend.filas.map((f) => [f.estado, f.intentos, f.ultimo_error])).toEqual([
			['error', 1, 'HTTP 400'],
			['error', 1, 'HTTP 401'],
		]);
		await procesar_avisos(backend, config());
		expect(peticiones).toHaveLength(2);
	});

	test('tras MAX_INTENTOS fallos transitorios queda en error', async () => {
		const backend = memoria();
		await encolar_aviso_usuario(backend, 'user', null, usuario(), env());
		respuestas = Array(MAX_INTENTOS).fill(500);
		let at = new Date('2026-12-21T10:00:00Z');
		for (let i = 0; i < MAX_INTENTOS; i++) {
			await procesar_avisos(backend, config(), { now: () => at, aleatorio: () => 0 });
			at = new Date(at.getTime() + 2 * 3_600_000);
		}
		expect(backend.filas[0]!.estado).toBe('error');
		expect(backend.filas[0]!.intentos).toBe(MAX_INTENTOS);
		expect(peticiones).toHaveLength(MAX_INTENTOS);
	});
});

describe('tabla del outbox (SQL falso)', () => {
	test('migra idempotente desde la columna operacion y lee active', async () => {
		const consultas: string[] = [];
		const sql = {
			unsafe: async (query: string) => {
				consultas.push(query);
				if (query.includes('SELECT id::text')) {
					return [
						{ id: '1', clave: USER_ID, active: false, email: 'a@b.mx', previous_email: null, tenant_slug: 'alfa', estado: 'pendiente', intentos: 0 },
						{ id: '2', clave: USER_ID, active: true, email: 'a@b.mx', previous_email: null, tenant_slug: 'alfa', estado: 'pendiente', intentos: 0 },
					];
				}
				return [];
			},
		};
		const backend = pg_orquestador_backend(sql as unknown as Bun.SQL);
		const filas = await backend.abiertos(10);
		expect(filas.map((f) => f.active)).toEqual([false, true]);
		const ddl = consultas.join('\n');
		expect(ddl).toContain('active BOOLEAN NOT NULL');
		expect(ddl).not.toMatch(/operacion TEXT/);
		expect(ddl).toContain('ADD COLUMN IF NOT EXISTS active BOOLEAN');
		expect(ddl).toContain("SET active = (operacion IS DISTINCT FROM 'delete') WHERE active IS NULL");
		expect(ddl).toContain('ALTER COLUMN operacion DROP NOT NULL');
		await backend.insertar({ clave: USER_ID, active: false, email: 'a@b.mx', previous_email: null, tenant_slug: 'alfa' });
		expect(consultas.at(-1)).toContain('(clave, active, email, previous_email, tenant_slug)');
		expect(consultas.filter((q) => q.includes('CREATE TABLE'))).toHaveLength(1);
	});
});
