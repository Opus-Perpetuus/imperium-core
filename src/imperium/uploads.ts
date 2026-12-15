/**
 * Persistencia de adjuntos: mismo contrato que multer + AttachmentManagementService.
 * El front manda multipart (`File` + `imperium-sic__data__`); sin esto el SQL
 * serializa el File a `{}` y GET /media no tiene bytes.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { CHAT_ATTACHMENT_MODELS, is_chat_attachment } from './chat-access.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const MIME_PERMITIDOS = new Set([
	'image/jpeg',
	'image/png',
	'image/gif',
	'image/webp',
	'image/bmp',
	'image/tiff',
	'image/svg+xml',
	'application/pdf',
	'application/msword',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	'application/vnd.ms-excel',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	'text/plain',
	'text/csv',
	'application/zip',
	'application/x-rar-compressed',
]);

const EXT_PERMITIDAS = new Set([
	'jpg',
	'jpeg',
	'png',
	'gif',
	'webp',
	'bmp',
	'tiff',
	'tif',
	'svg',
	'pdf',
	'doc',
	'docx',
	'xls',
	'xlsx',
	'txt',
	'csv',
	'zip',
	'rar',
]);

// El chat también manda notas de voz y video.
const MIME_PERMITIDOS_CHAT = new Set([
	...MIME_PERMITIDOS,
	'audio/webm',
	'audio/ogg',
	'audio/mpeg',
	'audio/mp4',
	'audio/x-m4a',
	'audio/aac',
	'audio/wav',
	'audio/x-wav',
	'video/webm',
	'video/ogg',
	'video/mp4',
	'video/quicktime',
	'video/3gpp',
]);

const EXT_PERMITIDAS_CHAT = new Set([
	...EXT_PERMITIDAS,
	'webm',
	'weba',
	'ogg',
	'oga',
	'opus',
	'mp3',
	'm4a',
	'aac',
	'wav',
	'mp4',
	'm4v',
	'mov',
	'3gp',
]);

const LIMITE_IMAGEN = 10 * 1024 * 1024;
const LIMITE_OTROS = 50 * 1024 * 1024;
const IMAGEN_ANCHO_MAXIMO = 4000;
const IMAGEN_ALTO_MAXIMO = 4000;
const IMAGEN_TIMEOUT_MS = 30_000;
export const FILE_READINESS_PROCESSING = 'processing';
export const FILE_READINESS_USABLE = 'usable';

const EXTS_OPTIMIZABLES = new Set([
	'jpg',
	'jpeg',
	'jpe',
	'jif',
	'jfif',
	'jfi',
	'pjpeg',
	'pjp',
	'png',
	'gif',
	'webp',
	'bmp',
	'tiff',
	'tif',
]);

export function resolve_upload_folders(): string[] {
	return [
		process.env.MULTER_UPLOAD_FOLDER,
		writable_upload_folder(),
		'/home/uploads',
	].filter((p, i, all): p is string => Boolean(p) && all.indexOf(p) === i);
}

export function writable_upload_folder(): string {
	const env = process.env.MULTER_UPLOAD_FOLDER?.trim();
	if (env) return env;
	const legacy = join(import.meta.dir, '../../../../backend/uploads');
	if (existsSync(legacy)) return legacy;
	return join(import.meta.dir, '../../../../var/uploads');
}

/** `name_stored` sale de la base: solo vale como archivo directo de la carpeta, nunca como ruta. */
export function upload_file_path(folder: string, stored: string): string | null {
	const root = resolve(folder);
	const full = resolve(root, stored);
	return dirname(full) === root ? full : null;
}

const RECORDING_PART = /^[a-f0-9]{24}\.part$/;

/** Una grabación por fragmentos se arma en `<carpeta>/recordings/<rid>.part` hasta terminarla. */
function recording_part_path(recording_id: string): string {
	return join(writable_upload_folder(), 'recordings', `${recording_id}.part`);
}

