/**
 * Outbox del hub (plan §3.6): claim por lease, backoff con jitter,
 * reintentos y coalesce por `coalesce_key`. Copia el patrón de
 * `comercial-envio-flow.ts`.
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export const TRABAJO_SALIDA_RESOURCE = 'trabajo-salida';

export const ESTADO_PENDIENTE = 'pendiente';
export const ESTADO_ENVIANDO = 'enviando';
export const ESTADO_ENVIADO = 'enviado';
export const ESTADO_REINTENTO = 'reintento';
export const ESTADO_ERROR = 'error';

export const PRIORIDAD_ALTA = 'alta';
export const PRIORIDAD_NORMAL = 'normal';

export const LEASE_MS = 5 * 60 * 1000;
export const MAX_INTENTOS = 8;

const ABIERTOS = new Set([ESTADO_PENDIENTE, ESTADO_REINTENTO]);

export class CanalesOutboxError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = 'CanalesOutboxError';
		this.status = status;
	}
}

export type TipoTrabajo =
	| 'push_stock'
	| 'push_precio'
	| 'publicar'
	| 'pausar'
	| 'confirmar_envio'
	| 'subir_factura'
	| 'responder';

export type PrioridadTrabajo = typeof PRIORIDAD_ALTA | typeof PRIORIDAD_NORMAL;

export type EncolarTrabajoInput = {
	tipo: TipoTrabajo;
	cuenta_id: string;
	recurso?: string;
	coalesce_key?: string;
	payload: Record<string, unknown>;
	prioridad?: PrioridadTrabajo;
	idempotency_key?: string;
};

export type TrabajoEncolado = {
	row: ImperiumDoc;
	created: boolean;
	coalesced: boolean;
};

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function at_of(now: () => Date): Date {
	const at = now();
	if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
		throw new CanalesOutboxError(400, 'La fecha del trabajo no es válida.');
	}
	return at;
}

/**
 * Espera exponencial con hasta 20 % de jitter. `aleatorio` en [0, 1)
 * permite fijar el jitter en specs (0 = sin jitter).
 */
export function backoff_ms(intentos: number, aleatorio: () => number = Math.random): number {
	const n = Math.max(1, Math.floor(Number(intentos)) || 1);
	const base = Math.min(60_000 * 2 ** (n - 1), 3_600_000);
	const jitter = Math.floor(Math.min(Math.max(aleatorio(), 0), 0.999) * base * 0.2);
	return base + jitter;
}

async function filas(store: ImperiumStore): Promise<ImperiumDoc[]> {
	if (!store.has(TRABAJO_SALIDA_RESOURCE)) return [];
	const { rows } = await store.find_many(TRABAJO_SALIDA_RESOURCE, {
		include_inactive: true,
		take: 5000,
	});
	return rows;
}

function abierto(row: ImperiumDoc): boolean {
	return ABIERTOS.has(String(row.estado ?? ''));
}

function claimable(row: ImperiumDoc, at: Date): 'listo' | 'vencido' | null {
	const estado = String(row.estado ?? '');
	if (estado === ESTADO_PENDIENTE) return 'listo';
	if (estado === ESTADO_REINTENTO) {
		const when = Date.parse(String(row.proximo_intento ?? ''));
		return Number.isFinite(when) && when <= at.getTime() ? 'listo' : null;
	}
	if (estado === ESTADO_ENVIANDO) {
		const until = Date.parse(String(row.lease_hasta ?? ''));
		return Number.isFinite(until) && until < at.getTime() ? 'vencido' : null;
	}
	return null;
}

function por_prioridad(rows: ImperiumDoc[]): ImperiumDoc[] {
	return [...rows].sort((a, b) => {
		const pa = a.prioridad === PRIORIDAD_ALTA ? 0 : 1;
		const pb = b.prioridad === PRIORIDAD_ALTA ? 0 : 1;
		if (pa !== pb) return pa - pb;
		const stamp = String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''));
		if (stamp) return stamp;
		return String(a._id ?? '').localeCompare(String(b._id ?? ''));
	});
}

export async function encolar_trabajo(
	store: ImperiumStore,
	input: EncolarTrabajoInput,
	now: () => Date = () => new Date(),
): Promise<TrabajoEncolado> {
	const cuenta_id = text(input.cuenta_id);
	if (!cuenta_id) throw new CanalesOutboxError(400, 'Debes indicar la cuenta del trabajo.');
	if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
		throw new CanalesOutboxError(400, 'El trabajo no trae un payload.');
	}
	const at = at_of(now);
	const coalesce_key = text(input.coalesce_key);
	const prioridad: PrioridadTrabajo = input.prioridad === PRIORIDAD_ALTA ? PRIORIDAD_ALTA : PRIORIDAD_NORMAL;
	if (coalesce_key) {
		const previo = (await filas(store)).find(
			(row) => abierto(row) && text(row.coalesce_key) === coalesce_key,
		);
		if (previo) {
			const sube = prioridad === PRIORIDAD_ALTA || previo.prioridad === PRIORIDAD_ALTA;
			const row = await store.update(TRABAJO_SALIDA_RESOURCE, String(previo._id), {
				payload: structuredClone(input.payload),
				prioridad: sube ? PRIORIDAD_ALTA : PRIORIDAD_NORMAL,
				recurso: text(input.recurso) || text(previo.recurso),
				idempotency_key: text(input.idempotency_key) || text(previo.idempotency_key) || null,
			});
			if (!row) throw new CanalesOutboxError(404, 'No se encontró el trabajo a fusionar.');
			return { row, created: false, coalesced: true };
		}
	}
	const row = await store.insert(TRABAJO_SALIDA_RESOURCE, {
		tipo: input.tipo,
		cuenta_id,
		recurso: text(input.recurso),
		coalesce_key: coalesce_key || null,
		payload: structuredClone(input.payload),
		prioridad,
		estado: ESTADO_PENDIENTE,
		intentos: 0,
		proximo_intento: null,
		lease_worker: null,
		lease_hasta: null,
		ultimo_error: null,
		idempotency_key: text(input.idempotency_key) || null,
		is_active: true,
		created_at: at.toISOString(),
	});
	return { row, created: true, coalesced: false };
}

