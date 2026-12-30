/**
 * Reportes: validación de plantilla e interpolación como el service original.
 */
import { as_array, as_object, ok, type ImperiumDoc } from './envelope.ts';
import sharp from 'sharp';
import { CHAT_ATTACHMENT_MODELS, is_chat_row, without_chat_rows } from './chat-access.ts';
import { serve_attachment_bytes } from './media.ts';
import {
	build_report_qr_payload,
	prefetch_qr_data_urls,
	qr_data_url_cached,
	render_qr_img_tag,
} from './report-qr.ts';
import {
	code128_svg,
	collect_placeholder_uses,
	display_value,
	lookup,
	parse_template,
	render_nodes,
	uses_record_list,
	type RenderContext,
	type TemplateScope,
} from './report-template-engine.ts';
import type { ImperiumStore } from './store.ts';
import { pedidos_con_ruta, routes_by_contact, type ContactoRuta } from './contacto-rutas.ts';
import { con_consecutivo_vendedor } from './pedido-consecutivo-vendedor.ts';
import { is_pedido_resource } from './pedidos-fecha.ts';
import {
	PHYSICAL_DEVICE_KARDEX_FIELDS,
	physical_device_kardex,
	physical_device_promoted,
	physical_device_report_fields,
} from './physical-device-report.ts';

const STATIC_PLACEHOLDERS = new Set([
	'fecha_actual',
	'hora_actual',
	'timestamp_actual',
	'usuario_genera',
	'usuario_actual',
	'report_item_delimiter',
	'reporte_delimitador',
	'qr',
	'registros',
	'total_registros',
	'salto_de_pagina',
]);

export type ReportFieldLike = {
	field_name: string;
	is_reference?: boolean;
	is_array?: boolean;
	related_fields?: Array<{ field_name: string }>;
};

function to_kebab_model(raw: string) {
	return raw
		.replace(/^\/+/, '')
		.replace(/Model$/, '')
		.replace(/([a-z])([A-Z])/g, '$1-$2')
		.toLowerCase();
}