export function start_recording_part(recording_id: string): void {
	const path = recording_part_path(recording_id);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, new Uint8Array());
}

export function append_recording_part(recording_id: string, bytes: Uint8Array): void {
	appendFileSync(recording_part_path(recording_id), bytes);
}

/**
 * La grabación terminada pasa a la carpeta de subidas como cualquier archivo (`name_stored`) sin
 * cargarla en memoria: se renombra en el mismo disco.
 */
export function finish_recording_part(recording_id: string): { name_stored: string; bytes: number } {
	const name_stored = crypto.randomUUID();
	const target = join(writable_upload_folder(), name_stored);
	renameSync(recording_part_path(recording_id), target);
	return { name_stored, bytes: statSync(target).size };
}

export function discard_recording_part(recording_id: string): void {
	const path = recording_part_path(recording_id);
	if (existsSync(path)) unlinkSync(path);
}

/** Las partes que nadie terminó: más viejas que `before_ms` y fuera de `live`. */
export function discard_stale_recording_parts(before_ms: number, live: Set<string>): number {
	const folder = join(writable_upload_folder(), 'recordings');
	if (!existsSync(folder)) return 0;
	let removed = 0;
	for (const name of readdirSync(folder)) {
		if (!RECORDING_PART.test(name) || live.has(name.slice(0, -'.part'.length))) continue;
		const path = join(folder, name);
		if (statSync(path).mtimeMs >= before_ms) continue;
		unlinkSync(path);
		removed++;
	}
	return removed;
}

export function is_upload(value: unknown): value is Blob {
	if (value == null || typeof value !== 'object') return false;
	if (typeof File !== 'undefined' && value instanceof File) return true;
	if (typeof Blob !== 'undefined' && value instanceof Blob) return true;
	return false;
}

export const ATTACHMENT_SERVER_FIELDS = [
	'name_stored',
	'base64',
	'data',
	'filename',
	'related_model',
	'related_record_id',
	'field',
	'index_if_is_array',
	'inside_array',
	'created_by_id',
];

export async function apply_uploads(
	store: ImperiumStore,
	resource: string,
	doc: ImperiumDoc,
	actor: ImperiumDoc | null,
	opts: { method?: string; record_id?: string; previous?: ImperiumDoc | null } = {},
): Promise<ImperiumDoc> {
	const out: ImperiumDoc = { ...doc };
	delete out['imperium-sic__data__'];
	const actor_id = String(actor?._id ?? actor?.id ?? '').trim();
	const record_id = String(opts.record_id ?? out._id ?? out.id ?? '').trim();
	const replacing = ['PUT', 'PATCH'].includes(String(opts.method ?? '').toUpperCase());

	if (resource === 'attachment-management') {
		const file = take_upload(out, 'file') ?? first_upload(out);
		// El servidor decide qué archivo sirve la fila, a qué registro pertenece y quién la subió:
		// assert_attachment_access confía en ese vínculo y un adjunto del chat solo nace por sus rutas.
		for (const key of ATTACHMENT_SERVER_FIELDS) delete out[key];
		if (file) {
			const saved = await persist_blob(file, {
				related_model: 'AttachmentManagement',
				field: 'file',
			});
			const name = filename_without_extension(file_name(file));
			const fallback = String(out.name ?? '').trim() || name || 'archivo';
			out.name = name.length >= 4 ? name : fallback;
			if (String(out.name).length < 4) out.name = `file-${out.name}`;
			out.name_stored = saved.filename;
			out.mimetype = saved.mime;
			out.file_ext = saved.ext;
			out.size_in_kb = saved.bytes.length / 1024;
			out.file_readiness = saved.file_readiness;
			out.created_by_id = actor_id;
			out.related_model = 'AttachmentManagement';
			out.field = 'file';
			out.is_active = out.is_active !== false;
		} else if (!replacing) {
			throw new Error('No se ha subido un archivo');
		}
		strip_uploads(out);
		return out;
	}

	for (const [key, value] of Object.entries(out)) {
		if (is_upload(value)) {
			if (replacing) {
				await delete_attachments_of(store, opts.previous?.[key]);
			}
			const att = await persist_upload_as_attachment(store, value, {
				actor_id,
				related_model: resource,
				related_record_id: record_id,
				field: key,
				index_if_is_array: 0,
				inside_array: false,
			});
			out[key] = String(att._id);
			continue;
		}
		if (replacing && is_cleared_attachment(value)) {
			await delete_attachments_of(store, opts.previous?.[key]);
			out[key] = Array.isArray(value) ? [] : '';
			continue;
		}
		if (!Array.isArray(value)) continue;
		const next: unknown[] = [];
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			if (!is_upload(item)) {
				next.push(item);
				continue;
			}
			if (replacing) {
				const prev_list = as_list(opts.previous?.[key]);
				await delete_attachments_of(store, prev_list[i]);
			}
			const att = await persist_upload_as_attachment(store, item, {
				actor_id,
				related_model: resource,
				related_record_id: record_id,
				field: `${key}[${i}]`,
				index_if_is_array: i,
				inside_array: true,
			});
			next.push(String(att._id));
		}
		out[key] = next;
	}
	return out;
}

