/**
 * Administración de servidor (Configuración → «Administración de servidor»).
 *
 * Solo administradores (acceso total) y el superadministrador. Junta en un
 * panel lo que ya existe en otras pantallas (estado de Meilisearch/Redis,
 * reindexado, documentos por defecto, logs) y agrega lo que no había:
 * estadísticas del servidor y un explorador de archivos limitado a carpetas
 * permitidas. Cada operación de archivos queda en la bitácora del gestor de
 * base de datos (`db_admin.audit_log`).
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ImperiumDoc } from './envelope.ts';
import { is_seed_admin } from './group-access.ts';
import { writable_upload_folder } from './uploads.ts';
import { CORE_VERSION } from './health.ts';
import type { ImperiumStore } from './store.ts';

export const SERVER_ADMIN_ONLY_MESSAGE = 'Administración de servidor es solo para administradores.';

/** Tope de subida por archivo (el cuerpo va en JSON/base64; Bun corta a 128 MB). */
export const SERVER_FILE_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

export class ServerAdminError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
		this.name = 'ServerAdminError';
	}
}

// (o==================================================================o)
//   #region PERMISO
// (o-----------------------------------------------------------\/-----o)

import { ADMIN_GROUP_REF } from './server-admin-menu-seed.ts';

export { ADMIN_GROUP_REF };

/** Admin = superadministrador semilla o miembro del grupo Administrador (`user-group-0`). */
export async function can_server_admin(
	actor: ImperiumDoc | null,
	group_refs: (actor: ImperiumDoc) => Promise<string[]>,
): Promise<boolean> {
	if (!actor) return false;
	if (is_seed_admin(actor)) return true;
	try {
		return (await group_refs(actor)).includes(ADMIN_GROUP_REF);
	} catch {
		return false;
	}
}

// (o==================================================================o)
//   #region ESTADÍSTICAS
// (o-----------------------------------------------------------\/-----o)

type CpuTimes = { idle: number; total: number };

function cpu_times(): CpuTimes {
	let idle = 0;
	let total = 0;
	for (const cpu of os.cpus()) {
		const t = cpu.times;
		idle += t.idle;
		total += t.user + t.nice + t.sys + t.idle + t.irq;
	}
	return { idle, total };
}

/** % de CPU usado entre dos lecturas (0–100). */
export function cpu_usage_between(a: CpuTimes, b: CpuTimes): number {
	const total = b.total - a.total;
	if (total <= 0) return 0;
	const busy = total - (b.idle - a.idle);
	return Math.max(0, Math.min(100, Math.round((busy / total) * 1000) / 10));
}

export type DiskUsage = { mount: string; size: number; used: number; available: number };

