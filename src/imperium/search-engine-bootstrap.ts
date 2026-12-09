/**
 * Si Meilisearch está activo y no responde: en Docker se espera el servicio del
 * compose; fuera de Docker se descarga el binario oficial, se comprueba el
 * sha256 publicado y se arranca como proceso hijo. Si falla, la búsqueda sigue
 * en Postgres. La llave no se imprime.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { engine_bootstrap_allowed, engine_data_dir, is_local_host, running_in_docker } from './engine-env.ts';
import { set_engine_phase } from './engine-phase.ts';
import { redact_secrets } from './secret-box.ts';
import { SearchEngine } from './search-engine.ts';
import { current_search_secret } from './search-engine-settings.ts';
import type { ImperiumStore } from './store.ts';

export const MEILI_VERSION = '1.60.0';

/** sha256 del activo en GitHub (digest del release v1.60.0). */
export const MEILI_SHA256: Readonly<Record<string, string>> = {
	'meilisearch-linux-amd64': '6aa190953325972b0b443927c906273db5a8600566c24771664d930765b575c4',
	'meilisearch-linux-aarch64': '262ad9ec1ce5d0b6d80252aab6b154952273eb812174c4fd57908a3049c16c17',
	'meilisearch-macos-amd64': '6f9d0703a73cdfee42699cbd310d615ccf9dae14d3e6260a0db573c79df3c9af',
	'meilisearch-macos-apple-silicon': '1b1664460d4b8889ff007155142cf321d33fe4a4f93793f635115d5601a41591',
	'meilisearch-windows-amd64.exe': '139af6b8dfc88ebf1ba25858fba33d4f08c8e076a38bb45c33244a74d3d5bdd9',
};

export function meili_binary_name(
	platform = process.platform,
	arch = process.arch,
): string | null {
	if (platform === 'linux' && arch === 'x64') return 'meilisearch-linux-amd64';
	if (platform === 'linux' && arch === 'arm64') return 'meilisearch-linux-aarch64';
	if (platform === 'darwin' && arch === 'x64') return 'meilisearch-macos-amd64';
	if (platform === 'darwin' && arch === 'arm64') return 'meilisearch-macos-apple-silicon';
	if (platform === 'win32' && arch === 'x64') return 'meilisearch-windows-amd64.exe';
	return null;
}

export function meili_download_url(asset: string): string {
	return `https://github.com/meilisearch/meilisearch/releases/download/v${MEILI_VERSION}/${asset}`;
}

export async function sha256_file(path: string): Promise<string> {
	const hash = createHash('sha256');
	await new Promise<void>((resolve, reject) => {
		const stream = createReadStream(path);
		stream.on('data', (chunk) => hash.update(chunk));
		stream.on('error', reject);
		stream.on('end', () => resolve());
	});
	return hash.digest('hex');
}

export async function download_verified(opts: {
	url: string;
	dest: string;
	sha256: string;
	fetch_impl?: typeof fetch;
}): Promise<{ ok: true } | { ok: false; motivo: string }> {
	const fetch_impl = opts.fetch_impl ?? fetch;
	const tmp = `${opts.dest}.parcial`;
	try {
		const res = await fetch_impl(opts.url);
		if (!res.ok || !res.body) return { ok: false, motivo: `La descarga respondió ${res.status}.` };
		await mkdir(dirname(opts.dest), { recursive: true });
		await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), createWriteStream(tmp));
		const got = await sha256_file(tmp);
		if (got !== opts.sha256.toLowerCase()) {
			await rm(tmp, { force: true });
			return { ok: false, motivo: 'El binario no coincidió con la suma de verificación.' };
		}
		await rename(tmp, opts.dest);
		await chmod(opts.dest, 0o755);
		return { ok: true };
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => undefined);
		const motivo = err instanceof Error ? err.message : 'No se pudo descargar el motor.';
		return { ok: false, motivo: redact_secrets(motivo) };
	}
}

export function start_meili_process(opts: {
	bin: string;
	key: string;
	http_addr: string;
	db_path: string;
	spawn_fn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
}): ChildProcess {
	const spawn_fn = opts.spawn_fn ?? spawn;
	const env = { ...process.env } as NodeJS.ProcessEnv;
	if (opts.key) env.MEILI_MASTER_KEY = opts.key;
	env.MEILI_HTTP_ADDR = opts.http_addr;
	env.MEILI_DB_PATH = opts.db_path;
	env.MEILI_NO_ANALYTICS = 'true';
	env.MEILI_ENV = 'development';
	return spawn_fn(opts.bin, [], { env, stdio: 'ignore' });
}