function to_pascal_model(kebab: string) {
	return kebab
		.split(/[-_]/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join('');
}

/** El front pide kebab; el original guarda el modelName Mongoose. */
export function expand_related_model_aliases(
	store: ImperiumStore,
	raw: string,
): string[] {
	const value = String(raw ?? '').trim();
	if (!value) return [];
	const aliases = new Set<string>([value]);
	const kebab = to_kebab_model(value);
	aliases.add(kebab);
	aliases.add(kebab.replace(/-/g, ''));
	aliases.add(to_pascal_model(kebab));
	const resolved =
		store.resource_for_model(value) ??
		store.resource_for_model(to_pascal_model(kebab)) ??
		(store.has(kebab) ? kebab : null);
	if (resolved) {
		aliases.add(resolved);
		aliases.add(to_pascal_model(resolved));
	}
	return [...aliases];
}

export function apply_report_list_where(
	store: ImperiumStore,
	where: Record<string, unknown>,
): Record<string, unknown> {
	const raw = where.related_model;
	if (typeof raw !== 'string' || !raw.trim()) return where;
	const aliases = expand_related_model_aliases(store, raw);
	if (aliases.length <= 1) return where;
	return { ...where, related_model: { in: aliases } };
}

export function extract_placeholders(template: string): string[] {
	if (!template) return [];
	return [...new Set(collect_placeholder_uses(template).map((use) => use.path))];
}

function path_allowed(fields: ReportFieldLike[], path: string): string | null {
	if (!path) return 'Placeholder vacío';
	if (STATIC_PLACEHOLDERS.has(path)) return null;
	if (fields.some((field) => field.field_name === path)) return null;
	const parts = path.split('.');
	if (parts.length === 1) {
		return `No existe el campo '${path}' en el modelo`;
	}
	const head = fields.find((field) => field.field_name === parts[0]);
	if (!head) return `No existe el campo '${parts[0]}' en el modelo`;
	const rest = parts.slice(1).join('.');
	const related = head.related_fields ?? [];
	if (related.some((item) => item.field_name === rest || item.field_name === parts[1])) {
		return null;
	}
	if (head.is_reference && ['name', 'description', '_id', 'id'].includes(parts[1]!)) {
		return null;
	}
	if (head.is_array) return null;
	if (!head.is_reference && !head.is_array) {
		return `El campo '${parts[0]}' no es una referencia en el modelo`;
	}
	return `No existe el campo '${path}' en el modelo`;
}

/** Dentro de `{{#each lista}}` valen los subcampos de cada elemento. */
function path_allowed_in_loops(
	fields: ReportFieldLike[],
	path: string,
	loops: string[],
): string | null {
	if (path === 'this' || path.startsWith('this.') || path.startsWith('@')) return null;
	if (path.startsWith('../')) return path_allowed_in_loops(fields, path.slice(3), loops.slice(0, -1));
	const at_root = path_allowed(fields, path);
	if (!at_root || !loops.length) return at_root;
	for (const loop of [...loops].reverse()) {
		if (loop === 'registros') return path_allowed(fields, path);
		const head = fields.find((field) => field.field_name === loop.split('.')[0]);
		const related = head?.related_fields ?? [];
		/* Arreglo sin forma conocida (JSON libre): no se puede validar. */
		if (!head || !related.length) return null;
		if (
			related.some(
				(item) =>
					item.field_name === path ||
					item.field_name === path.split('.')[0] ||
					item.field_name.startsWith(`${path}.`),
			)
		) {
			return null;
		}
	}
	return at_root;
}

export function validate_report_template(
	html: string,
	fields: ReportFieldLike[],
	model_name: string,
) {
	const uses = html ? collect_placeholder_uses(html) : [];
	const placeholders = [...new Set(uses.map((use) => use.path))];
	const seen = new Set<string>();
	const invalid_placeholders = uses
		.map((use) => {
			const reason = path_allowed_in_loops(fields, use.path, use.loops);
			if (!reason || seen.has(use.path)) return null;
			seen.add(use.path);
			return { placeholder: use.path, reason: `${reason} ${model_name}`.trim() };
		})
		.filter((issue): issue is { placeholder: string; reason: string } => Boolean(issue));
	return {
		is_valid: invalid_placeholders.length === 0,
		placeholders,
		invalid_placeholders,
		model_name,
	};
}

function runtime_value(path: string, now: Date, user_name: string): string | null {
	if (path === 'fecha_actual') {
		return now.toISOString().split('T')[0] ?? '';
	}
	if (path === 'hora_actual') {
		return now.toTimeString().split(' ')[0]?.replace(/:/g, '') ?? '';
	}
	if (path === 'timestamp_actual') {
		return `${now.toISOString().split('T')[0]}_${now.toTimeString().split(' ')[0]?.replace(/:/g, '')}`;
	}
	if (path === 'usuario_genera' || path === 'usuario_actual') return user_name;
	if (path === 'report_item_delimiter' || path === 'reporte_delimitador') {
		/* Misma grafía que la plantilla: delimiter_token() busca esa. */
		return `{{${path}}}`;
	}
	return null;
}

function extract_reference_id(value: unknown): string {
	if (value == null) return '';
	if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
	if (typeof value === 'object') {
		const rec = as_object(value);
		return String(rec._id ?? rec.id ?? '').trim();
	}
	return '';
}

function is_product_like_key(key: string): boolean {
	const name = String(key || '')
		.trim()
		.toLowerCase();
	return (
		name === 'product' ||
		name === 'product_id' ||
		name === 'producto' ||
		name === 'producto_id' ||
		name.endsWith('_product') ||
		name.endsWith('product_id')
	);
}

function collect_loose_product_ids(node: unknown, ids: Set<string>) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		node.forEach((item) => collect_loose_product_ids(item, ids));
		return;
	}
	for (const [key, value] of Object.entries(as_object(node))) {
		if (is_product_like_key(key)) {
			const id = extract_reference_id(value);
			const raw =
				typeof value === 'string' ||
				typeof value === 'number' ||
				(typeof value === 'object' &&
					value !== null &&
					!as_object(value).name &&
					!as_object(value).codigo);
			if (id && raw) ids.add(id);
		} else if (value && typeof value === 'object') {
			collect_loose_product_ids(value, ids);
		}
	}
}

