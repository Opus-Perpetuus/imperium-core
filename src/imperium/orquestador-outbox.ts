import { backoff_ms, MAX_INTENTOS } from './canales-outbox.ts';
import { debug_error } from './debug-request-log.ts';
import type { ImperiumDoc } from './envelope.ts';
import { FEATURE_MAP_TEST_COLUMN_DDL } from './feature-map-test.ts';

export const ORQUESTADOR_TABLE = 'public.imperium_orquestador_outbox';
export const ORQUESTADOR_LEASE_MS = 60_000;
export const ORQUESTADOR_TIMEOUT_MS = 5_000;
export const RETRY_AFTER_MAX_MS = 3_600_000;
const INTERVALO_MS = 5_000;
const LOTE = 200;
const TENANT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type OrquestadorConfig = { url: string; tenant_slug: string; token: string };

export type CambioDirectorio = {
	active: boolean;
	email: string;
	previous_email: string | null;
};

export type EstadoAviso = 'pendiente' | 'enviando' | 'enviado' | 'reintento' | 'error';

export type AvisoNuevo = CambioDirectorio & { clave: string; tenant_slug: string };

export type AvisoFila = AvisoNuevo & {
	id: string;
	estado: EstadoAviso;
	intentos: number;
	proximo_intento: Date | null;
	lease_hasta: Date | null;
};

export type AvisoCambios = {
	estado: EstadoAviso;
	intentos: number;
	proximo_intento: Date | null;
	lease_hasta: Date | null;
	ultimo_error: string | null;
	enviado_en: Date | null;
};

export type OrquestadorBackend = {
	insertar(aviso: AvisoNuevo): Promise<void>;
	abiertos(limite: number): Promise<AvisoFila[]>;
	actualizar(id: string, desde: EstadoAviso, cambios: AvisoCambios): Promise<boolean>;
};