export async function link_attachments_to_record(
	store: ImperiumStore,
	resource: string,
	doc: ImperiumDoc,
): Promise<void> {
	if (!store.has('attachment-management')) return;
	const record_id = String(doc._id ?? doc.id ?? '').trim();
	if (!record_id) return;
	for (const value of Object.values(doc)) {
		for (const id of attachment_ids_of(value)) {
			const att = await store.find_id('attachment-management', id);
			if (!att) continue;
			if (String(att.related_record_id ?? '').trim()) continue;
			const model = String(att.related_model ?? '');
			if (model && model !== resource) continue;
			await store.update('attachment-management', id, {
				related_record_id: record_id,
				related_model: resource,
			});
		}
	}
}

function take_upload(doc: ImperiumDoc, key: string): Blob | null {
	const value = doc[key];
	if (!is_upload(value)) return null;
	delete doc[key];
	return value;
}

function first_upload(doc: ImperiumDoc): Blob | null {
	for (const [key, value] of Object.entries(doc)) {
		if (!is_upload(value)) continue;
		delete doc[key];
		return value;
	}
	return null;
}

function strip_uploads(doc: ImperiumDoc) {
	for (const [key, value] of Object.entries(doc)) {
		if (is_upload(value)) delete doc[key];
	}
}

export async function persist_upload_as_attachment(
	store: ImperiumStore,
	file: Blob,
	meta: {
		actor_id: string;
		related_model: string;
		related_record_id: string;
		field: string;
		index_if_is_array: number;
		inside_array: boolean;
		/** Subida del chat aún sin ligar a un mensaje (`payload.chatUpload`). */
		chat_upload?: ImperiumDoc;
	},
): Promise<ImperiumDoc> {
	if (!store.has('attachment-management')) {
		throw new Error('Sin adjuntos');
	}
	const saved = await persist_blob(file, {
		related_model: meta.related_model,
		field: meta.field,
	});
	const name = filename_without_extension(file_name(file));
	let created: ImperiumDoc;
	try {
		created = await store.insert('attachment-management', {
			name: name.length >= 4 ? name : `file-${name ? name : 'adjunto'}`,
			name_stored: saved.filename,
			mimetype: saved.mime,
			file_ext: saved.ext,
			size_in_kb: saved.bytes.length / 1024,
			file_readiness: saved.file_readiness,
			created_by_id: meta.actor_id,
			related_model: meta.related_model,
			related_record_id: meta.related_record_id,
			field: meta.field,
			index_if_is_array: meta.index_if_is_array,
			inside_array: meta.inside_array,
			is_active: true,
			...(meta.chat_upload ? { chatUpload: meta.chat_upload } : {}),
		});
	} catch (error) {
		pending_optimize.delete(saved.filename);
		const path = join(writable_upload_folder(), saved.filename);
		try {
			unlinkSync(path);
		} catch (unlink_error) {
			if ((unlink_error as { code?: string }).code !== 'ENOENT') throw unlink_error;
		}
		throw error;
	}
	bind_deferred_image_optimize(store, created);
	return created;
}