function replace_loose_product_ids(node: unknown, by_id: Map<string, ImperiumDoc>) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		node.forEach((item) => replace_loose_product_ids(item, by_id));
		return;
	}
	const obj = as_object(node);
	for (const [key, value] of Object.entries(obj)) {
		if (is_product_like_key(key)) {
			const hydrated = by_id.get(extract_reference_id(value));
			if (hydrated) {
				obj[key] = hydrated;
				continue;
			}
		}
		if (value && typeof value === 'object') replace_loose_product_ids(value, by_id);
	}
}

export async function hydrate_loose_product_references_many(
	store: ImperiumStore,
	records: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
	if (!store.has('products') || !store.is_resource_installed('products') || !records.length) {
		return records;
	}
	const ids = new Set<string>();
	for (const record of records) collect_loose_product_ids(record, ids);
	if (!ids.size) return records;
	const by_id = new Map<string, ImperiumDoc>();
	const wanted = [...ids];
	for (let i = 0; i < wanted.length; i += 500) {
		const chunk = wanted.slice(i, i + 500);
		const { rows } = await store.find_many('products', {
			ids: chunk,
			take: chunk.length,
			include_inactive: true,
			populate: false,
			skip_total: true,
		});
		for (const row of rows) by_id.set(String(row._id), row);
	}
	if (!by_id.size) return records;
	for (const record of records) replace_loose_product_ids(record, by_id);
	return records;
}

export async function hydrate_loose_product_references(
	store: ImperiumStore,
	record: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const [hydrated] = await hydrate_loose_product_references_many(store, [record]);
	return hydrated ?? record;
}

/*
 * #510: el mismo adjunto (logo, firma) en cada registro del lote se leía y se
 * reducía con sharp una vez por registro. Se recuerda por render (`opts`).
 */
const attachment_cache = new WeakMap<object, Map<string, Promise<string>>>();

function attachment_data_url_cached(opts: InterpolateReportOpts, attach_id: string): Promise<string> {
	let cache = attachment_cache.get(opts);
	if (!cache) attachment_cache.set(opts, (cache = new Map()));
	let hit = cache.get(attach_id);
	if (!hit) cache.set(attach_id, (hit = attachment_data_url(opts.store, attach_id)));
	return hit;
}

async function attachment_data_url(store: ImperiumStore | undefined, attach_id: string) {
	if (!store?.has('attachment-management') || !attach_id) return '';
	const attach = await store.find_id('attachment-management', attach_id);
	// El render no conoce a quien pide el reporte: un adjunto del chat nunca entra.
	if (!attach || attach.is_active === false || CHAT_ATTACHMENT_MODELS.has(String(attach.related_model ?? ''))) {
		return '';
	}
	const served = await serve_attachment_bytes(attach);
	if (!served?.body?.length) return '';
	const image = await shrink_report_image(served.body, served.mime || 'image/jpeg');
	return `data:${image.mime};base64,${Buffer.from(image.body).toString('base64')}`;
}

/** Lado mayor de una imagen dentro del PDF: de sobra para imprimir a 300 dpi en 12 cm. */
const REPORT_IMAGE_MAX_PX = 1400;

/**
 * Una foto de celular (4000 px) metida tal cual hacía PDFs de varios MB por
 * una credencial. Se reduce y, si no tiene transparencia, va como JPEG.
 */
export async function shrink_report_image(
	body: Uint8Array,
	mime: string,
): Promise<{ body: Uint8Array; mime: string }> {
	if (!/^image\/(jpeg|png|webp|gif|avif|tiff)/i.test(mime)) return { body, mime };
	try {
		const source = sharp(body, { animated: false }).rotate();
		const meta = await source.metadata();
		const resized = source.resize({
			width: REPORT_IMAGE_MAX_PX,
			height: REPORT_IMAGE_MAX_PX,
			fit: 'inside',
			withoutEnlargement: true,
		});
		const fits =
			Math.max(meta.width ?? 0, meta.height ?? 0) <= REPORT_IMAGE_MAX_PX && (meta.orientation ?? 1) === 1;
		if (meta.hasAlpha) {
			if (fits) return { body, mime };
			return { body: await resized.png({ compressionLevel: 9 }).toBuffer(), mime: 'image/png' };
		}
		/* Chrome deja un JPEG tal cual dentro del PDF; WebP/PNG los guarda sin
		 * pérdida y una foto de 900 px pesaba 1.8 MB. */
		if (fits && /^image\/jpeg/i.test(mime)) return { body, mime };
		return { body: await resized.jpeg({ quality: 82, mozjpeg: true }).toBuffer(), mime: 'image/jpeg' };
	} catch {
		return { body, mime };
	}
}