export function orquestador_config(env: Record<string, string | undefined>): OrquestadorConfig | null {
	const raw_url = String(env.IMPERIUM_ORQUESTADOR_URL ?? '').trim();
	const tenant_slug = String(env.IMPERIUM_ORQUESTADOR_TENANT_SLUG ?? '').trim();
	const token = String(env.IMPERIUM_ORQUESTADOR_SYNC_TOKEN ?? '').trim();
	if (!raw_url || !tenant_slug || !token || !TENANT_SLUG_RE.test(tenant_slug)) return null;
	let url: URL;
	try {
		url = new URL(raw_url);
	} catch {
		return null;
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
	return { url: url.href.replace(/\/+$/, ''), tenant_slug, token };
}

function correo(doc: ImperiumDoc | null | undefined): string {
	return doc ? String(doc.email ?? '').trim().toLowerCase() : '';
}

function activo(doc: ImperiumDoc | null | undefined): boolean {
	return Boolean(doc) && doc!.is_active !== false;
}

export function cambio_directorio(
	antes: ImperiumDoc | null | undefined,
	despues: ImperiumDoc | null | undefined,
): CambioDirectorio | null {
	const previo = activo(antes) ? correo(antes) : '';
	const actual = activo(despues) ? correo(despues) : '';
	if (actual) {
		if (!previo) return { active: true, email: actual, previous_email: null };
		if (previo !== actual) return { active: true, email: actual, previous_email: previo };
		return null;
	}
	return previo ? { active: false, email: previo, previous_email: null } : null;
}

function fecha(value: unknown): Date | null {
	if (value == null || value === '') return null;
	const at = value instanceof Date ? value : new Date(String(value));
	return Number.isNaN(at.getTime()) ? null : at;
}

const backends = new WeakMap<object, OrquestadorBackend>();

export function pg_orquestador_backend(sql: Bun.SQL): OrquestadorBackend {
	const cached = backends.get(sql);
	if (cached) return cached;
	let listo: Promise<void> | null = null;
	const preparar = () => {
		listo ??= (async () => {
			await sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${ORQUESTADOR_TABLE} (
          id BIGSERIAL PRIMARY KEY,
          creado TIMESTAMPTZ NOT NULL DEFAULT now(),
          clave TEXT NOT NULL,
          active BOOLEAN NOT NULL,
          email TEXT NOT NULL,
          previous_email TEXT,
          tenant_slug TEXT NOT NULL,
          estado TEXT NOT NULL DEFAULT 'pendiente',
          intentos INTEGER NOT NULL DEFAULT 0,
          proximo_intento TIMESTAMPTZ,
          lease_hasta TIMESTAMPTZ,
          ultimo_error TEXT,
          enviado_en TIMESTAMPTZ,
          ${FEATURE_MAP_TEST_COLUMN_DDL}
        )
      `);
			await sql.unsafe(`ALTER TABLE ${ORQUESTADOR_TABLE} ADD COLUMN IF NOT EXISTS active BOOLEAN`);
			await sql.unsafe(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'imperium_orquestador_outbox' AND column_name = 'operacion'
          ) THEN
            UPDATE ${ORQUESTADOR_TABLE} SET active = (operacion IS DISTINCT FROM 'delete') WHERE active IS NULL;
            ALTER TABLE ${ORQUESTADOR_TABLE} ALTER COLUMN operacion DROP NOT NULL;
          END IF;
        END $$
      `);
			await sql.unsafe(`ALTER TABLE ${ORQUESTADOR_TABLE} ALTER COLUMN active SET NOT NULL`);
			await sql.unsafe(
				`CREATE INDEX IF NOT EXISTS imperium_orquestador_outbox_abiertos_idx ON ${ORQUESTADOR_TABLE} (estado, id)`,
			);
			await sql.unsafe(
				`DELETE FROM ${ORQUESTADOR_TABLE} WHERE estado = 'enviado' AND enviado_en < now() - interval '30 days'`,
			);
		})().catch((err) => {
			listo = null;
			throw err;
		});
		return listo;
	};
	const backend: OrquestadorBackend = {
		async insertar(aviso) {
			await preparar();
			await sql.unsafe(
				`INSERT INTO ${ORQUESTADOR_TABLE} (clave, active, email, previous_email, tenant_slug) VALUES ($1, $2, $3, $4, $5)`,
				[aviso.clave, aviso.active, aviso.email, aviso.previous_email, aviso.tenant_slug],
			);
		},
		async abiertos(limite) {
			await preparar();
			const rows = (await sql.unsafe(
				`SELECT id::text AS id, clave, active, email, previous_email, tenant_slug, estado, intentos, proximo_intento, lease_hasta
         FROM ${ORQUESTADOR_TABLE}
         WHERE estado IN ('pendiente', 'reintento', 'enviando')
         ORDER BY id
         LIMIT $1`,
				[limite],
			)) as Array<Record<string, unknown>>;
			return rows.map((row) => ({
				id: String(row.id),
				clave: String(row.clave),
				active: row.active !== false,
				email: String(row.email),
				previous_email: row.previous_email == null ? null : String(row.previous_email),
				tenant_slug: String(row.tenant_slug),
				estado: String(row.estado) as EstadoAviso,
				intentos: Number(row.intentos ?? 0),
				proximo_intento: fecha(row.proximo_intento),
				lease_hasta: fecha(row.lease_hasta),
			}));
		},
		async actualizar(id, desde, cambios) {
			const iso = (at: Date | null) => (at ? at.toISOString() : null);
			const rows = await sql.unsafe(
				`UPDATE ${ORQUESTADOR_TABLE}
         SET estado = $1, intentos = $2, proximo_intento = $3, lease_hasta = $4, ultimo_error = $5, enviado_en = $6
         WHERE id = $7 AND estado = $8
         RETURNING id`,
				[
					cambios.estado,
					cambios.intentos,
					iso(cambios.proximo_intento),
					iso(cambios.lease_hasta),
					cambios.ultimo_error,
					iso(cambios.enviado_en),
					id,
					desde,
				],
			);
			return rows.length > 0;
		},
	};
	backends.set(sql, backend);
	return backend;
}

export async function encolar_aviso_usuario(
	backend: OrquestadorBackend | (() => OrquestadorBackend),
	resource: string,
	antes: ImperiumDoc | null | undefined,
	despues: ImperiumDoc | null | undefined,
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	if (resource !== 'user' && resource !== 'usuario') return;
	const config = orquestador_config(env);
	if (!config) return;
	const cambio = cambio_directorio(antes, despues);
	const clave = String(despues?._id ?? antes?._id ?? '');
	if (!cambio || !clave) return;
	try {
		const destino = typeof backend === 'function' ? backend() : backend;
		await destino.insertar({
			clave,
			active: cambio.active,
			email: cambio.email,
			previous_email: cambio.previous_email,
			tenant_slug: config.tenant_slug,
		});
	} catch (err) {
		debug_error(`orquestador: aviso de usuario sin encolar (${String((err as Error)?.message ?? err).slice(0, 200)})`);
	}
}

type Resultado = { ok: true } | { ok: false; reintentable: boolean; mensaje: string; espera_ms?: number | null };

type DirectorySyncEvent = { tenant_id: string; email: string; active: boolean; previous_email?: string };

export function retry_after_ms(valor: string | null, ahora: Date): number | null {
	const raw = String(valor ?? '').trim();
	if (!raw) return null;
	const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - ahora.getTime();
	if (!Number.isFinite(ms)) return null;
	return Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS);
}

export function clasificar_status(status: number): Resultado {
	if (status >= 200 && status < 300) return { ok: true };
	const reintentable = status >= 500 || status === 408 || status === 429;
	return { ok: false, reintentable, mensaje: `HTTP ${status}` };
}

