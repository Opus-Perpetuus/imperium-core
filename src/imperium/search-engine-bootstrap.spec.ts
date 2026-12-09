import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { engine_phase, set_engine_phase } from './engine-phase.ts';
import { SearchEngine } from './search-engine.ts';
import {
	download_verified,
	meili_binary_name,
	start_meili_process,
	sync_search_phase,
} from './search-engine-bootstrap.ts';
import type { ImperiumStore } from './store.ts';

const original_fetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = original_fetch;
	delete process.env.SUBJECT_RUNTIME;
	delete process.env.IMPERIUM_ENGINE_BOOTSTRAP;
	delete process.env.MEILI_URL;
	SearchEngine.apply_params({});
	set_engine_phase('meili', 'inactivo', '');
});

describe('binario de Meilisearch (#445)', () => {
	it('elige el activo oficial según el sistema', () => {
		expect(meili_binary_name('linux', 'x64')).toBe('meilisearch-linux-amd64');
		expect(meili_binary_name('linux', 'arm64')).toBe('meilisearch-linux-aarch64');
		expect(meili_binary_name('darwin', 'arm64')).toBe('meilisearch-macos-apple-silicon');
		expect(meili_binary_name('linux', 'mips')).toBeNull();
	});

	it('rechaza un archivo cuya suma no coincide y acepta el que sí', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'meili-'));
		const bytes = Buffer.from('binario-de-prueba');
		const sha = createHash('sha256').update(bytes).digest('hex');
		const fetch_impl = (async () => new Response(bytes)) as typeof fetch;
		try {
			const bad = await download_verified({
				url: 'http://example.test/meili',
				dest: join(dir, 'mal'),
				sha256: 'ab'.repeat(32),
				fetch_impl,
			});
			expect(bad.ok).toBe(false);
			if (!bad.ok) expect(bad.motivo).toContain('suma de verificación');
			const good = await download_verified({
				url: 'http://example.test/meili',
				dest: join(dir, 'bien'),
				sha256: sha,
				fetch_impl,
			});
			expect(good.ok).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('arranca el proceso sin argumentos y sin escribir la llave en el log', () => {
		const secret = 'llave-que-no-se-imprime';
		const seen: Array<{ args: readonly string[]; stdio: unknown; envKey: string }> = [];
		const lines: string[] = [];
		const original = console.warn;
		console.warn = (...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		};
		try {
			start_meili_process({
				bin: '/tmp/meilisearch',
				key: secret,
				http_addr: '127.0.0.1:7700',
				db_path: '/tmp/meili-data',
				spawn_fn: (_command, args, options) => {
					seen.push({
						args,
						stdio: options.stdio,
						envKey: String(options.env?.MEILI_MASTER_KEY ?? ''),
					});
					return { exitCode: null, on() {}, kill() {} } as unknown as ChildProcess;
				},
			});
			expect(seen[0]?.args).toEqual([]);
			expect(seen[0]?.stdio).toBe('ignore');
			expect(seen[0]?.envKey).toBe(secret);
			expect(lines.join('\n')).not.toContain(secret);
		} finally {
			console.warn = original;
		}
	});
});

describe('si no hay motor, Postgres sigue y el estado lo dice (#445)', () => {
	it('en Docker no descarga: queda en error y la búsqueda no lanza', async () => {
		process.env.SUBJECT_RUNTIME = 'docker';
		process.env.IMPERIUM_ENGINE_BOOTSTRAP = 'on';
		SearchEngine.apply_params({ url: 'http://meilisearch:7700', key: 'llave', enabled: true });
		globalThis.fetch = (async () => {
			throw new Error('ECONNREFUSED');
		}) as typeof fetch;
		const store = {
			has: () => false,
			find_where: async () => null,
			warmup_search_indexes: async () => undefined,
		} as unknown as ImperiumStore;
		await sync_search_phase(store);
		expect(engine_phase('meili').fase).toBe('error');
		expect(engine_phase('meili').motivo).not.toContain('llave');
		expect(await SearchEngine.search_ids('pedidos', 'ana')).toBeNull();
	});
});