export async function claim_trabajos(
	store: ImperiumStore,
	input: { worker_id: string; max: number; ids?: string[] },
	now: () => Date = () => new Date(),
): Promise<ImperiumDoc[]> {
	const worker_id = text(input.worker_id);
	if (!worker_id) throw new CanalesOutboxError(400, 'Debes indicar el trabajador.');
	const max = Math.floor(Number(input.max));
	if (!Number.isFinite(max) || max < 1) {
		throw new CanalesOutboxError(400, 'Debes indicar cuántos trabajos tomar.');
	}
	const at = at_of(now);
	const hasta = new Date(at.getTime() + LEASE_MS).toISOString();
	const permitidos = input.ids ? new Set(input.ids.map((id) => String(id))) : null;
	const candidatos = por_prioridad(await filas(store)).filter(
		(row) => claimable(row, at) && (!permitidos || permitidos.has(String(row._id ?? ''))),
	);
	const tomados: ImperiumDoc[] = [];
	for (const row of candidatos) {
		const id = String(row._id ?? '');
		if (!id) continue;
		const modo = claimable(row, at);
		const intentos = Number(row.intentos ?? 0);
		if (modo === 'vencido' && intentos >= MAX_INTENTOS) {
			await store.update(TRABAJO_SALIDA_RESOURCE, id, {
				estado: ESTADO_ERROR,
				ultimo_error: `lease vencido tras ${intentos} intentos`,
				lease_worker: null,
				lease_hasta: null,
			});
			continue;
		}
		if (tomados.length >= max) continue;
		const claimed = await store.update(TRABAJO_SALIDA_RESOURCE, id, {
			estado: ESTADO_ENVIANDO,
			lease_worker: worker_id,
			lease_hasta: hasta,
			intentos: intentos + 1,
		});
		if (claimed) tomados.push(claimed);
	}
	return tomados;
}

export async function reportar_trabajo(
	store: ImperiumStore,
	id: string,
	input: { worker_id: string; resultado: 'enviado' | 'error'; reintentable?: boolean; mensaje?: string },
	now: () => Date = () => new Date(),
	aleatorio: () => number = () => 0,
): Promise<ImperiumDoc> {
	const worker_id = text(input.worker_id);
	if (!worker_id) throw new CanalesOutboxError(400, 'Debes indicar el trabajador.');
	const at = at_of(now);
	const row = await store.find_id(TRABAJO_SALIDA_RESOURCE, id);
	if (!row) throw new CanalesOutboxError(404, 'No se encontró el trabajo.');
	if (input.resultado === 'enviado') {
		if (row.estado === ESTADO_ENVIADO) return row;
		const saved = await store.update(TRABAJO_SALIDA_RESOURCE, id, {
			estado: ESTADO_ENVIADO,
			lease_worker: null,
			lease_hasta: null,
			ultimo_error: null,
			proximo_intento: null,
			enviado_en: at.toISOString(),
		});
		if (!saved) throw new CanalesOutboxError(404, 'No se encontró el trabajo.');
		return saved;
	}
	if (input.resultado !== 'error') {
		throw new CanalesOutboxError(400, 'El resultado del trabajo no es válido.');
	}
	if (row.estado !== ESTADO_ENVIANDO || text(row.lease_worker) !== worker_id) {
		throw new CanalesOutboxError(409, 'Este error solo se acepta del trabajador que tiene el trabajo en curso.');
	}
	const intentos = Number(row.intentos ?? 0);
	const sigue = input.reintentable === true && intentos < MAX_INTENTOS;
	const saved = await store.update(TRABAJO_SALIDA_RESOURCE, id, {
		estado: sigue ? ESTADO_REINTENTO : ESTADO_ERROR,
		proximo_intento: sigue ? new Date(at.getTime() + backoff_ms(intentos, aleatorio)).toISOString() : null,
		ultimo_error: String(input.mensaje ?? ''),
		lease_worker: null,
		lease_hasta: null,
	});
	if (!saved) throw new CanalesOutboxError(404, 'No se encontró el trabajo.');
	return saved;
}