type SavedBlob = {
	filename: string;
	bytes: Buffer;
	mime: string;
	ext: string;
	file_readiness: typeof FILE_READINESS_PROCESSING | typeof FILE_READINESS_USABLE;
};

type DeferredImageJob = {
	store: ImperiumStore;
	attachment_id: string;
	path: string;
	field: string;
	filename: string;
};

const pending_optimize = new Map<string, { path: string; field: string }>();
const optimize_queue: DeferredImageJob[] = [];
let optimize_drain: Promise<void> = Promise.resolve();
let optimize_scheduled = false;

async function persist_blob(
	file: Blob,
	opts: { related_model: string; field?: string },
): Promise<SavedBlob> {
	const name = file_name(file);
	const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
	const bytes = Buffer.from(await file.arrayBuffer());
	if (!bytes.length) throw new Error('No se ha subido un archivo');
	const mime = content_mime(bytes, (file.type || 'application/octet-stream').toLowerCase());
	validate_upload(ext, mime, file.size, opts.related_model);
	if (should_defer_image_optimize(ext, mime)) {
		await assert_upload_image(bytes);
	}
	const filename = crypto.randomUUID();
	const folder = writable_upload_folder();
	mkdirSync(folder, { recursive: true });
	const path = join(folder, filename);
	writeFileSync(path, bytes);
	if (!should_defer_image_optimize(ext, mime)) {
		return {
			filename,
			bytes,
			mime,
			ext,
			file_readiness: FILE_READINESS_USABLE,
		};
	}
	pending_optimize.set(filename, { path, field: opts.field ?? '' });
	return {
		filename,
		bytes,
		mime,
		ext,
		file_readiness: FILE_READINESS_PROCESSING,
	};
}

function should_defer_image_optimize(ext: string, mime: string): boolean {
	const is_image = mime.startsWith('image/') || EXTS_OPTIMIZABLES.has(ext);
	return is_image && ext !== 'svg' && EXTS_OPTIMIZABLES.has(ext);
}

export function bind_deferred_image_optimize(store: ImperiumStore, doc: ImperiumDoc): void {
	const filename = String(doc.name_stored ?? '').trim();
	const attachment_id = String(doc._id ?? doc.id ?? '').trim();
	if (!filename || !attachment_id) return;
	const pending = pending_optimize.get(filename);
	if (!pending) return;
	pending_optimize.delete(filename);
	optimize_queue.push({
		store,
		attachment_id,
		path: pending.path,
		field: pending.field,
		filename,
	});
	schedule_image_optimize_drain();
}

export function when_deferred_image_optimize_idle(): Promise<void> {
	return optimize_drain;
}

const RECOVERY_PAGE = 200;