export type ProcesarOpciones = {
	fetch?: typeof fetch;
	now?: () => Date;
	aleatorio?: () => number;
	timeout_ms?: number;
};

async function enviar(
	config: OrquestadorConfig,
	fila: AvisoFila,
	opts: ProcesarOpciones,
): Promise<Resultado> {
	const body: DirectorySyncEvent = { tenant_id: fila.tenant_slug, email: fila.email, active: fila.active };
	if (fila.active && fila.previous_email) body.previous_email = fila.previous_email;
	try {
		const res = await (opts.fetch ?? fetch)(`${config.url}/internal/directory/sync`, {
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${config.token}`,
				'Content-Type': 'application/json',
				'Idempotency-Key': `${fila.tenant_slug}:${fila.clave}:${fila.id}`,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(opts.timeout_ms ?? ORQUESTADOR_TIMEOUT_MS),
		});
		await res.arrayBuffer().catch(() => undefined);
		const resultado = clasificar_status(res.status);
		if (!resultado.ok && resultado.reintentable) {
			resultado.espera_ms = retry_after_ms(res.headers.get('retry-after'), (opts.now ?? (() => new Date()))());
		}
		return resultado;
	} catch (err) {
		return { ok: false, reintentable: true, mensaje: `red: ${(err as Error)?.name ?? 'Error'}` };
	}
}

const LIBRE: Omit<AvisoCambios, 'estado' | 'intentos'> = {
	proximo_intento: null,
	lease_hasta: null,
	ultimo_error: null,
	enviado_en: null,
};

async function atender(
	backend: OrquestadorBackend,
	config: OrquestadorConfig,
	fila: AvisoFila,
	opts: ProcesarOpciones,
): Promise<'terminado' | 'espera'> {
	const now = opts.now ?? (() => new Date());
	const at = now();
	const vencido = fila.estado === 'enviando' && (fila.lease_hasta?.getTime() ?? 0) < at.getTime();
	const lista =
		fila.estado === 'pendiente' ||
		(fila.estado === 'reintento' && (fila.proximo_intento?.getTime() ?? 0) <= at.getTime()) ||
		vencido;
	if (!lista) return 'espera';
	if (vencido && fila.intentos >= MAX_INTENTOS) {
		await backend.actualizar(fila.id, 'enviando', {
			...LIBRE,
			estado: 'error',
			intentos: fila.intentos,
			ultimo_error: `lease vencido tras ${fila.intentos} intentos`,
		});
		return 'terminado';
	}
	const intentos = fila.intentos + 1;
	const tomada = await backend.actualizar(fila.id, fila.estado, {
		...LIBRE,
		estado: 'enviando',
		intentos,
		lease_hasta: new Date(at.getTime() + ORQUESTADOR_LEASE_MS),
	});
	if (!tomada) return 'espera';
	const resultado = await enviar(config, fila, opts);
	if (resultado.ok) {
		await backend.actualizar(fila.id, 'enviando', { ...LIBRE, estado: 'enviado', intentos, enviado_en: now() });
		return 'terminado';
	}
	const sigue = resultado.reintentable && intentos < MAX_INTENTOS;
	await backend.actualizar(fila.id, 'enviando', {
		...LIBRE,
		estado: sigue ? 'reintento' : 'error',
		intentos,
		proximo_intento: sigue
			? new Date(now().getTime() + (resultado.espera_ms ?? backoff_ms(intentos, opts.aleatorio)))
			: null,
		ultimo_error: resultado.mensaje,
	});
	return sigue ? 'espera' : 'terminado';
}

export async function procesar_avisos(
	backend: OrquestadorBackend,
	config: OrquestadorConfig,
	opts: ProcesarOpciones = {},
): Promise<void> {
	const bloqueadas = new Set<string>();
	for (const fila of await backend.abiertos(LOTE)) {
		if (bloqueadas.has(fila.clave)) continue;
		if ((await atender(backend, config, fila, opts)) === 'espera') bloqueadas.add(fila.clave);
	}
}

export function start_orquestador_sync(
	sql: Bun.SQL,
	env: Record<string, string | undefined> = process.env,
): (() => void) | null {
	const config = orquestador_config(env);
	if (!config) return null;
	const backend = pg_orquestador_backend(sql);
	let corriendo = false;
	const tick = async () => {
		if (corriendo) return;
		corriendo = true;
		try {
			await procesar_avisos(backend, config);
		} catch (err) {
			debug_error(`orquestador: cola sin procesar (${String((err as Error)?.message ?? err).slice(0, 200)})`);
		} finally {
			corriendo = false;
		}
	};
	const timer = setInterval(() => void tick(), INTERVALO_MS);
	timer.unref?.();
	void tick();
	return () => clearInterval(timer);
}
