/**
 * Caché del núcleo: Redis si hay motor, memoria si no. Misma idea que
 * `backend/src/services/cache.service.ts`. Los errores de Redis no se propagan
 * y la contraseña no se escribe en el log.
 */
import { connect, type Socket } from 'node:net';
import { public_endpoint, redact_secrets } from './secret-box.ts';

const MEMORY_MAX_DEFAULT = 5000;

type Pending = {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
};

export type CacheRuntimeConfig = {
	enabled: boolean;
	url: string;
	password: string;
	prefix: string;
	ttl_ms: number;
	max_entries: number;
};

function encode(args: string[]): Buffer {
	const chunks: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
	for (const arg of args) {
		const body = Buffer.from(arg);
		chunks.push(Buffer.from(`$${body.length}\r\n`), body, Buffer.from('\r\n'));
	}
	return Buffer.concat(chunks);
}

function read_reply(buf: Buffer): { value: unknown; rest: Buffer } | null {
	if (!buf.length) return null;
	const nl = buf.indexOf('\r\n');
	if (nl < 0) return null;
	const kind = String.fromCharCode(buf[0] ?? 0);
	const head = buf.subarray(1, nl).toString();
	const rest = buf.subarray(nl + 2);
	if (kind === '+') return { value: head, rest };
	if (kind === '-') return { value: new Error(redact_secrets(head)), rest };
	if (kind === ':') return { value: Number(head), rest };
	if (kind === '$') {
		const len = Number(head);
		if (len < 0) return { value: null, rest };
		if (rest.length < len + 2) return null;
		return { value: rest.subarray(0, len).toString(), rest: rest.subarray(len + 2) };
	}
	if (kind === '*') {
		const count = Number(head);
		const items: unknown[] = [];
		let cursor = rest;
		for (let i = 0; i < count; i++) {
			const item = read_reply(cursor);
			if (!item) return null;
			items.push(item.value);
			cursor = item.rest;
		}
		return { value: items, rest: cursor };
	}
	return { value: new Error('respuesta de Redis no reconocida'), rest: Buffer.alloc(0) };
}