export async function recover_orphan_processing_uploads(
	store: ImperiumStore,
): Promise<number> {
	if (!store.has('attachment-management')) return 0;
	const seen = new Set<string>();
	let recovered = 0;
	for (;;) {
		const { rows } = await store.find_many('attachment-management', {
			where: { file_readiness: FILE_READINESS_PROCESSING },
			include_inactive: true,
			take: RECOVERY_PAGE,
			skip: 0,
			populate: false,
			skip_total: true,
		});
		if (!rows.length) break;
		let progressed = 0;
		for (const row of rows) {
			if (String(row.file_readiness ?? '') !== FILE_READINESS_PROCESSING) continue;
			const id = String(row._id ?? row.id ?? '').trim();
			if (!id || seen.has(id)) continue;
			seen.add(id);
			try {
				const saved = await store.update('attachment-management', id, {
					file_readiness: FILE_READINESS_USABLE,
				});
				if (!saved || String(saved.file_readiness ?? '') !== FILE_READINESS_USABLE) {
					continue;
				}
				recovered++;
				progressed++;
			} catch (error) {
				console.error(
					`[uploads] adjunto en processing no se pudo marcar usable: ${error_message(error)}`,
				);
			}
		}
		if (!progressed || rows.length < RECOVERY_PAGE) break;
	}
	return recovered;
}

async function assert_upload_image(bytes: Buffer): Promise<void> {
	let metadata: sharp.Metadata;
	try {
		metadata = await sharp(bytes).metadata();
	} catch {
		throw upload_rejected('El archivo no es una imagen válida');
	}
	if (!metadata.format || !metadata.width || !metadata.height) {
		throw upload_rejected('El archivo no es una imagen válida');
	}
}

function upload_rejected(message: string): Error {
	const error = new Error(message) as Error & { status: number };
	error.status = 400;
	return error;
}

function schedule_image_optimize_drain(): void {
	if (optimize_scheduled) return;
	optimize_scheduled = true;
	optimize_drain = new Promise((resolve) => {
		setTimeout(() => {
			void drain_image_optimize_queue().finally(() => {
				optimize_scheduled = false;
				resolve();
				if (optimize_queue.length) schedule_image_optimize_drain();
			});
		}, 0);
	});
}

async function drain_image_optimize_queue(): Promise<void> {
	let job = optimize_queue.shift();
	while (job) {
		try {
			await run_deferred_image_optimize(job);
		} catch (error) {
			console.error(`[uploads] optimización de imagen diferida: ${error_message(error)}`);
			await mark_image_usable(job).catch(() => undefined);
		}
		job = optimize_queue.shift();
	}
}

async function run_deferred_image_optimize(job: DeferredImageJob): Promise<void> {
	const doc = await job.store.find_id('attachment-management', job.attachment_id);
	if (!doc || doc.is_active === false) return;
	if (String(doc.name_stored ?? '') !== job.filename) return;
	if (!existsSync(job.path)) {
		await mark_image_usable(job);
		return;
	}
	try {
		const optimized = await convert_image_to_webp(job.path, job.field);
		const current = await job.store.find_id('attachment-management', job.attachment_id);
		if (!current || current.is_active === false) return;
		if (String(current.name_stored ?? '') !== job.filename) return;
		if (!optimized) {
			await mark_image_usable(job);
			return;
		}
		await job.store.update('attachment-management', job.attachment_id, {
			mimetype: 'image/webp',
			file_ext: 'webp',
			size_in_kb: optimized.bytes / 1024,
			file_readiness: FILE_READINESS_USABLE,
		});
	} catch (error) {
		unlink_result(job.path);
		await mark_image_usable(job);
		console.error(`[uploads] se conserva el original: ${error_message(error)}`);
	}
}

async function mark_image_usable(job: DeferredImageJob): Promise<void> {
	const doc = await job.store.find_id('attachment-management', job.attachment_id);
	if (!doc || doc.is_active === false) return;
	if (String(doc.name_stored ?? '') !== job.filename) return;
	if (String(doc.file_readiness ?? '') === FILE_READINESS_USABLE) return;
	await job.store.update('attachment-management', job.attachment_id, {
		file_readiness: FILE_READINESS_USABLE,
	});
}

