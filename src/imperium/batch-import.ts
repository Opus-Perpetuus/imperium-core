/**
 * Importación masiva: mismo envelope y resolución de `*_name*` que el
 * `$Service.batch` original.
 */
import { as_array, as_object, type ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

/** Conteos vivos de una importación. El trabajo en segundo plano los publica mientras corre. */
export type BatchImportProgress = {
	total: number;
	procesados: number;
	created: number;
	updated: number;
	failed: number;
	warnings: number;
};

const AUTOMATIC_MATCH = new Set(['_id', 'name', 'description']);

/**
 * Llave natural que también se busca en automático. En productos el código es
 * lo que identifica la fila: sin esto la vista previa marcaba «Crear» el 1262
 * hasta elegir «Campo adicional = codigo» y quien no lo elegía duplicaba (#294).
 */
const AUTOMATIC_NATURAL_KEYS: Record<string, readonly string[]> = {
	products: ['codigo'],
	'inventory-internal-location': ['codigo'],
};

/** Coincidencia de varias columnas. Existencias y mínimos no tienen un código único. */
const AUTOMATIC_COMPOSITE_KEYS: Record<string, readonly string[]> = {
	'inventory-stock-quant': ['producto_codigo', 'ubicacion_codigo'],
	'inventory-stock-level': ['producto_codigo', 'almacen_codigo'],
};

const COMPOSITE_LOT_FIELDS = ['lote', 'lote_codigo'] as const;

export async function run_batch_import(params: {
	store: ImperiumStore;
	resource: string;
	rows: unknown[];
	match_field: string | null;
	persist_create: (doc: ImperiumDoc) => Promise<ImperiumDoc>;
	persist_update: (id: string, doc: ImperiumDoc) => Promise<ImperiumDoc | null>;
	/**
	 * Validación de alta sin guardar (#506): la simulación la corre en cada fila
	 * «Crear» para avisar lo que «Cargar» rechazaría (p. ej. sin nombre). Lanza
	 * con `field_errors` o un mensaje.
	 */
	validate_create?: (doc: ImperiumDoc) => void;
	/** Simulación (#458): misma preparación y coincidencia, sin persistir. */
	dry_run?: boolean;
	/**
	 * En `products`, llenar `familia` y `atributos_json.talla` desde el nombre
	 * «<Grupo> talla <T>» cuando la fila no los trae. Por defecto sí en products.
	 */
	derive_variant_from_name?: boolean;
	lista_id?: string | null;
	row_numbers?: unknown[];
	/** Cada fila, también las que fallan. No cambia el resultado; solo informa el avance. */
	on_progress?: (progress: BatchImportProgress) => void;
}): Promise<Record<string, unknown>> {
	if (params.resource === 'lista-de-precios') {
		return run_price_list_flat_import(params);
	}
	const requested = text(params.match_field);
	if (requested && !AUTOMATIC_MATCH.has(requested) && !allowed_match_field(params.store, params.resource, requested)) {
		throw new Error(
			`El campo '${requested}' no está habilitado para coincidencia exacta en importación masiva.`,
		);
	}

	const success: Array<Record<string, unknown>> = [];
	const errors: Array<Record<string, unknown>> = [];
	const warnings: Array<Record<string, unknown>> = [];
	// Un mismo código en este archivo: la segunda fila actualiza la que acaba de crearse,
	// aunque la lectura todavía no la vea (no hay índice único garantizado en caliente).
	const created_by_code = new Map<string, string>();
	const tally: BatchImportProgress = {
		total: params.rows.length,
		procesados: 0,
		created: 0,
		updated: 0,
		failed: 0,
		warnings: 0,
	};
	const report = (kind: 'create' | 'update' | 'failed', warned: boolean) => {
		tally.procesados += 1;
		if (kind === 'failed') tally.failed += 1;
		else if (kind === 'create') tally.created += 1;
		else tally.updated += 1;
		if (warned) tally.warnings += 1;
		params.on_progress?.({ ...tally });
	};

	for (let index = 0; index < params.rows.length; index++) {
		const raw = as_object(params.rows[index]);
		const row_number = index + 1;
		const row_errors: string[] = [];
		const row_warnings: string[] = [];
		let reported = false;
		const done = (kind: 'create' | 'update' | 'failed', warned: boolean) => {
			reported = true;
			report(kind, warned);
		};
		try {
			const processed = await prepare_batch_row(params.store, params.resource, raw, row_errors, row_warnings, {
				derive_variant_from_name: params.derive_variant_from_name ?? params.resource === 'products',
			});
			if (row_errors.length) {
				errors.push({ row: row_number, data: raw, errors: row_errors });
				done('failed', false);
				continue;
			}
			const existing = await resolve_existing(
				params.store,
				params.resource,
				processed,
				requested || null,
			);
			if (existing.error) {
				errors.push({ row: row_number, data: raw, errors: [existing.error] });
				done('failed', false);
				continue;
			}
			row_warnings.push(...existing.warnings);
			const code = params.resource === 'products' ? text(processed.codigo) : '';
			let record_id = existing.record_id;
			if (!record_id && code && created_by_code.has(code)) {
				record_id = created_by_code.get(code) ?? null;
			}
			if (params.dry_run) {
				const operation = record_id ? 'update' : 'create';
				if (operation === 'create' && params.validate_create) {
					const create_errors = validation_messages(() => params.validate_create!(structuredClone(processed)));
					if (create_errors.length) {
						errors.push({ row: row_number, data: raw, errors: create_errors });
						done('failed', false);
						continue;
					}
				}
				if (row_warnings.length) {
					warnings.push({ row: row_number, data: raw, warnings: row_warnings });
				}
				success.push({
					row: row_number,
					_id: record_id ?? null,
					operation,
					warnings: row_warnings.length ? row_warnings : undefined,
				});
				done(operation, row_warnings.length > 0);
				continue;
			}
			let persisted: ImperiumDoc | null;
			let operation: 'create' | 'update';
			try {
				if (record_id) {
					processed._id = record_id;
					persisted = await params.persist_update(record_id, processed);
					operation = 'update';
				} else {
					persisted = await params.persist_create(processed);
					operation = 'create';
				}
			} catch (error) {
				const known = code && is_duplicate_key(error) ? created_by_code.get(code) : undefined;
				const retry_id =
					known || (await retry_product_code(params, processed, requested || null, code, error));
				if (!retry_id) throw error;
				processed._id = retry_id;
				persisted = await params.persist_update(retry_id, processed);
				operation = 'update';
			}
			if (!persisted?._id) {
				errors.push({
					row: row_number,
					data: raw,
					errors: ['No se pudo persistir la fila'],
				});
				done('failed', false);
				continue;
			}
			if (operation === 'create' && code) created_by_code.set(code, String(persisted._id));
			if (row_warnings.length) {
				warnings.push({ row: row_number, data: raw, warnings: row_warnings });
			}
			success.push({
				row: row_number,
				_id: persisted._id,
				operation,
				warnings: row_warnings.length ? row_warnings : undefined,
			});
			done(operation, row_warnings.length > 0);
		} catch (error) {
			if (reported) throw error;
			errors.push({
				row: row_number,
				data: raw,
				errors: [error instanceof Error ? error.message : String(error)],
			});
			done('failed', false);
		}
	}

	const created = success.filter((row) => row.operation === 'create').length;
	const updated = success.length - created;
	if (params.dry_run) {
		return {
			data: [],
			total_elementos: 0,
			dry_run: true,
			message: `Simulación: ${created} nuevos, ${updated} actualizan, ${errors.length} con errores`,
			summary: {
				total_rows: params.rows.length,
				successful: success.length,
				failed: errors.length,
				warnings: warnings.length,
				created,
				updated,
			},
			success,
			errors,
			warnings,
		};
	}

	return {
		data: [],
		total_elementos: 0,
		message: `Importación completada: ${success.length} exitosos, ${errors.length} con errores, ${warnings.length} con advertencias`,
		summary: {
			total_rows: params.rows.length,
			successful: success.length,
			failed: errors.length,
			warnings: warnings.length,
			created,
			updated,
		},
		success,
		errors,
		warnings,
	};
}

/**
 * Otro alta del mismo código ganó la carrera (23505). Se relee y se actualiza
 * esa fila en vez de dejar un duplicado o perder el error de la fila.
 */
async function retry_product_code(
	params: {
		store: ImperiumStore;
		resource: string;
	},
	processed: ImperiumDoc,
	requested: string | null,
	code: string,
	error: unknown,
): Promise<string | null> {
	if (params.resource !== 'products' || !code || !is_duplicate_key(error)) return null;
	const again = await resolve_existing(params.store, params.resource, processed, requested);
	if (again.error || !again.record_id) return null;
	return again.record_id;
}

/** Misma lectura que `is_unique_violation` del store: Bun pone 23505 en `errno`. */
function is_duplicate_key(error: unknown): boolean {
	if (!error || typeof error !== 'object') {
		return /duplicate key value violates unique constraint/i.test(String(error ?? ''));
	}
	const rec = error as { code?: unknown; errno?: unknown; message?: unknown };
	const code = String(rec.code ?? '');
	const errno = String(rec.errno ?? '');
	return (
		code === '23505' ||
		errno === '23505' ||
		/duplicate key value violates unique constraint/i.test(String(rec.message ?? ''))
	);
}

/** Mensajes legibles de una validación (field_errors → «Debes definir un nombre»). */
function validation_messages(check: () => void): string[] {
	try {
		check();
		return [];
	} catch (error) {
		const field_errors = (error as { field_errors?: Record<string, string[]> })?.field_errors;
		if (field_errors && typeof field_errors === 'object') {
			const messages = Object.values(field_errors).flatMap((list) => (Array.isArray(list) ? list : []));
			if (messages.length) return [...new Set(messages.map(String))];
		}
		return [error instanceof Error ? error.message : String(error)];
	}
}

function allowed_match_field(store: ImperiumStore, resource: string, field: string) {
	if (store.column_names(resource).has(field)) return true;
	return Boolean(store.field_refs(resource)[field]);
}

async function prepare_batch_row(
	store: ImperiumStore,
	resource: string,
	raw: Record<string, unknown>,
	row_errors: string[],
	row_warnings: string[],
	opts: { derive_variant_from_name?: boolean } = {},
): Promise<ImperiumDoc> {
	const processed: ImperiumDoc = { ...raw };
	normalize_code_fields(processed);
	if (opts.derive_variant_from_name) apply_variant_from_name(store, resource, processed);
	for (const field of boolean_import_fields(store, resource)) {
		if (processed[field] === undefined) continue;
		const parsed = parse_excel_boolean(processed[field]);
		if (parsed === null) {
			row_errors.push(
				`❌ Campo '${field}': Valor booleano inválido '${processed[field]}'. ` +
					`Formato correcto: VERDADERO, FALSO, TRUE, FALSE, SI, NO, 1 o 0.`,
			);
		} else if (parsed === undefined) {
			delete processed[field];
		} else {
			processed[field] = parsed;
		}
	}

	await normalize_contacto_id_lists(store, resource, processed, row_errors, row_warnings);

	const refs = store.field_refs(resource);
	const processed_from_helper = new Set<string>();
	for (const key of Object.keys(processed)) {
		if (!key.endsWith('_name*')) continue;
		const stripped = key.replace(/_name\*$/, '');
		const dotted = stripped.replace(/_/g, '.');
		const field = refs[stripped] ? stripped : refs[dotted] ? dotted : stripped;
		const model = refs[field];
		const value = processed[key];
		delete processed[key];
		if (!model) continue;
		if (processed[field] !== undefined && processed[field] !== null && processed[field] !== '') {
			row_warnings.push(
				`⚠️ Conflicto detectado en campo '${field}': ` +
					`Tiene valor en columna sin asterisco Y en columna con asterisco ('${value}'). ` +
					`Se dará prioridad a la columna con asterisco (${key}) porque es más fácil de editar. ` +
					`Recomendación: Elimina la columna '${field}' del Excel y usa solo '${key}'.`,
			);
		}
		const resolved = await resolve_reference(store, field, value, model);
		if (resolved.error) row_errors.push(resolved.error);
		else if (resolved.id) {
			processed[field] = resolved.id;
			processed_from_helper.add(field);
		}
	}

	for (const [field, model] of Object.entries(refs)) {
		if (field.includes('.') || processed_from_helper.has(field)) continue;
		const raw_value = processed[field];
		if (raw_value === undefined || raw_value === null || raw_value === '') continue;
		if (looks_like_id(raw_value) && (await store.find_id(store.resource_for_model(model) ?? '', String(raw_value)))) {
			continue;
		}
		if (looks_like_id(raw_value)) continue;
		const resolved = await resolve_reference(store, field, raw_value, model);
		if (resolved.error) row_errors.push(resolved.error);
		else if (resolved.id) {
			processed[field] = resolved.id;
			row_warnings.push(
				`⚠️ Campo '${field}': Se resolvió la referencia desde la columna base. ` +
					`Para evitar ambigüedad, prefiere la columna '${field.replace(/\./g, '_')}_name*'.`,
			);
		}
	}
	return processed;
}

/** El formulario lee estas columnas de texto como lista JSON (`["id"]`). */
const CONTACTO_ID_LISTS: Record<string, string> = {
	usuariosAsignados: 'User',
	rutas: 'DeliveryRoute',
};

async function normalize_contacto_id_lists(
	store: ImperiumStore,
	resource: string,
	processed: ImperiumDoc,
	row_errors: string[],
	row_warnings: string[],
) {
	if (resource !== 'contacto') return;
	for (const [field, model] of Object.entries(CONTACTO_ID_LISTS)) {
		const helper = `${field}_name*`;
		const has_field = Object.prototype.hasOwnProperty.call(processed, field);
		const has_helper = Object.prototype.hasOwnProperty.call(processed, helper);
		if (!has_field && !has_helper) continue;
		const base_value = processed[field];
		const helper_value = processed[helper];
		if (has_helper) delete processed[helper];
		const use_helper = has_helper && !is_blank_cell(helper_value);
		if (use_helper && has_field && !is_blank_cell(base_value)) {
			row_warnings.push(
				`⚠️ Conflicto detectado en campo '${field}': ` +
					`Tiene valor en columna sin asterisco Y en columna con asterisco ('${text(helper_value)}'). ` +
					`Se dará prioridad a la columna con asterisco (${helper}).`,
			);
		}
		const value = use_helper ? helper_value : has_field ? base_value : helper_value;
		const tokens = list_tokens(value);
		if (!tokens.length) {
			processed[field] = '[]';
			continue;
		}
		const target = list_target(store, model);
		if (!target) {
			row_errors.push(
				`❌ Error de configuración: El modelo '${model}' referenciado en campo '${field}' no existe en el sistema.`,
			);
			continue;
		}
		const ids: string[] = [];
		let failed = false;
		for (const token of tokens) {
			const resolved = await resolve_list_token(store, target, field, model, token);
			if (resolved.error) {
				row_errors.push(resolved.error);
				failed = true;
				continue;
			}
			if (resolved.id && !ids.includes(resolved.id)) ids.push(resolved.id);
		}
		if (!failed) processed[field] = JSON.stringify(ids);
	}
}

function list_target(store: ImperiumStore, model: string): string | null {
	const resource = store.resource_for_model(model);
	if (!resource || !store.has(resource)) return null;
	if (!store.is_resource_installed(resource)) return null;
	return resource;
}

function is_blank_cell(value: unknown) {
	if (value == null) return true;
	if (typeof value === 'string') return value.trim() === '';
	if (Array.isArray(value)) return value.length === 0;
	return false;
}

function list_tokens(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap((item) => list_tokens(item));
	if (value == null) return [];
	const raw = String(value).trim();
	if (!raw) return [];
	if (raw.startsWith('[')) {
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (Array.isArray(parsed)) return parsed.flatMap((item) => list_tokens(item));
		} catch {
			// texto con corchete que no es JSON
		}
	}
	if (raw.includes(',')) return raw.split(',').flatMap((part) => list_tokens(part));
	const token = raw.replace(/^["']+|["']+$/g, '').trim();
	return token ? [token] : [];
}

async function resolve_list_token(
	store: ImperiumStore,
	resource: string,
	field: string,
	model: string,
	token: string,
): Promise<{ id: string | null; error: string | null }> {
	if (looks_like_id(token)) {
		const by_id = await store.find_id(resource, token);
		if (by_id?._id) return { id: String(by_id._id), error: null };
		return {
			id: null,
			error: `❌ Campo '${field}': No se encontró registro con ID '${token}' en '${model}'.`,
		};
	}
	const { rows } = await store.find_many(resource, {
		where: { name: token },
		take: 2,
		include_inactive: true,
		populate: false,
	});
	if (rows.length > 1) {
		return {
			id: null,
			error: `❌ Campo '${field}': Se encontraron múltiples registros con el nombre '${token}' en '${model}'.`,
		};
	}
	if (rows[0]?._id) return { id: String(rows[0]._id), error: null };
	return {
		id: null,
		error:
			`❌ Campo '${field}': No se encontró registro con nombre '${token}' en '${model}'. ` +
			'Verifica que el nombre sea exacto (sensible a mayúsculas/minúsculas).',
	};
}

async function resolve_reference(
	store: ImperiumStore,
	field_path: string,
	value: unknown,
	ref_model_name: string,
): Promise<{ id: string | null; error: string | null }> {
	const wanted = text(value);
	if (!wanted) return { id: null, error: null };
	const resource = store.resource_for_model(ref_model_name);
	if (!resource || !store.has(resource)) {
		return {
			id: null,
			error: `❌ Error de configuración: El modelo '${ref_model_name}' referenciado en campo '${field_path}' no existe en el sistema.`,
		};
	}
	if (looks_like_id(wanted)) {
		const by_id = await store.find_id(resource, wanted);
		if (by_id) return { id: String(by_id._id), error: null };
		return {
			id: null,
			error: `❌ Campo '${field_path}': No se encontró registro con ID '${wanted}' en '${ref_model_name}'. Verifica que el ID sea correcto o usa la columna '${field_path}_name*' con el nombre del registro.`,
		};
	}
	const by_name = await store.find_where(resource, { name: wanted });
	if (by_name) return { id: String(by_name._id), error: null };
	return {
		id: null,
		error: `❌ Campo '${field_path}_name*': No se encontró registro con nombre '${wanted}' en '${ref_model_name}'. Verifica que el nombre sea exacto (sensible a mayúsculas/minúsculas).`,
	};
}

async function resolve_existing(
	store: ImperiumStore,
	resource: string,
	processed: ImperiumDoc,
	requested_match_field: string | null,
): Promise<{ record_id: string | null; warnings: string[]; error: string | null }> {
	const explicit_id = text(processed._id);
	if (looks_like_id(explicit_id)) {
		const existing = await store.find_id(resource, explicit_id);
		return {
			record_id: existing?._id ? String(existing._id) : null,
			warnings: [],
			error: null,
		};
	}

	const strategies: Array<{ field: string; value: unknown }> = [];
	const seen = new Set<string>();
	const add = (field: string, value: unknown) => {
		if (seen.has(field) || !has_match_value(value)) return;
		seen.add(field);
		strategies.push({ field, value });
	};
	add('_id', processed._id);
	add('name', processed.name);
	add('description', processed.description);
	for (const field of AUTOMATIC_NATURAL_KEYS[resource] ?? []) {
		if (store.column_names(resource).has(field)) add(field, processed[field]);
	}
	if (requested_match_field) add(requested_match_field, processed[requested_match_field]);

	const matches = new Map<string, string[]>();
	for (const strategy of strategies) {
		const found = await find_exact_batch_match(store, resource, strategy.field, strategy.value);
		if (found.error) return { record_id: null, warnings: [], error: found.error };
		if (!found.record_id) continue;
		matches.set(found.record_id, [...(matches.get(found.record_id) ?? []), strategy.field]);
	}
	const composite = await match_composite_key(store, resource, processed);
	if (composite.error) return { record_id: null, warnings: [], error: composite.error };
	if (composite.record_id && composite.label) {
		matches.set(composite.record_id, [...(matches.get(composite.record_id) ?? []), composite.label]);
	}
	if (!matches.size) return { record_id: null, warnings: [], error: null };
	if (matches.size > 1) {
		const detail = [...matches.entries()]
			.map(([id, fields]) => `${id} (${fields.join(', ')})`)
			.join('; ');
		return {
			record_id: null,
			warnings: [],
			error:
				'❌ Coincidencias exactas en conflicto: la fila coincide con más de un registro existente. ' +
				`Detalle: ${detail}.`,
		};
	}
	const [[record_id, matched_fields]] = [...matches.entries()];
	const warnings: string[] = [];
	if (!matched_fields.includes('_id')) {
		warnings.push(
			`⚠️ Coincidencia exacta encontrada por ${matched_fields
				.map((field) => `'${field}'`)
				.join(', ')}. La fila actualizará un registro existente en lugar de crear uno nuevo.`,
		);
	}
	return { record_id, warnings, error: null };
}

async function find_exact_batch_match(
	store: ImperiumStore,
	resource: string,
	field: string,
	value: unknown,
): Promise<{ record_id: string | null; error: string | null }> {
	if (!has_match_value(value)) return { record_id: null, error: null };
	if (field === '_id') {
		if (!looks_like_id(value)) return { record_id: null, error: null };
		const found = await store.find_id(resource, String(value).trim());
		return { record_id: found?._id ? String(found._id) : null, error: null };
	}
	const { rows } = await store.find_many(resource, {
		where: { [field]: value },
		take: 2,
		include_inactive: true,
		populate: false,
	});
	if (rows.length > 1) {
		return {
			record_id: null,
			error:
				`❌ Campo '${field}': Se encontraron múltiples registros con la misma coincidencia exacta. ` +
				`La importación no puede decidir cuál actualizar. Ajusta el archivo para usar un valor único.`,
		};
	}
	const id = rows[0]?._id ? String(rows[0]._id) : null;
	return { record_id: id, error: null };
}

async function match_composite_key(
	store: ImperiumStore,
	resource: string,
	processed: ImperiumDoc,
): Promise<{ record_id: string | null; label: string; error: string | null }> {
	const base = AUTOMATIC_COMPOSITE_KEYS[resource];
	if (!base) return { record_id: null, label: '', error: null };
	const names = store.column_names(resource);
	if (!base.every((field) => names.has(field))) return { record_id: null, label: '', error: null };
	const where: Record<string, unknown> = {};
	for (const field of base) {
		const value = processed[field];
		if (!has_match_value(value)) return { record_id: null, label: '', error: null };
		where[field] = value;
	}
	const extras: string[] = [];
	for (const field of COMPOSITE_LOT_FIELDS) {
		if (!names.has(field) || !has_match_value(processed[field])) continue;
		where[field] = processed[field];
		extras.push(field);
	}
	const label = [...base, ...extras].join('+');
	const { rows } = await store.find_many(resource, {
		where,
		take: 2,
		include_inactive: true,
		populate: false,
	});
	if (rows.length > 1) {
		return {
			record_id: null,
			label,
			error:
				`❌ ${label}: Se encontraron múltiples registros con la misma coincidencia. ` +
				'La importación no puede decidir cuál actualizar. Incluye el lote si hay más de uno.',
		};
	}
	const id = rows[0]?._id ? String(rows[0]._id) : null;
	return { record_id: id, label, error: null };
}

/**
 * Campos de código (`codigo`, `codigo_*`, `*_codigo`): Excel guarda los códigos
 * numéricos como número y, al exportar o copiar con formato, llegan como
 * «1,262» o «1262.0». Sin normalizar, la fila no coincide con el «1262»
 * existente y se crea un producto duplicado (#294). Se quitan solo separadores
 * de miles y decimales en cero de códigos puramente numéricos; «AH0119» o
 * «1/2» no se tocan.
 */
export function is_code_field(field: string) {
	return /^codigo(_|$)|_codigo$/i.test(field);
}

export function normalize_code_value(value: unknown): unknown {
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return value;
		return Number.isInteger(value) ? String(value) : String(value).trim();
	}
	if (typeof value !== 'string') return value;
	const trimmed = value.trim();
	if (/^\d{1,3}(,\d{3})+(\.0+)?$/.test(trimmed)) return trimmed.replace(/,/g, '').replace(/\.0+$/, '');
	if (/^\d+\.0+$/.test(trimmed)) return trimmed.replace(/\.0+$/, '');
	return trimmed;
}

function normalize_code_fields(doc: ImperiumDoc) {
	for (const key of Object.keys(doc)) {
		if (is_code_field(key)) doc[key] = normalize_code_value(doc[key]);
	}
}

const VARIANT_NAME_TAIL = /^(.+?)[\s,.\-]+(?:talla|t\.)[\s,.\-]+([^\s,.;]+)$/i;

/**
 * «<Grupo> talla <T>» al final del nombre: la familia es el grupo y la talla
 * el último token. Sin ese patrón no hay variante que derivar (el nombre
 * queda como respaldo, como en la captura rápida del POS).
 */
export function variant_from_product_name(name: unknown): { familia: string; talla: string } | null {
	const match = VARIANT_NAME_TAIL.exec(text(name));
	if (!match) return null;
	const familia = match[1].replace(/[\s,.\-]+$/, '').trim();
	const talla = match[2].trim().toUpperCase();
	return familia && talla ? { familia, talla } : null;
}

function apply_variant_from_name(store: ImperiumStore, resource: string, doc: ImperiumDoc) {
	if (resource !== 'products') return;
	const columns = store.column_names(resource);
	if (!columns.has('familia') && !columns.has('atributos_json')) return;
	const variant = variant_from_product_name(doc.name);
	if (!variant) return;
	if (columns.has('familia') && is_empty_value(doc.familia)) doc.familia = variant.familia;
	if (!columns.has('atributos_json')) return;
	const current = doc.atributos_json;
	if (is_empty_value(current)) {
		doc.atributos_json = { talla: variant.talla };
		return;
	}
	const attributes = typeof current === 'string' ? parse_json_object(current) : current;
	if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return;
	if (is_empty_value((attributes as Record<string, unknown>).talla)) {
		doc.atributos_json = { ...attributes, talla: variant.talla };
	}
}

function parse_json_object(raw: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function is_empty_value(value: unknown) {
	return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/**
 * `is_active` es columna general: `bool_cols` solo lista las `pg: boolean` del catálogo.
 */
function boolean_import_fields(store: ImperiumStore, resource: string): string[] {
	const fields = new Set<string>(['is_active', 'permite_almacenaje']);
	if (typeof store.bool_cols === 'function') {
		for (const name of store.bool_cols(resource)) fields.add(name);
	}
	return [...fields];
}

function parse_excel_boolean(value: unknown): boolean | null | undefined {
	if (typeof value === 'boolean') return value;
	if (value === null || value === undefined) return undefined;
	const raw = String(value).trim().toLowerCase();
	if (!raw) return undefined;
	if (['true', 'verdadero', 'si', 'sí', '1'].includes(raw)) return true;
	if (['false', 'falso', 'no', '0'].includes(raw)) return false;
	return null;
}

function has_match_value(value: unknown) {
	if (value === undefined || value === null) return false;
	return String(value).trim().length > 0;
}

function looks_like_id(value: unknown) {
	return /^[a-f0-9]{24}$/i.test(String(value ?? '').trim());
}

function text(value: unknown) {
	return String(value ?? '').trim();
}

async function run_price_list_flat_import(params: {
	store: ImperiumStore;
	rows: unknown[];
	dry_run?: boolean;
	lista_id?: string | null;
	row_numbers?: unknown[];
	persist_update: (id: string, doc: ImperiumDoc) => Promise<ImperiumDoc | null>;
}): Promise<Record<string, unknown>> {
	const lista_id = text(params.lista_id);
	if (!lista_id) throw new Error('Elige una lista de precios.');
	const lista = await params.store.find_id('lista-de-precios', lista_id);
	if (!lista?._id) throw new Error('No se encontró la lista de precios.');

	const lines = clone_price_lines(price_list_source(lista));
	const index_by_product = new Map<string, number[]>();
	lines.forEach((line, index) => {
		const id = text(line.product);
		if (!id) return;
		const hits = index_by_product.get(id) ?? [];
		hits.push(index);
		index_by_product.set(id, hits);
	});

	const prepared = params.rows.map((row, index) => prepare_price_row(row, sheet_row(params.row_numbers, index)));
	const last_of_code = new Map<string, number>();
	prepared.forEach((row, index) => {
		if (row.code) last_of_code.set(row.code, index);
	});
	prepared.forEach((row, index) => {
		if (!row.code || row.reason) return;
		if (last_of_code.get(row.code) !== index) row.reason = 'código repetido';
	});

	const product_by_code = new Map<string, { id: string } | { reason: string }>();
	const success: Array<Record<string, unknown>> = [];
	const errors: Array<Record<string, unknown>> = [];
	for (const row of prepared) {
		const omit = (reason: string) =>
			errors.push({ row: row.row, code: row.code, data: row.raw, errors: [reason] });
		if (row.reason || row.price === null) {
			omit(row.reason ?? 'precio vacío');
			continue;
		}
		try {
			let product = product_by_code.get(row.code);
			if (!product) {
				product = await lookup_product_by_code(params.store, row.code);
				product_by_code.set(row.code, product);
			}
			if ('reason' in product) {
				omit(product.reason);
				continue;
			}
			const hits = index_by_product.get(product.id) ?? [];
			if (!hits.length) {
				lines.push({ product: product.id, precio: row.price });
				index_by_product.set(product.id, [lines.length - 1]);
				success.push({ row: row.row, _id: lista_id, operation: 'create' });
				continue;
			}
			if (hits.every((index) => prices_equal(lines[index]?.precio, row.price as number))) {
				success.push({ row: row.row, _id: lista_id, operation: 'unchanged' });
				continue;
			}
			for (const index of hits) {
				const line = lines[index];
				if (line) line.precio = row.price;
			}
			success.push({ row: row.row, _id: lista_id, operation: 'update' });
		} catch (error) {
			omit(`error inesperado: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	const created = success.filter((row) => row.operation === 'create').length;
	const unchanged = success.filter((row) => row.operation === 'unchanged').length;
	const updated = success.length - created - unchanged;
	if (!params.dry_run && (created > 0 || updated > 0)) {
		const saved = await params.persist_update(lista_id, { product: lines });
		if (!saved?._id) throw new Error('No se pudo guardar la lista de precios.');
	}

	const summary = {
		total_rows: params.rows.length,
		successful: created + updated,
		failed: errors.length,
		warnings: 0,
		created,
		updated,
		skipped: errors.length,
		unchanged,
	};
	const counts = `${cuenta(updated, 'actualiza', 'actualizan')}, ${cuenta(created, 'agrega', 'agregan')}, ${cuenta(errors.length, 'omite', 'omiten')}, ${cuenta(unchanged, 'sin cambio', 'sin cambio')}`;
	return {
		data: [],
		total_elementos: 0,
		price_list: true,
		...(params.dry_run ? { dry_run: true } : {}),
		message: params.dry_run ? `Simulación: ${counts}` : `Importación completada: ${counts}`,
		summary,
		success,
		errors,
		warnings: [],
	};
}

function cuenta(n: number, uno: string, varios: string) {
	return `${n} ${n === 1 ? uno : varios}`;
}

function price_list_source(lista: ImperiumDoc): unknown {
	const primary = as_array(lista.product);
	if (primary.length) return lista.product;
	return lista.productos;
}

function clone_price_lines(raw: unknown): Array<Record<string, unknown>> {
	return as_array(raw).map((item) => {
		const obj = as_object(item);
		const id = product_id_of(obj.product);
		if (!id) return { ...obj };
		return { ...obj, product: id };
	});
}

function product_id_of(product: unknown): string {
	if (product && typeof product === 'object') {
		return text((product as { _id?: unknown })._id);
	}
	return text(product);
}

function sheet_row(row_numbers: unknown[] | undefined, index: number): number {
	const n = Number(row_numbers?.[index]);
	return Number.isInteger(n) && n >= 2 ? n : index + 2;
}

function prepare_price_row(row: unknown, row_number: number): {
	row: number;
	raw: Record<string, unknown>;
	code: string;
	price: number | null;
	reason: string | null;
} {
	const raw = as_object(row);
	const code_value = named_cell(raw, 'codigo');
	const normalized = normalize_code_value(code_value);
	const code = normalized === null || normalized === undefined ? '' : text(normalized);
	if (!code) {
		return { row: row_number, raw, code: '', price: null, reason: 'código vacío' };
	}
	const parsed = parse_precio(named_cell(raw, 'precio'));
	if (!parsed.ok) {
		return { row: row_number, raw, code, price: null, reason: parsed.reason };
	}
	return { row: row_number, raw, code, price: parsed.n, reason: null };
}

function parse_precio(value: unknown): { ok: true; n: number } | { ok: false; reason: string } {
	if (value === null || value === undefined) return { ok: false, reason: 'precio vacío' };
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return { ok: false, reason: 'precio no numérico' };
		return classify_precio(value);
	}
	const raw = text(value);
	if (!raw) return { ok: false, reason: 'precio vacío' };
	let numeric = raw;
	if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(numeric)) numeric = numeric.replace(/,/g, '');
	if (!/^-?\d+(\.\d+)?$/.test(numeric)) return { ok: false, reason: 'precio no numérico' };
	return classify_precio(Number(numeric));
}

function classify_precio(n: number): { ok: true; n: number } | { ok: false; reason: string } {
	if (n === 0) return { ok: false, reason: 'precio 0' };
	if (n < 0) return { ok: false, reason: 'precio negativo' };
	return { ok: true, n };
}

function prices_equal(current: unknown, next: number) {
	const n = typeof current === 'number' ? current : Number(text(current));
	return Number.isFinite(n) && Math.abs(n - next) < 1e-6;
}

async function lookup_product_by_code(
	store: ImperiumStore,
	code: string,
): Promise<{ id: string } | { reason: string }> {
	const loose = { codigo: { $regex: `^\\s*${escape_regex(code)}\\s*$`, $options: 'i' } };
	const active = async (filter: { where?: ImperiumDoc; mongo_match?: ImperiumDoc }) => {
		const { rows } = await store.find_many('products', {
			...filter,
			include_inactive: false,
			take: 2,
			populate: false,
		});
		if (rows.length > 1) return { reason: 'varios productos activos con el mismo código' };
		return rows[0]?._id ? { id: String(rows[0]._id) } : null;
	};
	const found = (await active({ where: { codigo: code } })) ?? (await active({ mongo_match: loose }));
	if (found) return found;
	const any = await store.find_many('products', {
		mongo_match: loose,
		include_inactive: true,
		take: 1,
		populate: false,
	});
	return { reason: any.rows.length ? 'producto inactivo' : 'código inexistente' };
}

function escape_regex(value: string) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function named_cell(raw: Record<string, unknown>, wanted: string): unknown {
	for (const [key, value] of Object.entries(raw)) {
		const normalized = key.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
		if (normalized === wanted) return value;
	}
	return undefined;
}