export type InterpolateReportOpts = {
	store?: ImperiumStore;
	model_name?: string;
};

function render_context(
	user_name: string,
	now: Date,
	opts: InterpolateReportOpts,
	extra: Record<string, string> = {},
): RenderContext {
	return {
		runtime: (path) => (path in extra ? extra[path]! : runtime_value(path, now, user_name)),
		special: async (kind, path, scope) => {
			if (kind === 'qr') {
				/* Dentro de un #each el QR es del elemento, no del documento. */
				let target: TemplateScope | null = scope;
				while (target && (!target.data || typeof target.data !== 'object' || Array.isArray(target.data))) {
					target = target.parent;
				}
				const record = as_object(target?.data ?? {});
				try {
					const payload = build_report_qr_payload(record, opts.model_name, path || undefined);
					return render_qr_img_tag(await qr_data_url_cached(payload));
				} catch {
					return '';
				}
			}
			const value = lookup(scope, path);
			if (kind === 'barcode') {
				return code128_svg(display_value(value)) ?? '';
			}
			if (typeof value === 'string' && /^data:image\/[\w.+-]+;base64,/i.test(value)) {
				return `<img src="${value}" alt="${path}" style="max-width:100%;height:auto;display:block;margin:0 auto;" />`;
			}
			const attach_id = extract_reference_id(value);
			if (!attach_id) return '';
			try {
				const data_url = await attachment_data_url_cached(opts, attach_id);
				if (data_url.length > 50) {
					return `<img src="${data_url}" alt="${path}" style="max-width:100%;height:auto;display:block;margin:0 auto;" />`;
				}
			} catch {
				/* cae al aviso */
			}
			return '<span class="report-field-missing">Imagen no disponible</span>';
		},
	};
}

/*
 * #510: plantilla ya parseada por texto (el árbol no se modifica al pintar).
 * Un lote de 1 000 pedidos la parseaba 1 000 veces.
 */
const PARSED_TEMPLATES_MAX = 64;
const parsed_templates = new Map<string, ReturnType<typeof parse_template>>();

function parsed_template(template: string): ReturnType<typeof parse_template> {
	let nodes = parsed_templates.get(template);
	if (nodes) {
		parsed_templates.delete(template);
	} else {
		nodes = parse_template(template);
		if (parsed_templates.size >= PARSED_TEMPLATES_MAX) parsed_templates.delete(parsed_templates.keys().next().value!);
	}
	parsed_templates.set(template, nodes);
	return nodes;
}

/** ¿La plantilla pinta `{{qr}}` del registro (fuera de un #each)? */
function uses_record_qr(nodes: ReturnType<typeof parse_template>): boolean {
	for (const node of nodes) {
		if (node.kind === 'text') {
			if (/\{\{\s*qr\s*\}\}/.test(node.text)) return true;
		} else if (node.kind === 'if') {
			if (uses_record_qr(node.body) || uses_record_qr(node.otherwise)) return true;
		} else if (uses_record_qr(node.otherwise)) {
			return true;
		}
	}
	return false;
}

/** Lote: los QR de todos los registros se generan a la vez antes de pintar (mismos bytes). */
function prefetch_record_qrs(template: string, records: Record<string, unknown>[], opts: InterpolateReportOpts) {
	if (records.length < 2 || !uses_record_qr(parsed_template(template))) return;
	const payloads: string[] = [];
	for (const record of records) {
		try {
			payloads.push(build_report_qr_payload(record, opts.model_name, undefined));
		} catch {
			/* el render lo resuelve como siempre */
		}
	}
	prefetch_qr_data_urls(payloads);
}

export async function interpolate_report_template(
	template: string,
	record: Record<string, unknown>,
	user_name: string,
	now = new Date(),
	opts: InterpolateReportOpts = {},
): Promise<string> {
	if (!template) return '';
	return render_nodes(
		parsed_template(template),
		{ data: record, parent: null },
		render_context(user_name, now, opts),
	);
}