async function convert_image_to_webp(
	path: string,
	field: string,
): Promise<{ bytes: number } | null> {
	const metadata = await sharp(path).metadata();
	const withoutEnlargement = Boolean(
		metadata.width &&
			metadata.height &&
			metadata.width < IMAGEN_ANCHO_MAXIMO &&
			metadata.height < IMAGEN_ALTO_MAXIMO,
	);
	const pipeline = sharp(path).resize({
		width: IMAGEN_ANCHO_MAXIMO,
		height: IMAGEN_ALTO_MAXIMO,
		fit: 'inside',
		withoutEnlargement,
	});
	const lossless = field.toLowerCase().includes('signature');
	const result_path = `${path}.result`;
	const encoded = lossless
		? pipeline.webp({ lossless: true, quality: 100 })
		: pipeline.webp({ quality: 70 });
	try {
		const info = await with_timeout(encoded.toFile(result_path), IMAGEN_TIMEOUT_MS);
		renameSync(result_path, path);
		return { bytes: info.size };
	} catch (error) {
		unlink_result(path);
		throw error;
	}
}

function error_message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function unlink_result(path: string): void {
	const result_path = `${path}.result`;
	if (!existsSync(result_path)) return;
	try {
		unlinkSync(result_path);
	} catch {
		return;
	}
}

function with_timeout<T>(work: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('Timeout en procesamiento de imagen')), ms);
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function is_cleared_attachment(value: unknown): boolean {
	if (value === '') return true;
	if (Array.isArray(value) && value.length === 0) return true;
	return false;
}

function as_list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function attachment_ids_of(value: unknown): string[] {
	if (typeof value === 'string' && /^[a-f0-9]{16,}$/i.test(value.trim())) {
		return [value.trim()];
	}
	if (Array.isArray(value)) return value.flatMap(attachment_ids_of);
	if (value && typeof value === 'object') {
		const id = String((value as { _id?: unknown })._id ?? '');
		return attachment_ids_of(id);
	}
	return [];
}

export async function delete_attachments_of(store: ImperiumStore, value: unknown): Promise<void> {
	if (!store.has('attachment-management')) return;
	for (const id of attachment_ids_of(value)) {
		const att = await store.find_id('attachment-management', id);
		// Otro registro puede apuntar a un adjunto del chat; vaciar su campo no lo borra.
		if (!att || is_chat_attachment(att)) continue;
		const stored = String(att.name_stored ?? '').trim();
		if (stored) {
			for (const folder of resolve_upload_folders()) {
				const full = upload_file_path(folder, stored);
				if (full && existsSync(full)) unlinkSync(full);
			}
		}
		await store.remove('attachment-management', id);
	}
}

function validate_upload(
	ext: string,
	mime: string,
	size: number,
	related_model: string,
) {
	const chat = CHAT_ATTACHMENT_MODELS.has(related_model);
	const exts = chat ? EXT_PERMITIDAS_CHAT : EXT_PERMITIDAS;
	const mimes = chat ? MIME_PERMITIDOS_CHAT : MIME_PERMITIDOS;
	const essence = mime.split(';')[0]!.trim();
	if (essence === 'text/html') throw new Error(`Tipo MIME no permitido: ${essence}`);
	const image = essence.startsWith('image/') || exts.has(ext);
	if (!image) {
		if (ext && !exts.has(ext)) {
			throw new Error(`Extensión de archivo no permitida: ${ext}`);
		}
		if (!mimes.has(essence)) {
			throw new Error(`Tipo MIME no permitido: ${mime}`);
		}
	}
	const limit = mime.startsWith('image/') ? LIMITE_IMAGEN : LIMITE_OTROS;
	if (size > limit) {
		throw new Error(`Archivo demasiado grande. Límite: ${limit / (1024 * 1024)}MB`);
	}
}

