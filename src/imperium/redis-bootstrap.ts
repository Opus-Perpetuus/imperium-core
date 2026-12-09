/**
 * Si Redis está activo y no responde: en Docker se espera el servicio del
 * compose; fuera de Docker se arranca `redis-server` si está en el equipo.
 * Si no hay binario, la caché sigue en memoria. La contraseña no se imprime.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImperiumCache } from './cache-service.ts';
import { current_redis_secret, reload_cache } from './cache-settings.ts';
import { engine_bootstrap_allowed, engine_data_dir, is_local_host, running_in_docker } from './engine-env.ts';
import { engine_phase, set_engine_phase } from './engine-phase.ts';
import { redact_secrets } from './secret-box.ts';
import type { ImperiumStore } from './store.ts';

let child: ChildProcess | null = null;

function local_redis(url: string): boolean {
	try {
		return is_local_host(new URL(url).hostname);
	} catch {
		return false;
	}
}

export async function start_local_redis(opts: {
	bin: string;
	port: number;
	password: string;
	dir: string;
	spawn_fn?: typeof spawn;
}): Promise<ChildProcess> {
	await mkdir(opts.dir, { recursive: true });
	const conf = join(opts.dir, 'redis.conf');
	const lines = [
		'bind 127.0.0.1',
		`port ${opts.port}`,
		'daemonize no',
		'save ""',
		'appendonly no',
		`dir ${opts.dir}`,
		'maxmemory 256mb',
		'maxmemory-policy allkeys-lru',
	];
	if (opts.password) lines.push(`requirepass ${opts.password}`);
	await writeFile(conf, `${lines.join('\n')}\n`, { mode: 0o600 });
	const spawn_fn = opts.spawn_fn ?? spawn;
	return spawn_fn(opts.bin, [conf], { stdio: 'ignore' });
}

function redis_bin(): string {
	const from_env = String(process.env.REDIS_SERVER_BIN ?? '').trim();
	if (from_env) return from_env;
	const found = typeof Bun !== 'undefined' && typeof Bun.which === 'function' ? Bun.which('redis-server') : null;
	return found ?? '';
}

export async function sync_redis_phase(store: ImperiumStore): Promise<void> {
	await reload_cache(store);
	const phase = engine_phase('redis');
	if (phase.fase === 'listo' || phase.fase === 'inactivo' || phase.fase === 'instalando') return;
	const url = ImperiumCache.endpoint();
	if (running_in_docker() || !local_redis(url) || !engine_bootstrap_allowed()) return;
	const bin = redis_bin();
	if (!bin) {
		set_engine_phase('redis', 'error', 'No hay binario de Redis en este equipo. La caché sigue en memoria.');
		return;
	}
	set_engine_phase('redis', 'instalando', 'Arrancando Redis en este equipo.');
	try {
		const parsed = new URL(url);
		if (!child || child.exitCode != null) {
			const password = await current_redis_secret(store);
			child = await start_local_redis({
				bin,
				port: Number(parsed.port || '6379'),
				password,
				dir: join(engine_data_dir(), 'redis'),
			});
			const proc = child;
			proc.on('exit', () => {
				if (child === proc) {
					set_engine_phase('redis', 'error', 'Redis se detuvo. La caché sigue en memoria.');
				}
			});
		}
		await new Promise((resolve) => setTimeout(resolve, 400));
		await reload_cache(store);
	} catch (err) {
		set_engine_phase(
			'redis',
			'error',
			`No se pudo arrancar Redis. La caché sigue en memoria. ${redact_secrets(err instanceof Error ? err.message : '')}`,
		);
	}
}

export function stop_local_redis(): void {
	if (child && child.exitCode == null) child.kill();
	child = null;
}
