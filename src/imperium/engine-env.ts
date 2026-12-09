/**
 * Entorno de Meilisearch y Redis. Los nombres del núcleo coinciden con el
 * compose de despliegue (`MEILI_URL`, `MEILI_MASTER_KEY`, `REDIS_URL`,
 * `REDIS_KEY_PREFIX`). Si una instalación usa el alias, también se acepta.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function env_first(...names: string[]): string {
	for (const name of names) {
		const value = String(process.env[name] ?? '').trim();
		if (value) return value;
	}
	return '';
}

export function meili_env_url(): string {
	return env_first('MEILI_URL', 'MEILISEARCH_URL').replace(/\/+$/, '');
}

export function meili_env_key(): string {
	return env_first('MEILI_MASTER_KEY', 'MEILI_KEY');
}

export function redis_env_url(): string {
	return env_first('REDIS_URL', 'REDIS_URI');
}

export function redis_env_prefix(): string {
	return env_first('REDIS_KEY_PREFIX', 'REDIS_PREFIX');
}

export function redis_env_password(): string {
	return env_first('REDIS_PASSWORD');
}

export function running_in_docker(): boolean {
	if (existsSync('/.dockerenv')) return true;
	const runtime = String(process.env.SUBJECT_RUNTIME ?? process.env.IMPERIUM_RUNTIME ?? '')
		.trim()
		.toLowerCase();
	return runtime === 'docker';
}

/** Apagado en los bun test (la entrada es el spec) salvo que se pida a propósito. */
export function engine_bootstrap_allowed(): boolean {
	const flag = String(process.env.IMPERIUM_ENGINE_BOOTSTRAP ?? '')
		.trim()
		.toLowerCase();
	if (flag === '0' || flag === 'off' || flag === 'false') return false;
	if (flag === '1' || flag === 'on' || flag === 'true') return true;
	const entry = typeof Bun !== 'undefined' ? String(Bun.main ?? '') : '';
	if (/\.spec\.ts$/.test(entry) || entry.includes('bun-test')) return false;
	return true;
}

export function is_switch_on(value: unknown): boolean {
	if (value === true || value === 1) return true;
	const text = String(value ?? '')
		.trim()
		.toLowerCase();
	return text === 'true' || text === '1' || text === 'si' || text === 'sí' || text === 'yes' || text === 'on';
}

export function is_local_host(hostname: string): boolean {
	const host = hostname.trim().toLowerCase();
	return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function deployment_meili_url(): string {
	const from_env = meili_env_url();
	if (from_env) return from_env;
	if (running_in_docker()) return 'http://meilisearch:7700';
	return 'http://127.0.0.1:7700';
}

export function engine_data_dir(): string {
	const from = String(process.env.IMPERIUM_ENGINE_DIR ?? '').trim();
	if (from) return from;
	return join(homedir(), '.imperium', 'engines');
}

export function deployment_redis_url(): string {
	const from_env = redis_env_url();
	if (from_env) return from_env;
	if (running_in_docker()) return 'redis://redis:6379';
	return 'redis://127.0.0.1:6379';
}