/** Firmas al inicio del archivo; `offset` cuenta desde el byte 0. */
const FIRMAS: { mime: string; offset: number; bytes: number[] }[] = [
	{ mime: 'image/png', offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
	{ mime: 'image/jpeg', offset: 0, bytes: [0xff, 0xd8, 0xff] },
	{ mime: 'image/gif', offset: 0, bytes: [0x47, 0x49, 0x46, 0x38] },
	{ mime: 'image/bmp', offset: 0, bytes: [0x42, 0x4d] },
	{ mime: 'image/tiff', offset: 0, bytes: [0x49, 0x49, 0x2a, 0x00] },
	{ mime: 'image/tiff', offset: 0, bytes: [0x4d, 0x4d, 0x00, 0x2a] },
	{ mime: 'application/pdf', offset: 0, bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
	{ mime: 'application/zip', offset: 0, bytes: [0x50, 0x4b, 0x03, 0x04] },
	{ mime: 'application/x-rar-compressed', offset: 0, bytes: [0x52, 0x61, 0x72, 0x21] },
	{ mime: 'application/msword', offset: 0, bytes: [0xd0, 0xcf, 0x11, 0xe0] },
	{ mime: 'video/webm', offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] },
	{ mime: 'audio/ogg', offset: 0, bytes: [0x4f, 0x67, 0x67, 0x53] },
	{ mime: 'audio/mpeg', offset: 0, bytes: [0x49, 0x44, 0x33] },
	{ mime: 'video/mp4', offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] },
];

/** Tipos que comparten contenedor: si el cliente declaró uno y llegó el otro, se respeta el suyo. */
const MISMO_CONTENEDOR: Record<string, string[]> = {
	'image/jpeg': ['image/jpg', 'image/pjpeg'],
	'application/zip': [
		'application/x-zip-compressed',
		'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
		'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	],
	'application/x-rar-compressed': ['application/vnd.rar'],
	'application/msword': ['application/vnd.ms-excel'],
	'video/webm': ['audio/webm'],
	'audio/ogg': ['video/ogg', 'audio/opus'],
	'audio/mpeg': ['audio/mp3'],
	'video/mp4': ['audio/mp4', 'audio/x-m4a', 'audio/aac', 'video/quicktime', 'video/3gpp', 'audio/3gpp'],
	'audio/wav': ['audio/x-wav', 'audio/wave'],
	'image/webp': [],
};

const MARKUP = /^\s*<(?:!doctype\s+html|html|head|body|script|iframe|svg|\?xml)[\s>/]/i;

/**
 * El tipo sale de los bytes, no del que declara el cliente: un HTML subido como `image/png`
 * queda como `text/html` y el filtro de tipos lo rechaza.
 */
function content_mime(bytes: Uint8Array, declared: string): string {
	const detected = sniff_mime(bytes);
	const essence = declared.split(';')[0]!.trim();
	if (detected) {
		return essence === detected || MISMO_CONTENEDOR[detected]?.includes(essence) ? declared : detected;
	}
	// Formatos binarios sin su firma no son lo que dicen.
	if (/^(image\/(?!svg)|audio\/|video\/)|^application\/pdf$/.test(essence)) return 'application/octet-stream';
	return declared;
}

function sniff_mime(bytes: Uint8Array): string | null {
	const head = Buffer.from(bytes.subarray(0, 512));
	const ascii = (start: number, end: number) => head.subarray(start, end).toString('latin1');
	if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
	if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
	if (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) {
		return (head[1]! & 0x06) === 0 ? 'audio/aac' : 'audio/mpeg';
	}
	for (const firma of FIRMAS) {
		if (firma.bytes.every((byte, i) => head[firma.offset + i] === byte)) return firma.mime;
	}
	const text = head.toString('utf8').replace(/^\uFEFF/, '');
	if (MARKUP.test(text)) return /<svg[\s>]/i.test(text) ? 'image/svg+xml' : 'text/html';
	return null;
}

function file_name(file: Blob): string {
	if (typeof File !== 'undefined' && file instanceof File && file.name) {
		return file.name;
	}
	return 'archivo';
}

function filename_without_extension(name: string): string {
	const i = name.lastIndexOf('.');
	return i > 0 ? name.slice(0, i) : name;
}