/** Un solo registro: el delimitador de lote no tiene a quién ceder el lugar. */
export function strip_report_delimiters(html: string): string {
	return html.replace(/\{\{\s*(?:report_item_delimiter|reporte_delimitador)\s*\}\}/g, '');
}

/** Plantilla de lista: se pinta una vez con todos los registros en `registros`. */
export async function interpolate_report_list(
	template: string,
	records: Record<string, unknown>[],
	user_name: string,
	now = new Date(),
	opts: InterpolateReportOpts = {},
): Promise<string> {
	const root = { ...(records[0] ?? {}), registros: records, total_registros: records.length };
	return render_nodes(
		parsed_template(template),
		{ data: root, parent: null },
		render_context(user_name, now, opts, { total_registros: String(records.length) }),
	);
}

/**
 * Ficha sin delimitador con varios registros: la plantilla se repite una vez
 * por registro, cada una en su propia hoja. Antes «Guardar como PDF» o la
 * impresión directa con varios pedidos marcados sacaba solo el primero.
 */
export const REPORT_RECORD_PAGE_BREAK = '<div class="imperium-report-record-break" style="break-after:page;page-break-after:always"></div>';

export function join_report_record_pieces(pieces: string[]): string {
	return pieces.join(REPORT_RECORD_PAGE_BREAK);
}

function delimiter_token(template: string): string {
	for (const token of ['{{report_item_delimiter}}', '{{reporte_delimitador}}']) {
		if (template.includes(token)) return token;
	}
	return '';
}

export async function interpolate_report_records(
	template: string,
	records: Record<string, unknown>[],
	user_name: string,
	now = new Date(),
	opts: InterpolateReportOpts = {},
	depth = 0,
): Promise<string> {
	if (uses_record_list(template)) {
		return interpolate_report_list(template, records, user_name, now, opts);
	}
	const token = delimiter_token(template);
	if (!token) {
		if (records.length <= 1) {
			return interpolate_report_template(template, records[0] ?? {}, user_name, now, opts);
		}
		prefetch_record_qrs(template, records, opts);
		const pieces: string[] = [];
		for (const record of records) {
			pieces.push(await interpolate_report_template(template, record, user_name, now, opts));
		}
		return join_report_record_pieces(pieces);
	}
	if (!records.length) return template.replaceAll(token, '');
	if (depth === 0) prefetch_record_qrs(template, records, opts);
	if (depth > 5000) {
		throw new Error(
			'La plantilla contiene un delimitador recursivo con demasiados niveles de expansión',
		);
	}
	const [current, ...rest] = records;
	const current_html = await interpolate_report_template(
		template,
		current ?? {},
		user_name,
		now,
		opts,
	);
	if (!rest.length) return current_html.replaceAll(token, '');
	const next_html = await interpolate_report_records(template, rest, user_name, now, opts, depth + 1);
	return current_html.replace(token, next_html);
}

/**
 * Campos de una referencia: los de la tabla destino, como los ofrece el
 * diseñador (`report_related_candidates`). Con solo name/description, guardar
 * el formato oficial del pedido fallaba en {{contacto.codigo}}, rfc, calle…
 * y la siembra los quitaba hasta dejar los bloques #if sin cerrar (#292).
 */
function reference_fields(store: ImperiumStore, reference_model: string): Array<{ field_name: string }> {
	const out = [{ field_name: 'name' }, { field_name: 'description' }, { field_name: 'is_active' }];
	let target: string | null = null;
	try {
		target = store.resource_for_model(reference_model) ?? null;
	} catch {
		target = null;
	}
	if (!target || !store.has(target)) return out;
	const seen = new Set(out.map((f) => f.field_name));
	for (const col of store.loc(target).columns) {
		if (!col.name || col.name.startsWith('_') || seen.has(col.name)) continue;
		seen.add(col.name);
		out.push({ field_name: col.name });
	}
	return out;
}

/**
 * Campos del pedido que no son columna ni salen en toda fila: `observaciones`
 * vive en el payload solo si se capturó y `ruta` se agrega al leer (#275/#292).
 * Sin pedidos con observaciones, el formato oficial no se podía guardar.
 */