/** Espacio de los discos donde vive el servidor y sus archivos (sin repetir el mismo disco). */
export function disk_usage(paths: string[]): DiskUsage[] {
	const out: DiskUsage[] = [];
	const seen = new Set<string>();
	for (const path of paths) {
		try {
			if (!existsSync(path)) continue;
			const s = statfsSync(path);
			const size = Number(s.blocks) * Number(s.bsize);
			const available = Number(s.bavail) * Number(s.bsize);
			const used = size - Number(s.bfree) * Number(s.bsize);
			const key = `${s.type}:${s.blocks}:${s.bfree}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ mount: path, size, used, available });
		} catch {
			/* disco no legible: se omite */
		}
	}
	return out;
}

function os_pretty_name(): string {
	try {
		const text = readFileSync('/etc/os-release', 'utf8');
		const line = text.split('\n').find((l) => l.startsWith('PRETTY_NAME='));
		return line ? line.slice('PRETTY_NAME='.length).replace(/^"|"$/g, '') : '';
	} catch {
		return '';
	}
}

export type ServerStats = {
	hostname: string;
	platform: string;
	uptime_s: number;
	process_uptime_s: number;
	load: number[];
	cpu: { model: string; cores: number; usage_pct: number };
	memory: { total: number; free: number; used: number; process_rss: number };
	disks: DiskUsage[];
	versions: Record<string, string>;
};

/** Lectura del servidor: CPU (muestra de 250 ms), memoria, discos, carga y uptime. */
export async function server_stats(sample_ms = 250): Promise<ServerStats> {
	const a = cpu_times();
	await new Promise((r) => setTimeout(r, sample_ms));
	const b = cpu_times();
	const cpus = os.cpus();
	const total = os.totalmem();
	const free = os.freemem();
	return {
		hostname: os.hostname(),
		platform: `${os.platform()} ${os.arch()}`,
		uptime_s: Math.round(os.uptime()),
		process_uptime_s: Math.round(process.uptime()),
		load: os.loadavg().map((n) => Math.round(n * 100) / 100),
		cpu: { model: cpus[0]?.model?.trim() ?? '', cores: cpus.length, usage_pct: cpu_usage_between(a, b) },
		memory: { total, free, used: total - free, process_rss: process.memoryUsage().rss },
		disks: disk_usage(['/', writable_upload_folder()]),
		versions: {
			imperium: CORE_VERSION,
			bun: typeof Bun !== 'undefined' ? Bun.version : '',
			node: process.versions.node ?? '',
		},
	};
}

/**
 * Snapshot con la forma de `systeminformation` para que la ficha técnica de
 * Dispositivos (`physical_device_snapshot_sections`) la pinte tal cual.
 */
export function server_snapshot(stats: ServerStats): Record<string, unknown> {
	const cpus = os.cpus();
	const nets = os.networkInterfaces();
	const network = Object.entries(nets).flatMap(([iface, list]) => {
		const first = (list ?? [])[0];
		return first ? [{ iface, mac: first.mac, internal: first.internal, ip4: (list ?? []).find((n) => n.family === 'IPv4')?.address ?? '' }] : [];
	});
	return {
		system: { model: stats.hostname, virtual: existsSync('/.dockerenv') ? true : undefined },
		os: { platform: os.platform(), distro: os_pretty_name() || os.type(), release: os.release(), kernel: os.release(), arch: os.arch() },
		cpu: { brand: cpus[0]?.model?.trim() ?? '', speed: cpus[0]?.speed ? cpus[0].speed / 1000 : undefined, cores: cpus.length },
		memory: { total: stats.memory.total },
		fsSize: stats.disks.map((d) => ({ mount: d.mount, size: d.size, used: d.used, available: d.available })),
		network,
		versions: stats.versions,
	};
}

// (o==================================================================o)
//   #region ARCHIVOS
// (o-----------------------------------------------------------\/-----o)

export type FileRoot = { id: string; label: string; path: string };

/**
 * Carpetas que el explorador puede abrir. Por defecto solo la de archivos
 * subidos (adentro están los respaldos). `IMPERIUM_SERVER_FILES_ROOTS` agrega
 * más: `id=/ruta,otro=/ruta2`.
 */
export function server_file_roots(env: Record<string, string | undefined> = process.env): FileRoot[] {
	const roots: FileRoot[] = [{ id: 'archivos', label: 'Archivos subidos', path: writable_upload_folder() }];
	for (const part of String(env.IMPERIUM_SERVER_FILES_ROOTS ?? '').split(',')) {
		const [id, path] = part.split('=').map((s) => s?.trim() ?? '');
		if (!id || !path || !isAbsolute(path) || !/^[a-z0-9_-]+$/i.test(id)) continue;
		if (roots.some((r) => r.id === id)) continue;
		roots.push({ id, label: id, path });
	}
	return roots;
}

const SECRET_NAME = [
	/^\.env(\..*)?$/i,
	/^\.ssh$/i,
	/^\.git$/i,
	/^\.gnupg$/i,
	/^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
	/\.(pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg)$/i,
	/^(secrets?|credentials?|private)(\..*)?$/i,
	/^authorized_keys$/i,
	/^known_hosts$/i,
];

/** ¿El nombre parece un secreto (.env, llaves, credenciales)? Nunca se lista, baja ni sube. */
export function is_secret_name(name: string): boolean {
	return SECRET_NAME.some((re) => re.test(name));
}

/**
 * Ruta segura dentro de una raíz permitida. Rechaza `..`, rutas absolutas,
 * enlaces que salen de la raíz y cualquier segmento con nombre de secreto.
 */
export function resolve_in_root(roots: FileRoot[], root_id: string, rel: string): { root: FileRoot; full: string; rel: string } {
	const root = roots.find((r) => r.id === root_id);
	if (!root) throw new ServerAdminError('Carpeta no permitida.', 403);
	const clean = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
	if (clean.split('/').some((seg) => seg === '..')) throw new ServerAdminError('Ruta fuera de la carpeta permitida.', 403);
	if (clean.split('/').some((seg) => seg && is_secret_name(seg))) throw new ServerAdminError('Ese archivo es privado del servidor.', 403);
	const base = resolve(root.path);
	const full = resolve(base, clean);
	if (full !== base && !full.startsWith(base + sep)) throw new ServerAdminError('Ruta fuera de la carpeta permitida.', 403);
	if (existsSync(full)) {
		const real = realpathSync(full);
		const real_base = existsSync(base) ? realpathSync(base) : base;
		if (real !== real_base && !real.startsWith(real_base + sep)) throw new ServerAdminError('Ruta fuera de la carpeta permitida.', 403);
	}
	return { root, full, rel: relative(base, full).split(sep).join('/') };
}

export type FileEntry = { name: string; path: string; type: 'carpeta' | 'archivo'; size: number; modified: string };

export function list_dir(roots: FileRoot[], root_id: string, rel: string): { root: string; path: string; entries: FileEntry[] } {
	const { root, full, rel: clean } = resolve_in_root(roots, root_id, rel);
	if (!existsSync(full)) {
		if (clean === '') mkdirSync(full, { recursive: true });
		else throw new ServerAdminError('La carpeta no existe.', 404);
	}
	if (!statSync(full).isDirectory()) throw new ServerAdminError('No es una carpeta.', 400);
	const entries: FileEntry[] = [];
	for (const name of readdirSync(full)) {
		if (is_secret_name(name)) continue;
		try {
			const st = lstatSync(join(full, name));
			if (st.isSymbolicLink()) continue;
			entries.push({
				name,
				path: clean ? `${clean}/${name}` : name,
				type: st.isDirectory() ? 'carpeta' : 'archivo',
				size: st.isDirectory() ? 0 : st.size,
				modified: st.mtime.toISOString(),
			});
		} catch {
			/* archivo que desapareció mientras se leía */
		}
	}
	entries.sort((x, y) => (x.type === y.type ? x.name.localeCompare(y.name, 'es') : x.type === 'carpeta' ? -1 : 1));
	return { root: root.id, path: clean, entries };
}

export function file_for_download(roots: FileRoot[], root_id: string, rel: string): { full: string; name: string; size: number } {
	const { full, rel: clean } = resolve_in_root(roots, root_id, rel);
	if (!clean || !existsSync(full)) throw new ServerAdminError('El archivo no existe.', 404);
	const st = lstatSync(full);
	if (st.isSymbolicLink() || !st.isFile()) throw new ServerAdminError('Solo se descargan archivos.', 400);
	return { full, name: basename(full), size: st.size };
}

export function save_upload(
	roots: FileRoot[],
	input: { root: string; path: string; name: string; content_base64: string; overwrite?: boolean },
): { path: string; size: number } {
	const name = basename(String(input.name ?? '').replace(/\\/g, '/')).trim();
	if (!name || name === '.' || name === '..') throw new ServerAdminError('Falta el nombre del archivo.', 400);
	if (is_secret_name(name)) throw new ServerAdminError('Ese nombre de archivo es privado del servidor.', 403);
	const dir = resolve_in_root(roots, input.root, input.path);
	if (!existsSync(dir.full) || !statSync(dir.full).isDirectory()) throw new ServerAdminError('La carpeta de destino no existe.', 404);
	const target = resolve_in_root(roots, input.root, dir.rel ? `${dir.rel}/${name}` : name);
	if (dirname(target.full) !== dir.full) throw new ServerAdminError('Ruta fuera de la carpeta permitida.', 403);
	if (existsSync(target.full) && !input.overwrite) throw new ServerAdminError(`Ya existe «${name}» en esa carpeta.`, 409);
	const bytes = Buffer.from(String(input.content_base64 ?? ''), 'base64');
	if (bytes.length > SERVER_FILE_UPLOAD_MAX_BYTES) throw new ServerAdminError('El archivo pasa de 25 MB.', 413);
	writeFileSync(target.full, bytes);
	return { path: target.rel, size: bytes.length };
}