let child: ChildProcess | null = null;
let indexed = false;
let inflight: Promise<void> | null = null;

function local_url(url: string): boolean {
	try {
		return is_local_host(new URL(url).hostname);
	} catch {
		return false;
	}
}

async function wait_ready(url: string, key: string): Promise<boolean> {
	for (let i = 0; i < 20; i++) {
		const result = await SearchEngine.test_connection(url, key);
		if (result.ok) return true;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	return false;
}

async function maybe_index(store: ImperiumStore): Promise<void> {
	if (indexed || typeof store.warmup_search_indexes !== 'function') return;
	try {
		await store.warmup_search_indexes();
		indexed = true;
	} catch (err) {
		console.warn(
			`[search] No se pudo indexar: ${redact_secrets(err instanceof Error ? err.message : 'error')}`,
		);
	}
}

let installing = false;

async function install_local(store: ImperiumStore, url: string, key: string): Promise<void> {
	if (installing) return;
	installing = true;
	try {
		await install_local_once(store, url, key);
	} finally {
		installing = false;
	}
}

async function install_local_once(store: ImperiumStore, url: string, key: string): Promise<void> {
	const asset = meili_binary_name();
	const digest = asset ? MEILI_SHA256[asset] : '';
	if (!asset || !digest) {
		set_engine_phase('meili', 'error', 'No hay binario oficial de Meilisearch para este sistema.');
		return;
	}
	const dest = join(engine_data_dir(), asset);
	let ready_bin = false;
	try {
		ready_bin = (await sha256_file(dest)) === digest;
	} catch {
		ready_bin = false;
	}
	if (!ready_bin) {
		const downloaded = await download_verified({ url: meili_download_url(asset), dest, sha256: digest });
		if (!downloaded.ok) {
			set_engine_phase('meili', 'error', downloaded.motivo);
			return;
		}
	}
	const parsed = new URL(url);
	const addr = `${parsed.hostname}:${parsed.port || '7700'}`;
	if (!child || child.exitCode != null) {
		try {
			const proc = start_meili_process({
				bin: dest,
				key,
				http_addr: addr,
				db_path: join(engine_data_dir(), 'meili-data'),
			});
			child = proc;
			proc.on('exit', () => {
				if (child === proc) {
					set_engine_phase('meili', 'error', 'Meilisearch se detuvo. La búsqueda sigue en Postgres.');
				}
			});
		} catch (err) {
			set_engine_phase(
				'meili',
				'error',
				redact_secrets(err instanceof Error ? err.message : 'No se pudo arrancar Meilisearch.', [key]),
			);
			return;
		}
	}
	const up = await wait_ready(url, key);
	if (!up) {
		set_engine_phase('meili', 'error', 'Meilisearch no respondió después de arrancarlo. La búsqueda sigue en Postgres.');
		return;
	}
	set_engine_phase('meili', 'listo', '');
	await maybe_index(store);
}

/** Comprueba el motor. Si hace falta el binario local, lo deja en «instalando» y sigue en segundo plano. */
export async function sync_search_phase(store: ImperiumStore): Promise<void> {
	if (!SearchEngine.is_enabled()) {
		set_engine_phase('meili', 'inactivo', '');
		return;
	}
	const url = SearchEngine.url();
	const key = await current_search_secret(store);
	const probe = await SearchEngine.test_connection(url, key);
	if (probe.ok) {
		set_engine_phase('meili', 'listo', probe.version ? `Meilisearch ${probe.version}` : '');
		await maybe_index(store);
		return;
	}
	if (running_in_docker() || !local_url(url) || !engine_bootstrap_allowed()) {
		set_engine_phase('meili', 'error', probe.message || 'Meilisearch no responde.');
		return;
	}
	set_engine_phase('meili', 'instalando', 'Preparando Meilisearch en este equipo.');
	void install_local(store, url, key);
}

export function refresh_search_engine(store: ImperiumStore): Promise<void> {
	if (inflight) return inflight;
	inflight = sync_search_phase(store).finally(() => {
		inflight = null;
	});
	return inflight;
}

/** El proceso hijo, si este núcleo lo arrancó. Los tests lo usan para no dejarlo vivo. */
export function stop_local_meili(): void {
	if (child && child.exitCode == null) child.kill();
	child = null;
}