const REPORT_PAYLOAD_FIELDS: Record<string, readonly string[]> = {
	pedidos: ['observaciones', 'ruta', 'consecutivo_vendedor'],
	'pedidos-surtir': ['observaciones', 'ruta', 'consecutivo_vendedor'],
};

function fields_from_store(store: ImperiumStore, resource: string): ReportFieldLike[] {
	const refs = store.field_refs(resource);
	const seen = new Set<string>();
	const fields: ReportFieldLike[] = [];
	const push = (field: ReportFieldLike) => {
		if (!field.field_name || seen.has(field.field_name)) return;
		seen.add(field.field_name);
		fields.push(field);
	};
	for (const name of ['name', 'description', 'is_active', ...(REPORT_PAYLOAD_FIELDS[resource] ?? [])]) {
		push({ field_name: name });
	}
	for (const col of store.loc(resource).columns) {
		const reference_model = refs[col.name];
		push({
			field_name: col.name,
			is_reference: Boolean(reference_model),
			is_array: col.pg === 'json' && !reference_model,
			related_fields: reference_model ? reference_fields(store, reference_model) : [],
		});
	}
	for (const [field_name, reference_model] of Object.entries(refs)) {
		push({
			field_name,
			is_reference: true,
			related_fields: reference_fields(store, reference_model),
		});
	}
	return fields;
}

export async function assert_report_template_write(
	store: ImperiumStore,
	incoming: ImperiumDoc,
) {
	const related_model = String(incoming.related_model ?? '').trim();
	const html_content = String(incoming.html_content ?? '').trim();
	if (!related_model || !html_content) return;
	let resource = '';
	try {
		const kebab = related_model
			.replace(/^\/+/, '')
			.replace(/Model$/, '')
			.replace(/([a-z])([A-Z])/g, '$1-$2')
			.toLowerCase();
		resource = store.has(kebab) ? kebab : store.has(related_model) ? related_model : '';
		if (!resource) {
			const hit = [...store.locs.keys()].find(
				(key) => key.replace(/-/g, '') === kebab.replace(/-/g, ''),
			);
			resource = hit ?? '';
		}
	} catch {
		resource = '';
	}
	if (!resource) return;
	const fields = [...fields_from_store(store, resource), ...(REPORT_VIRTUAL_FIELDS[resource] ?? [])];
	/* El diseñador ofrece también las claves que viven en el payload de las
	 * filas (no son columnas); validarlas solo contra columnas rechazaba al
	 * guardar campos que el propio diseñador había propuesto. */
	const known = new Set(fields.map((field) => field.field_name));
	const { rows } = await store.find_many(resource, {
		take: 200,
		include_inactive: true,
		populate: false,
		skip_total: true,
	});
	for (const row of rows) {
		for (const [key, value] of Object.entries(row)) {
			if (known.has(key) || key.startsWith('_')) continue;
			known.add(key);
			fields.push({ field_name: key, is_array: Array.isArray(value) });
		}
	}
	const validation = validate_report_template(html_content, fields, related_model);
	if (!validation.is_valid) {
		const issues = validation.invalid_placeholders
			.map((issue) => `{{${issue.placeholder}}}: ${issue.reason}`)
			.join(' | ');
		throw new Error(
			`La plantilla contiene placeholders inválidos para el modelo ${validation.model_name}. ${issues}`,
		);
	}
}

export function report_validation_ok(
	html: string,
	fields: ReportFieldLike[],
	model_name: string,
) {
	const validation = validate_report_template(html, fields, model_name);
	return ok(
		[validation],
		validation.is_valid
			? 'La plantilla es válida'
			: 'La plantilla contiene placeholders inválidos',
	);
}

/** Lo que se lee una sola vez por lote y no por página (rutas por cliente). */
type ReportRowsMemo = { routes?: Promise<Map<string, ContactoRuta[]>> };

/** Campos que el registro solo tiene al leerse (no guardados), para que el reporte los vea. */
async function report_rows(
	store: ImperiumStore,
	resource: string,
	rows: ImperiumDoc[],
	memo: ReportRowsMemo = {},
): Promise<ImperiumDoc[]> {
	if (resource === 'physical-device') return physical_device_report_rows(store, rows);
	if (!is_pedido_resource(resource) || !rows.length) return rows;
	memo.routes ??= routes_by_contact(store);
	return con_consecutivo_vendedor(store, await pedidos_con_ruta(store, rows, await memo.routes));
}