export function parse_redis_url(raw: string): { host: string; port: number; password: string; db: number } {
	const parsed = new URL(raw);
	const db = Number(parsed.pathname.replace(/^\//, '') || '0');
	return {
		host: parsed.hostname || '127.0.0.1',
		port: Number(parsed.port || '6379'),
		password: decodeURIComponent(parsed.password || ''),
		db: Number.isFinite(db) ? db : 0,
	};
}

class RedisLink {
	private socket: Socket | null = null;
	private buffer = Buffer.alloc(0);
	private pending: Pending[] = [];
	ready = false;

	constructor(
		private host: string,
		private port: number,
		private password: string,
		private db: number,
	) {}

	connect(): Promise<void> {
		return new Promise((resolve, reject) => {
			const socket = connect({ host: this.host, port: this.port });
			const timer = setTimeout(() => {
				socket.destroy();
				reject(new Error('Redis no respondió a tiempo.'));
			}, 2000);
			socket.once('connect', () => {
				clearTimeout(timer);
				resolve();
			});
			socket.once('error', (err) => {
				clearTimeout(timer);
				reject(err);
			});
			this.socket = socket;
		}).then(async () => {
			this.socket?.on('data', (chunk) => this.on_data(chunk));
			this.socket?.on('error', () => {
				this.ready = false;
			});
			this.socket?.on('close', () => {
				this.ready = false;
				const error = new Error('Redis cerró la conexión.');
				for (const item of this.pending.splice(0)) item.reject(error);
			});
			if (this.password) {
				const auth = await this.command(['AUTH', this.password]);
				if (auth instanceof Error || auth !== 'OK') throw new Error('Redis rechazó la contraseña.');
			}
			if (this.db) await this.command(['SELECT', String(this.db)]);
			this.ready = true;
		});
	}

	command(args: string[]): Promise<unknown> {
		const socket = this.socket;
		if (!socket) return Promise.reject(new Error('Redis no está conectado.'));
		return new Promise((resolve, reject) => {
			this.pending.push({ resolve, reject });
			socket.write(encode(args));
		});
	}

	private on_data(chunk: Buffer) {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const reply = read_reply(this.buffer);
			if (!reply) return;
			this.buffer = reply.rest;
			const waiter = this.pending.shift();
			if (!waiter) continue;
			if (reply.value instanceof Error) waiter.reject(reply.value);
			else waiter.resolve(reply.value);
		}
	}

	close() {
		this.ready = false;
		this.socket?.destroy();
		this.socket = null;
	}
}

class ImperiumCacheService {
	private link: RedisLink | null = null;
	private memory = new Map<string, { data: string; expires: number }>();
	private prefix = 'imperium:';
	private default_ttl = 5 * 60 * 1000;
	private max_entries = MEMORY_MAX_DEFAULT;
	private mode: 'redis' | 'memoria' = 'memoria';
	private shown_url = '';

	ttl() {
		return this.default_ttl;
	}

	using(): 'redis' | 'memoria' {
		return this.link?.ready ? 'redis' : 'memoria';
	}

	endpoint(): string {
		return this.shown_url;
	}

	async apply(config: CacheRuntimeConfig): Promise<void> {
		this.prefix = config.prefix || 'imperium:';
		this.default_ttl = config.ttl_ms > 0 ? config.ttl_ms : this.default_ttl;
		this.max_entries = config.max_entries > 0 ? config.max_entries : MEMORY_MAX_DEFAULT;
		this.link?.close();
		this.link = null;
		this.mode = 'memoria';
		this.shown_url = '';
		if (!config.enabled || !config.url) return;
		let parsed: ReturnType<typeof parse_redis_url>;
		try {
			parsed = parse_redis_url(config.url);
		} catch {
			return;
		}
		this.shown_url = public_endpoint(config.url);
		const password = config.password || parsed.password;
		const link = new RedisLink(parsed.host, parsed.port, password, parsed.db);
		try {
			await link.connect();
			this.link = link;
			this.mode = 'redis';
		} catch (err) {
			link.close();
			console.warn(
				`[cache] Redis no disponible, usando memoria: ${redact_secrets(err instanceof Error ? err.message : 'error', [password])}`,
			);
		}
	}

	async ping(): Promise<{ ok: boolean; message: string }> {
		if (!this.link?.ready) return { ok: false, message: 'No hay Redis: la caché está en memoria.' };
		try {
			const pong = await this.link.command(['PING']);
			if (pong === 'PONG') return { ok: true, message: 'Conexión correcta con Redis.' };
			return { ok: false, message: 'Redis no respondió PING.' };
		} catch (err) {
			const message = redact_secrets(err instanceof Error ? err.message : 'error');
			if (/contraseña|WRONGPASS|AUTH/i.test(message)) {
				return { ok: false, message: 'Redis rechazó la contraseña.' };
			}
			return { ok: false, message: `No se pudo conectar con Redis: ${message}` };
		}
	}

	async get<T>(key: string): Promise<T | null> {
		const full = this.prefix + key;
		if (this.link?.ready) {
			try {
				const raw = await this.link.command(['GET', full]);
				if (raw == null) return this.memory_get<T>(full);
				return JSON.parse(String(raw)) as T;
			} catch {
				/* memoria */
			}
		}
		return this.memory_get<T>(full);
	}

	async set<T>(key: string, data: T, ttl = this.default_ttl): Promise<void> {
		const full = this.prefix + key;
		const body = JSON.stringify(data);
		if (this.link?.ready) {
			try {
				await this.link.command(['SET', full, body, 'PX', String(ttl)]);
				return;
			} catch {
				/* memoria */
			}
		}
		if (this.memory.size >= this.max_entries) {
			const oldest = this.memory.keys().next().value;
			if (oldest !== undefined) this.memory.delete(oldest);
		}
		this.memory.set(full, { data: body, expires: Date.now() + ttl });
	}

	async delete(key: string): Promise<void> {
		const full = this.prefix + key;
		if (this.link?.ready) {
			try {
				await this.link.command(['DEL', full]);
			} catch {
				/* memoria */
			}
		}
		this.memory.delete(full);
	}

	private memory_get<T>(full: string): T | null {
		const hit = this.memory.get(full);
		if (!hit) return null;
		if (Date.now() > hit.expires) {
			this.memory.delete(full);
			return null;
		}
		return JSON.parse(hit.data) as T;
	}

	/** Solo tests: olvida la memoria local. */
	reset_memory() {
		this.memory.clear();
	}
}

export const ImperiumCache = new ImperiumCacheService();

/** Prueba una URL sin cambiar la caché en uso y sin devolver la contraseña. */
export async function probe_redis(url: string, password: string): Promise<{ ok: boolean; message: string }> {
	let parsed: ReturnType<typeof parse_redis_url>;
	try {
		parsed = parse_redis_url(url);
	} catch {
		return { ok: false, message: 'La URL de Redis no es válida (ejemplo: redis://redis:6379).' };
	}
	const link = new RedisLink(parsed.host, parsed.port, password || parsed.password, parsed.db);
	try {
		await link.connect();
		const pong = await link.command(['PING']);
		link.close();
		if (pong === 'PONG') return { ok: true, message: 'Conexión correcta con Redis.' };
		return { ok: false, message: 'Redis no respondió PING.' };
	} catch (err) {
		link.close();
		const message = redact_secrets(err instanceof Error ? err.message : 'error', [password, parsed.password]);
		if (/contraseña|WRONGPASS|AUTH|ECONNREFUSED|no respondió|cerró/i.test(message)) {
			return { ok: false, message: /contraseña|WRONGPASS|AUTH/i.test(message) ? 'Redis rechazó la contraseña.' : `No se pudo conectar con Redis: ${message}` };
		}
		return { ok: false, message: `No se pudo conectar con Redis: ${message}` };
	}
}
