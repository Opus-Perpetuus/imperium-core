import { FEATURE_MAP_TEST_SET_LOCAL, feature_map_test_inserts, in_feature_map_test } from './feature-map-test.ts';

const DEFAULT_QUERY_TIMEOUT_MS = 30_000;

export function query_timeout_ms(override?: number): number {
	if (override != null && Number.isFinite(override) && override > 0) return override;
	const from_env = Number(process.env.CORE_SQL_TIMEOUT_MS ?? '');
	if (Number.isFinite(from_env) && from_env > 0) return from_env;
	return DEFAULT_QUERY_TIMEOUT_MS;
}

export function http_deadline_ms(): number {
	const from_env = Number(process.env.CORE_HTTP_DEADLINE_MS ?? '');
	if (Number.isFinite(from_env) && from_env > 0) return from_env;
	return query_timeout_ms() + 5_000;
}

export function with_deadline<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(deadline_error());
		}, ms);
	});
	return Promise.race([work, deadline]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

export async function request_with_received_body(req: Request): Promise<Request> {
	if (req.body == null) return req;
	const bytes = new Uint8Array(await req.arrayBuffer());
	return new Request(req, { body: bytes });
}

export function align_socket_timeout_to_deadline(
	raw_req: Request,
	server: { timeout(req: Request, seconds: number): void },
	deadline_ms: number,
	idle_timeout_seconds: number,
): boolean {
	if (deadline_ms <= idle_timeout_seconds * 1000) return false;
	server.timeout(raw_req, 0);
	return true;
}

function deadline_error(): Error & { status: number; code: string } {
	return Object.assign(new Error('La solicitud no terminó a tiempo'), {
		status: 503,
		code: 'http_deadline',
	});
}

function sql_timeout_error(): Error & { status: number; code: string } {
	return Object.assign(new Error('La base no respondió a tiempo'), {
		status: 503,
		code: 'sql_timeout',
	});
}

function error_code(err: unknown): string {
	if (!err || typeof err !== 'object' || !('code' in err)) return '';
	return String((err as { code?: unknown }).code ?? '');
}

function error_message(err: unknown): string {
	return err instanceof Error ? err.message : String(err ?? '');
}

function is_poison(err: unknown): boolean {
	const message = error_message(err);
	const code = error_code(err);
	if (code === 'sql_timeout') return true;
	if (/failed to read data/i.test(message)) return true;
	if (/^ERR_POSTGRES_(CONNECTION_|IDLE_TIMEOUT|LIFETIME_TIMEOUT|UNSUPPORTED_|INVALID_)/.test(code))
		return true;
	if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNREFUSED') return true;
	return /bind message has \d+ result formats but query has \d+ columns/i.test(message);
}

/**
 * #436: un ALTER TABLE en caliente (p. ej. `search_all` de «Reindexar todo», #396) cambia
 * la forma de `RETURNING *` y Postgres rechaza el plan que cada conexión ya tenía
 * preparado (0A000). Bun guarda esos statements por conexión y no los vuelve a preparar,
 * así que la conexión queda inservible para esa consulta hasta reiniciar. `DISCARD ALL`
 * no sirve: Bun seguiría usando los nombres que borra. Postgres rechaza el plan antes de
 * ejecutar nada (y dentro de una transacción la revierte), así que se puede repetir.
 */
export function is_stale_plan(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	if (String((err as { errno?: unknown }).errno ?? '') === '0A000') return true;
	return /cached plan must not change result type/i.test(error_message(err));
}

function is_read_glitch(err: unknown): boolean {
	return error_code(err) !== 'sql_timeout' && is_poison(err);
}

function sql_read_failed(cause: unknown): Error & { status: number; code: string } {
	return Object.assign(new Error('No se pudo leer la respuesta de la base'), {
		status: 503,
		code: 'sql_read_failed',
		cause,
	});
}

function present(err: unknown): unknown {
	return is_read_glitch(err) ? sql_read_failed(err) : err;
}

// Un SELECT se puede repetir; un INSERT ya pudo ejecutarse en el servidor.
function is_idempotent_read(query: string): boolean {
	const stripped = query.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').trim();
	if (!/^(select|show|explain)\b/i.test(stripped)) return false;
	if (/\b(insert|update|delete|truncate|alter|drop|create|grant|revoke|copy|call|do|into)\b/i.test(stripped))
		return false;
	return true;
}

function query_text(value: unknown): string {
	if (typeof value === 'string') return value;
	if (Array.isArray(value) && value.every((part) => typeof part === 'string')) {
		return value.join(' ');
	}
	return '';
}

function pool_max(override?: number): number {
	if (override != null && Number.isFinite(override) && override >= 1) return Math.floor(override);
	return 10;
}

function connect(database_url: string, max: number, application_name: string): Bun.SQL {
	return new Bun.SQL(database_url, {
		max,
		// Bun 1.3.14 mata la consulta en curso si idleTimeout es mayor que 0.
		idleTimeout: 0,
		connectionTimeout: 10,
		// Cada generación del pool lleva su nombre para poder cerrar sus conexiones
		// desde Postgres si el driver no las suelta.
		connection: { application_name },
	});
}

// Bun 1.3.14: close({ timeout: 0 }) no cierra el pool si tiene una consulta colgada,
// y sus conexiones quedan abiertas para siempre. Cada reciclaje dejaba `max`
// conexiones huérfanas hasta agotar max_connections (88/100 en el G85).
const REAP_DELAY_MS = 1_000;
const REAP_SQL =
	'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()';

/**
 * Bun 1.3.14 corrompe el protocolo cuando hay más consultas en vuelo que
 * conexiones: con 50 llamadas sobre `max: 10` sale `Failed to read data`
 * (ERR_POSTGRES_UNSUPPORTED_INTEGER_SIZE), el pool se cuelga y, peor, algunas
 * lecturas vuelven con datos ajenos (en el G85, «Almacén no está instalada»
 * con la app instalada). Con a lo más `max` en vuelo no se reproduce, así que
 * el resto espera turno aquí, en orden de llegada.
 */
type Gate = { acquire(ms: number): Promise<() => void> };

function create_gate(slots: number): Gate {
	let active = 0;
	const queue: Array<() => void> = [];
	const release = () => {
		const next = queue.shift();
		if (next) next();
		else active -= 1;
	};
	return {
		acquire(ms) {
			if (active < slots) {
				active += 1;
				return Promise.resolve(release);
			}
			return new Promise((resolve, reject) => {
				const grant = () => {
					clearTimeout(timer);
					resolve(release);
				};
				const timer = setTimeout(() => {
					const at = queue.indexOf(grant);
					if (at >= 0) queue.splice(at, 1);
					reject(sql_timeout_error());
				}, ms);
				queue.push(grant);
			});
		},
	};
}

function pool_name(boot: string, generation: number): string {
	return `imperium-core-${boot}-g${generation}`;
}

export function open_core_sql(
	database_url: string,
	opts?: { query_timeout_ms?: number; max?: number },
): Bun.SQL {
	const timeout_ms = query_timeout_ms(opts?.query_timeout_ms);
	const max = pool_max(opts?.max);
	const boot = Math.random().toString(36).slice(2, 8);
	let generation = 0;
	let inner = connect(database_url, max, pool_name(boot, generation));

	/**
	 * `gentle`: las conexiones viejas sirven, solo traen planes viejos (#436). Se deja
	 * terminar lo que va en vuelo y el reaper llega después del plazo de consulta.
	 */
	function recycle(seen: number, gentle = false) {
		if (seen !== generation) return;
		const dead = inner;
		const dead_name = pool_name(boot, generation);
		generation += 1;
		inner = connect(database_url, max, pool_name(boot, generation));
		void dead.close({ timeout: gentle ? Math.ceil(timeout_ms / 1000) : 0 }).catch(() => {});
		const reap = setTimeout(() => {
			void inner.unsafe(REAP_SQL, [dead_name]).catch(() => {});
		}, gentle ? timeout_ms + REAP_DELAY_MS : REAP_DELAY_MS);
		(reap as { unref?: () => void }).unref?.();
	}

	const gate = create_gate(max);

	async function attempt<T>(op: (client: Bun.SQL) => Promise<T>): Promise<T> {
		// Esperar turno no envenena el pool: un plazo vencido aquí es saturación.
		const release = await gate.acquire(timeout_ms);
		try {
			return await attempt_now(op);
		} finally {
			release();
		}
	}

	async function attempt_now<T>(op: (client: Bun.SQL) => Promise<T>): Promise<T> {
		const seen = generation;
		const client = inner;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let timed_out = false;
		let pending: Promise<T> | undefined;
		try {
			pending = op(client);
			// El driver puede no resolver el promise aunque Postgres ya contestó.
			return await Promise.race([
				pending,
				new Promise<T>((_, reject) => {
					timer = setTimeout(() => {
						timed_out = true;
						reject(sql_timeout_error());
					}, timeout_ms);
				}),
			]);
		} catch (err) {
			if (timed_out || is_poison(err)) recycle(seen);
			else if (is_stale_plan(err)) recycle(seen, true);
			throw err;
		} finally {
			if (timer) clearTimeout(timer);
			if (timed_out && pending) void Promise.resolve(pending).catch(() => {});
		}
	}

	async function run<T>(op: (client: Bun.SQL) => Promise<T>, query?: string): Promise<T> {
		try {
			return await attempt(op);
		} catch (err) {
			// Un plan viejo no ejecutó nada: se repite una vez, ya en el pool nuevo.
			if (is_stale_plan(err) || (query && is_idempotent_read(query) && is_read_glitch(err))) {
				try {
					return await attempt(op);
				} catch (again) {
					throw present(again);
				}
			}
			throw present(err);
		}
	}

	/**
	 * Corrida de feature map: un INSERT (o una transacción) va dentro de una
	 * transacción con `imperium.feature_map_test = on`, así el DEFAULT de la
	 * columna `feature_map_test` marca la fila sin importar quién inserte.
	 * Fuera de una corrida no cambia nada.
	 */
	const marked = <T>(client: Bun.SQL, op: (tx: Bun.SQL) => Promise<T>): Promise<T> =>
		client.begin(async (tx) => {
			await tx.unsafe(FEATURE_MAP_TEST_SET_LOCAL);
			return await op(tx);
		}) as Promise<T>;

	const call = (args: unknown[]) => {
		const query = query_text(args[0]);
		const mark = in_feature_map_test() && feature_map_test_inserts(query);
		return run((client) => {
			const exec = (target: Bun.SQL) => {
				const fn = target as unknown as (...parts: unknown[]) => Promise<unknown>;
				return fn.apply(target, args);
			};
			return mark ? marked(client, async (tx) => await exec(tx)) : exec(client);
		}, query);
	};

	return new Proxy(inner, {
		get(_target, prop) {
			if (prop === 'unsafe') {
				return (query: string, params?: unknown[]) => {
					const mark = in_feature_map_test() && feature_map_test_inserts(query);
					return run(
						(client) =>
							mark ? marked(client, async (tx) => await tx.unsafe(query, params)) : client.unsafe(query, params),
						query_text(query),
					);
				};
			}
			if (prop === 'begin') {
				return (fn: (tx: Bun.SQL) => Promise<unknown>) => {
					const mark = in_feature_map_test();
					return run((client) => (mark ? marked(client, fn) : client.begin(fn)));
				};
			}
			if (prop === 'close') {
				return (options?: { timeout?: number }) => inner.close(options);
			}
			const bag = inner as unknown as Record<PropertyKey, unknown>;
			const value = bag[prop];
			if (typeof value === 'function') {
				return (...args: unknown[]) => {
					const current = (inner as unknown as Record<PropertyKey, unknown>)[prop];
					return (current as (...a: unknown[]) => unknown).apply(inner, args);
				};
			}
			return value;
		},
		apply(_target, _thisArg, args) {
			return call(args);
		},
	}) as unknown as Bun.SQL;
}