/**
 * Registros del lote por id, en el orden pedido (con repetidos), con una
 * consulta por bloque en vez de una por id (#510). Los `ref----…` siguen por
 * `find_id`. Sin filas del chat.
 */
export async function load_report_docs(store: ImperiumStore, resource: string, ids: string[]): Promise<ImperiumDoc[]> {
	const by_id = new Map<string, ImperiumDoc | null>();
	const plain = [...new Set(ids.filter((id) => !id.startsWith('ref----')))];
	for (let i = 0; i < plain.length; i += REPORT_IDS_BLOCK) {
		const block = plain.slice(i, i + REPORT_IDS_BLOCK);
		const { rows } = await store.find_many(resource, {
			ids: block,
			take: block.length,
			include_inactive: true,
			populate: false,
			skip_total: true,
		});
		for (const row of rows) by_id.set(String(row._id), row);
	}
	for (const id of new Set(ids.filter((id) => id.startsWith('ref----')))) {
		by_id.set(id, await store.find_id(resource, id));
	}
	const out: ImperiumDoc[] = [];
	for (const id of ids) {
		const doc = by_id.get(id);
		if (doc && !is_chat_row(resource, doc)) out.push(doc);
	}
	return out;
}

const REPORT_IDS_BLOCK = 200;

/**
 * Campos que solo existen al generar el reporte, por recurso (#337). El
 * validador los acepta aunque ninguna fila los tenga guardados.
 */
const REPORT_VIRTUAL_FIELDS: Record<string, ReportFieldLike[]> = {
	'physical-device': [
		{ field_name: 'disk_count' },
		{ field_name: 'ram_gb' },
		{ field_name: 'disk_total_gb' },
		{ field_name: 'vram_gb' },
		{ field_name: 'ultima_revision' },
		{
			field_name: 'kardex',
			is_array: true,
			related_fields: PHYSICAL_DEVICE_KARDEX_FIELDS.map((field_name) => ({ field_name })),
		},
	],
};

/** Dispositivos: GB legibles y su kárdex (historial sin ruido, antiguo → reciente). */
async function physical_device_report_rows(store: ImperiumStore, rows: ImperiumDoc[]): Promise<ImperiumDoc[]> {
	const has_history = store.has('document-change-history');
	const histories = has_history ? await physical_device_histories(store, rows) : new Map<string, ImperiumDoc[]>();
	const out: ImperiumDoc[] = [];
	for (const row of rows) {
		let kardex: ReturnType<typeof physical_device_kardex> = [];
		if (has_history && row._id) {
			kardex = physical_device_kardex((histories.get(String(row._id)) ?? []) as Record<string, unknown>[]);
		}
		const promoted = physical_device_promoted(row.raw_snapshot);
		out.push({ ...row, ...promoted, ...physical_device_report_fields({ ...row, ...promoted }), kardex });
	}
	return out;
}

const DEVICE_HISTORY_MAX = 500;

/**
 * Historial de varios dispositivos en una consulta (antes, una por dispositivo).
 * Cada uno conserva sus primeros 500 movimientos; si la consulta junta llega
 * al tope, esa página vuelve a la consulta por dispositivo para no recortar.
 */
async function physical_device_histories(store: ImperiumStore, rows: ImperiumDoc[]): Promise<Map<string, ImperiumDoc[]>> {
	const ids = [...new Set(rows.map((row) => String(row._id ?? '')).filter(Boolean))];
	const out = new Map<string, ImperiumDoc[]>();
	if (!ids.length) return out;
	const one = (documentId: unknown, take: number) =>
		store.find_many('document-change-history', {
			where: { documentId },
			take,
			include_inactive: true,
			sort: 'created_at:asc',
			populate: false,
			skip_total: true,
		});
	if (ids.length > 1) {
		const take = DEVICE_HISTORY_MAX * ids.length;
		const { rows: history } = await one({ in: ids }, take);
		if (history.length < take) {
			for (const entry of history) {
				const key = String(entry.documentId ?? '');
				const list = out.get(key);
				if (!list) out.set(key, [entry]);
				else if (list.length < DEVICE_HISTORY_MAX) list.push(entry);
			}
			return out;
		}
	}
	for (const id of ids) out.set(id, (await one(id, DEVICE_HISTORY_MAX)).rows);
	return out;
}

export async function* iter_report_record_pages(
	store: ImperiumStore,
	resource: string,
	body: Record<string, unknown>,
): AsyncGenerator<ImperiumDoc[]> {
	const mongo_match = without_chat_rows(resource, null);
	const memo: ReportRowsMemo = {};
	if (body.apply_to_all === true) {
		for await (const page of store.scan(resource, { page_size: 200, mongo_match })) {
			if (page.length) yield await report_rows(store, resource, page, memo);
		}
		return;
	}
	const ids = as_array(body.record_ids)
		.map((id) => String(id ?? '').trim())
		.filter(Boolean);
	const single = String(body.record_id ?? '').trim();
	if (single && !ids.includes(single)) ids.unshift(single);
	if (!ids.length) {
		const { rows } = await store.find_many(resource, {
			take: 1,
			sort: 'id:asc',
			populate: false,
			skip_total: true,
			mongo_match,
		});
		/* Sin poblar, {{departamento.name}} salía vacío en la ficha de prueba. */
		if (rows.length) yield await report_rows(store, resource, await store.populate_docs(resource, rows, { full: true }), memo);
		return;
	}
	for (let i = 0; i < ids.length; i += REPORT_IDS_BLOCK) {
		const chunk = await load_report_docs(store, resource, ids.slice(i, i + REPORT_IDS_BLOCK));
		if (!chunk.length) continue;
		yield await report_rows(store, resource, await store.populate_docs(resource, chunk, { full: true }), memo);
	}
}

const REPORT_LIST_MAX_RECORDS = 5000;

export async function render_report_from_pages(
	store: ImperiumStore,
	template: string,
	pages: AsyncIterable<ImperiumDoc[]>,
	user_name: string,
	now: Date,
	opts: InterpolateReportOpts,
): Promise<{ html: string; count: number; first: Record<string, unknown> | null }> {
	if (uses_record_list(template)) {
		const records: Record<string, unknown>[] = [];
		for await (const page of pages) {
			records.push(
				...(await hydrate_loose_product_references_many(
					store,
					page.map((row) => as_object(row)),
				)),
			);
			if (records.length > REPORT_LIST_MAX_RECORDS) {
				throw new Error(
					`El reporte de lista admite hasta ${REPORT_LIST_MAX_RECORDS} registros; filtra la lista antes de generarlo.`,
				);
			}
		}
		if (!records.length) return { html: '', count: 0, first: null };
		return {
			html: await interpolate_report_list(template, records, user_name, now, opts),
			count: records.length,
			first: records[0]!,
		};
	}
	const token = delimiter_token(template);
	let html = '';
	const pieces: string[] = [];
	let count = 0;
	let first: Record<string, unknown> | null = null;
	for await (const page of pages) {
		const hydrated = await hydrate_loose_product_references_many(
			store,
			page.map((row) => as_object(row)),
		);
		prefetch_record_qrs(template, hydrated, opts);
		for (const record of hydrated) {
			count += 1;
			if (!first) first = record;
			const piece = await interpolate_report_template(template, record, user_name, now, opts);
			if (!token) {
				pieces.push(piece);
				continue;
			}
			html = count === 1 ? piece : html.replace(token, piece);
		}
	}
	if (!count || !first) {
		return { html: '', count: 0, first: null };
	}
	if (!token) {
		// Sin delimitador: la ficha se repite por registro, una hoja cada una.
		return { html: join_report_record_pieces(pieces), count, first };
	}
	return { html: html.replaceAll(token, ''), count, first };
}

export async function resolve_report_records(
	store: ImperiumStore,
	resource: string,
	body: Record<string, unknown>,
): Promise<ImperiumDoc[]> {
	if (body.apply_to_all === true) {
		throw new Error('apply_to_all must stream via iter_report_record_pages');
	}
	const out: ImperiumDoc[] = [];
	for await (const page of iter_report_record_pages(store, resource, body)) {
		out.push(...page);
	}
	return out;
}
