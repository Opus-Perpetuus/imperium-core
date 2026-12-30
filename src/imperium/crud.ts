/**
 * CRUD Imperium: mismas rutas que `crud_routes()` del backend Express.
 */
import { refund_return_to_card } from './pos-card-refund.ts';
import type { TerminalDeps } from './pos-card-terminal-flow.ts';
import { principal_type_of } from './subject-identity.ts';
import { is_master_request } from './subject-secret.ts';
import { odoo_only_config_denied } from './odoo-only-config.ts';
import {
	load_search_params,
	mask_search_key_response,
	prepare_search_settings_write,
} from './search-engine-settings.ts';
import { load_cache_params, prepare_cache_settings_write } from './cache-settings.ts';
import { cached_query } from './query-cache.ts';
import { decorate_list_instance_type } from './list-headers.ts';
import { apply_public_user_create } from '@opus-perpetuus/imperium-core-kit';
import { as_array, as_object, fail, ok, type ImperiumDoc } from './envelope.ts';
import { assert_password_policy } from './password-policy.ts';
import { refuse_seed_admin_delete } from './group-access.ts';
import { run_batch_import, type BatchImportProgress } from './batch-import.ts';
import {
	begin_product_batch,
	product_batch_is_large,
	product_batch_simulation_body,
	product_batch_simulation_omitted,
	product_batch_status,
} from './product-batch-job.ts';
import { apply_schema_setters, assert_required_fields, required_fields_for } from './required-fields.ts';
import { query_list, read_imperium_body } from './body.ts';
import { related_model_for_field, type ImperiumStore } from './store.ts';
import {
	assert_pos_pin,
	finalize_user_pin_notice,
	maybe_create_pos_session_pin,
	prepare_user_pin_write,
	serialize_user_pin_record,
	type UserPinWriteNotice,
} from './user-pin.ts';
import { after_lectura_create, after_lectura_update, prepare_lectura_write } from './agua-importe.ts';
import { prepare_violation_create, prepare_violation_update } from './violation-write.ts';
import {
	apply_uploads,
	bind_deferred_image_optimize,
	link_attachments_to_record,
} from './uploads.ts';
import {
	after_pedido_mutate,
	decorate_pedido,
	enrich_pedidos_list,
	hydrate_pedido_detail,
	is_pedido_resource,
	prepare_pedido_create,
	prepare_pedido_update,
} from './pedidos-flow.ts';
import { computed_distinct_counts, resolve_list_filters } from './list-computed-fields.ts';
import { con_consecutivo_vendedor } from './pedido-consecutivo-vendedor.ts';
import {
	after_delivery_package_mutate,
	prepare_delivery_package_create,
	prepare_delivery_package_update,
} from './delivery-package-flow.ts';
import { list_delivery_package_inventory_inconsistencies } from './inventory-logistics-flow.ts';
import {
	decorate_inventory_stock_quant_list,
	prepare_delivery_return_create,
	prepare_delivery_return_update,
} from './delivery-return-flow.ts';
import {
	decorate_delivery_routes,
	is_delivery_route_resource,
	prepare_delivery_route_write,
} from './delivery-route-flow.ts';
import { list_instance_type, project_list_docs } from './list-projection.ts';
import { decorate_contacto_rutas, strip_contacto_rutas } from './contacto-rutas.ts';
import {
	access_right_group_for_form,
	link_access_right_to_group,
} from './access-right-group-link.ts';
import {
	prepare_purchase_order_create,
	prepare_purchase_order_update,
} from './purchase-order-flow.ts';
import { sync_inbound_supplier_invoice } from './cfdi-from-purchase.ts';
import {
	decorate_inventory_reception_list,
	ensure_pending_reception_from_purchase_order,
} from './inventory-reception-flow.ts';
import { assert_pos_ticket_stock, register_pos_ticket_exit } from './inventory-exit.ts';
import { register_layaway_effects, release_layaway_on_cancel } from './pos-layaway.ts';
import { register_quote_conversion } from './pos-quote.ts';
import {
	assert_return_within_sale,
	is_linked_return,
	prepare_pos_return,
	register_pos_return_entry,
	revert_pos_return_entry,
} from './pos-return.ts';
import {
	notify_ticketing_rooms,
	prepare_ticketing_turn_create,
} from './ticketing-turn-flow.ts';
import {
	claim_turn_confirm,
	schedule_ticketing_room_notice,
	type TurnCreateClaim,
} from './ticketing-turn-create-guard.ts';
import {
	pos_session_detail_requires_pin,
	pos_session_write_pin_route,
	prepare_pos_session_create,
	prepare_pos_session_update,
	prepare_pos_ticket_create,
	take_offline_pos_replay,
} from './pos-session-flow.ts';
import { decorate_product, prepare_product_write } from './products-flow.ts';
import { reportar_observacion_catalogo } from './catalogo-externo.ts';
import { prepare_extra_venta_write } from './extras-venta.ts';
import { decorate_vehicle, prepare_vehicle_write } from './vehicle-flow.ts';
import { is_location_resource, prepare_location_write } from './location-flow.ts';
import { import_location_tree_from_body } from './actions.ts';
import {
	decorate_physical_count,
	is_physical_count_resource,
	prepare_physical_count_create,
	prepare_physical_count_update,
} from './inventory-physical-count-flow.ts';
import { apply_cobranza_payment } from './cobranza-payment-flow.ts';
import {
	prepare_purchase_request_create,
	prepare_purchase_request_update,
} from './purchase-request-flow.ts';
import {
	prepare_supplier_invoice_create,
	prepare_supplier_invoice_update,
} from './supplier-invoice-flow.ts';
import { apply_supplier_payment } from './supplier-payment-flow.ts';
import { is_citizen_report_resource, prepare_citizen_report_write } from './citizen-report-flow.ts';
import { apply_report_list_where, assert_report_template_write } from './reports-flow.ts';
import { is_asociacion_resource, prepare_asociacion_write } from './asociaciones-flow.ts';
import {
	apply_incidencia_list_where,
	is_incidencia_resource,
	prepare_incidencia_write,
} from './registro-incidencias-flow.ts';
import {
	apply_lista_asistencia_list_where,
	apply_registro_asistencia_list_where,
	is_lista_asistencia_resource,
	is_registro_asistencia_resource,
	prepare_lista_asistencia_write,
	prepare_registro_asistencia_write,
	snapshot_attendance_entries,
} from './lista-asistencia-flow.ts';
import {
	dashboard_access,
	dashboard_can_manage,
	dashboard_is_visible,
	is_dashboard_resource,
	is_view_preset_resource,
	prepare_dashboard_write,
	prepare_view_preset_create,
} from './dashboard-flow.ts';
import {
	after_project_write,
	apply_root_parent_filter,
	assert_personal_task_owner,
	hydrate_project,
	is_personal_task_resource,
	is_project_resource,
	is_project_task_resource,
	prepare_personal_task_write,
	prepare_project_task_write,
	prepare_project_write,
	strip_root_parent_where,
} from './planeacion-flow.ts';
import {
	is_print_template_resource,
	prepare_print_template_write,
} from './print-template-flow.ts';
import {
	after_pattern_condition_create,
	after_pattern_condition_delete,
	after_pattern_condition_update,
	after_pattern_part_write,
	is_pattern_condition_resource,
	is_pattern_parts_resource,
	pattern_condition_create_message,
	pattern_condition_delete_message,
	pattern_part_create_message,
	pattern_part_delete_message,
	pattern_part_update_message,
	prepare_pattern_part_create,
	prepare_pattern_part_update,
	soft_delete_pattern_part,
} from './pattern-parts-flow.ts';
import { assign_document_increments } from './custom-pattern-render.ts';
import { prepare_increment_create } from './increment-normalize.ts';
import { prepare_api_key_create, prepare_api_key_update } from './api-keys-flow.ts';
import { build_access } from './auth.ts';
import { and_match, con_vendedor_asignado, contacto_vendedor_match } from './contacto-vendedor-scope.ts';
import { is_chat_private_resource, is_chat_row, without_chat_rows } from './chat-access.ts';
import { can_manage_user_groups, is_seed_admin } from './group-access.ts';
import {
	apply_related_labels,
	field_value_ids_needing_label,
	FIELD_VALUES_ALLOW,
	field_values_denied,
	FIELD_VALUES_DENIED_MESSAGE,
	field_values_from_counts,
	field_values_from_distinct,
	field_values_message,
	field_values_missing_field_error,
	filter_pedido_estado_options,
	merge_related_names,
	related_doc_label,
	type FieldValueOption,
} from './field-values.ts';
import {
	apply_custom_list_values,
	type CustomFieldDefinition,
	load_custom_field_definitions,
	with_custom_list_instance_type,
} from './custom-fields.ts';
import { general_choice_options } from './general-option-lists.ts';
import {
	load_state_fields_metadata,
	model_id_for_resource,
	schema_validation_for,
	state_field_for,
} from './state-fields.ts';
import {
	is_postgres_table_tracker_resource,
	lookup_tracker,
} from './postgres-table-tracker.ts';
import {
	assert_record_in_scope,
	operation_flag,
	record_rule_lookup_keys,
	record_rule_scope_from_access,
	type RecordRuleMatchResult,
} from './record-rules.ts';

async function names_for_ids(
	store: ImperiumStore,
	resource: string,
	ids: string[],
): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	if (!ids.length || !store.has(resource)) return names;
	const { rows } = await store.find_many(resource, {
		ids,
		take: ids.length,
		include_inactive: true,
		populate: false,
		skip_total: true,
		populate_lite: true,
	});
	for (const row of rows) {
		const id = String(row._id ?? '').trim();
		const name = related_doc_label(row);
		if (id && name) names.set(id, name);
	}
	return names;
}

async function label_ref_field_values(
	store: ImperiumStore,
	resource: string,
	field_path: string,
	options: FieldValueOption[],
): Promise<FieldValueOption[]> {
	const ids = field_value_ids_needing_label(options);
	if (!ids.length) return options;
	const model = related_model_for_field(resource, field_path);
	if (!model) return options;
	const related = store.resource_for_model(model);
	let names = related ? await names_for_ids(store, related, ids) : new Map<string, string>();
	const missing = ids.filter((id) => !names.has(id));
	const fallback =
		related === 'employee' ? 'user' : related === 'user' ? 'employee' : '';
	if (missing.length && fallback && fallback !== related) {
		names = merge_related_names(names, await names_for_ids(store, fallback, missing));
	}
	return apply_related_labels(options, names);
}

export async function prepare_user_pin_batch_update(
	store: ImperiumStore,
	id: string,
	doc: ImperiumDoc,
): Promise<ImperiumDoc> {
	const previous = await store.find_id('user-pin', id);
	if (!previous) throw new Error('No se encontro el PIN a actualizar');
	return (await prepare_user_pin_write(store, doc, previous)).persisted;
}

/** Alcance de toda ruta del CRUD: las reglas de registro del actor y, para cualquiera, sin las filas del chat. */
export async function record_rule_scope(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	resource: string,
	method: string,
): Promise<RecordRuleMatchResult> {
	const scope = await actor_record_rule_scope(store, actor, resource, method);
	return { ...scope, match: without_chat_rows(resource, scope.match) };
}

async function actor_record_rule_scope(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	resource: string,
	method: string,
): Promise<RecordRuleMatchResult> {
	if (!actor || is_seed_admin(actor)) return { match: null, applicable_rules: [] };
	const access = await build_access(store, actor);
	if (resource === 'menu-management' && can_manage_user_groups(access)) {
		return { match: null, applicable_rules: [] };
	}
	const scope = record_rule_scope_from_access(
		access,
		actor,
		record_rule_lookup_keys(resource),
		operation_flag(method),
	);
	// #291: el vendedor solo ve sus clientes, además de sus reglas de registro.
	const vendedor = contacto_vendedor_match(resource, access, actor);
	return vendedor ? { ...scope, match: and_match(scope.match, vendedor) } : scope;
}

async function assert_no_incoming_references(
	store: ImperiumStore,
	resource: string,
	id: string,
) {
	const hits = await store.referencing_counts(resource, id);
	if (!hits.length) return;
	const mensaje = hits
		.map((hit) => `${model_id_for_resource(hit.resource)}: ${hit.conteo} registros`)
		.join(', ');
	throw new Error(`No se puede eliminar el registro porque está referenciado en: ${mensaje}`);
}

async function module_info_for(store: ImperiumStore, resource: string) {
	const model_id = model_id_for_resource(resource);
	const name = store.has(resource) ? store.loc(resource).name || model_id : model_id;
	return { name, model: model_id, model_id, module_name: resource };
}

async function with_module_info(
	store: ImperiumStore,
	resource: string,
	body: Record<string, unknown>,
) {
	return { ...body, module_info: await module_info_for(store, resource) };
}

const INVENTORY_LEDGER_WRITE_ERRORS: Record<
	string,
	{ create: string; update: string; delete: string; batch: string }
> = {
	'inventory-movement': {
		create: 'Los movimientos de inventario se generan automáticamente. Para una entrada o salida manual usa «Entrada / salida» en Movimientos',
		update: 'Los movimientos de inventario no se pueden editar manualmente',
		delete: 'Los movimientos de inventario no se pueden eliminar manualmente',
		batch: 'Los movimientos de inventario no soportan operaciones batch',
	},
	'inventory-stock-quant': {
		create: 'Las existencias por ubicación se generan automáticamente desde los movimientos de inventario',
		update: 'Las existencias por ubicación no se pueden editar manualmente',
		delete: 'Las existencias por ubicación no se pueden eliminar manualmente',
		batch: 'Las existencias por ubicación no soportan operaciones batch',
	},
	'inventory-cost-entry': {
		create: 'Las entradas de inventario se generan automáticamente al confirmar compras',
		update: 'Las entradas de inventario no se pueden editar manualmente',
		delete: 'Las entradas de inventario no se pueden eliminar manualmente',
		batch: 'Las entradas de inventario no soportan operaciones batch',
	},
};

function assert_inventory_ledger_write(
	resource: string,
	op: 'create' | 'update' | 'delete' | 'batch',
) {
	const message = INVENTORY_LEDGER_WRITE_ERRORS[resource]?.[op];
	if (message) throw new Error(message);
}

/**
 * `doc` es la fila ya leída por la ruta. Una que no existe y una del chat responden igual, 404,
 * antes que la regla de registro: su 403 confirmaría que la fila existe.
 */
/**
 * Antes de cambiar un pedido, el usuario debe poder leerlo con sus reglas de
 * lectura (#384). Si no, 403 y el estado no cambia.
 */
export async function assert_pedido_readable(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	id: string,
	previous: ImperiumDoc | null,
) {
	const read_scope = await record_rule_scope(store, actor, 'pedidos', 'GET');
	await assert_id_in_scope(store, 'pedidos', id, previous, read_scope, 'GET');
}

async function assert_id_in_scope(
	store: ImperiumStore,
	resource: string,
	id: string,
	doc: ImperiumDoc | null,
	scope: RecordRuleMatchResult,
	method: string,
) {
	if (!doc || is_chat_row(resource, doc)) {
		throw Object.assign(new Error('No encontrado'), { status: 404 });
	}
	await assert_record_in_scope(store, resource, id, scope, method);
}

export function field_value_columns(store: ImperiumStore, resource: string): ReadonlyArray<{ name: string; pg?: string }> {
	if (typeof store.loc !== 'function' || !store.has?.(resource)) return [];
	return store.loc(resource)?.columns ?? [];
}

/**
 * Columnas de la lista que no admiten field-values (misma regla que el
 * endpoint): el filtro de columna del front cae a texto libre en vez de pedir
 * valores y pintar el error.
 */
/** Refs del schema (FK reales) del recurso; vacío si el store no las conoce. */
export function field_value_refs(store: ImperiumStore, resource: string): Readonly<Record<string, string>> {
	if (typeof store.field_refs !== 'function') return {};
	return store.field_refs(resource) ?? {};
}

/** PII en field-values: solo con sesión de usuario interno (no anónimo, no externo, no la app sembrando). */
export function field_values_session(actor: ImperiumDoc | null | undefined): boolean {
	return Boolean(actor) && principal_type_of(actor ?? null) === 'internal';
}

export function list_fv_denied(
	store: ImperiumStore,
	resource: string,
	keys: Iterable<string>,
	has_session = false,
): string[] {
	const columns = field_value_columns(store, resource);
	const names = new Set<string>(keys);
	for (const column of columns) names.add(column.name);
	const refs = field_value_refs(store, resource);
	return [...names].filter(
		(name) => name !== '_id' && field_values_denied(resource, name, columns, FIELD_VALUES_ALLOW, refs, has_session),
	);
}

export async function handle_crud(
	store: ImperiumStore,
	req: Request,
	url: URL,
	resource: string,
	rest: string,
	actor: ImperiumDoc | null = null,
	terminal: TerminalDeps | null = null,
): Promise<Response | null> {
	if (resource !== 'configuration') return handle_crud_resource(store, req, url, resource, rest, actor, terminal);
	// #445: la llave de Meilisearch se cifra al guardar, solo la toca el superadministrador y
	// nunca sale de aquí en claro; al cambiar la URL o la llave, el servicio se reconfigura.
	const segs = rest.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
	const prepared = await prepare_search_settings_write(store, req, actor, segs, (body, status) =>
		json(resource, body, status),
	);
	if (prepared.denied) return prepared.denied;
	const cache_prepared = await prepare_cache_settings_write(store, prepared.req, actor, segs, (body, status) =>
		json(resource, body, status),
	);
	if (cache_prepared.denied) return cache_prepared.denied;
	const res = await handle_crud_resource(store, cache_prepared.req, url, resource, rest, actor, terminal);
	if (!res) return res;
	if (prepared.touched && res.status < 300) {
		await load_search_params(store);
		const { refresh_search_engine } = await import('./search-engine-bootstrap.ts');
		void refresh_search_engine(store);
	}
	if (cache_prepared.touched && res.status < 300) await load_cache_params(store);
	return mask_search_key_response(res);
}

async function handle_crud_resource(
	store: ImperiumStore,
	req: Request,
	url: URL,
	resource: string,
	rest: string,
	actor: ImperiumDoc | null = null,
	terminal: TerminalDeps | null = null,
): Promise<Response | null> {
	if (is_chat_private_resource(resource)) return null;
	const method = req.method.toUpperCase();
	const segs = rest.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
	const body = async () => read_imperium_body(req);

	if (resource === 'configuration' && method !== 'GET' && !is_master_request(req)) {
		const denied = await odoo_only_config_denied(store, req, method, segs);
		if (denied) return json(resource, fail(denied, 403, { code: 'odoo_only_parameter' }).body, 403);
	}

	if (is_postgres_table_tracker_resource(resource) && method !== 'GET') {
		throw new Error('No disponible');
	}

	if (resource === 'cobranza-payment') {
		if (method === 'POST' && segs.length === 0) {
			return json(
				resource,
				await apply_cobranza_payment({
					store,
					actor,
					body: await body(),
					params: {},
				}),
				201,
			);
		}
		if (method === 'PUT' || method === 'PATCH') {
			if (segs[0] === 'batch') throw new Error('Método no implementado.');
			throw new Error('Los pagos no se editan; usa cancelar para revertir un abono.');
		}
		if (method === 'DELETE') throw new Error('Método no implementado.');
	}

	if (resource === 'supplier-payment') {
		if (method === 'POST' && segs.length === 0) {
			return json(resource, await apply_supplier_payment(store, await body()), 201);
		}
		if (method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
			throw new Error('Los pagos no se editan ni se borran; usa cancelar para revertirlos.');
		}
	}
	if (resource === 'supplier-invoice' && method === 'DELETE') {
		throw new Error('Las facturas no se borran; usa cancelar.');
	}

	if (method === 'GET' && segs[0] === 'statistics' && segs.length === 1) {
		if (is_project_task_resource(resource) && !url.searchParams.get('project_id')) {
			throw new Error('Debes indicar el proyecto a consultar');
		}
		const scope = await record_rule_scope(store, actor, resource, method);
		const stats = await store.stats(resource, url, scope.match, actor);
		const message =
			resource === 'ticketing-system-turn'
				? 'Estadísticas obtenidas con información completa'
				: resource === 'citizen-report'
					? 'Estadísticas de reportes ciudadanos obtenidas correctamente'
					: 'Estadísticas obtenidas correctamente';
		return json(resource, ok([stats], message));
	}
	if (method === 'GET' && segs[0] === 'field-values' && segs[1]) {
		const field_path = decodeURIComponent(segs[1] ?? '').trim();
		if (!field_path) throw new Error(field_values_missing_field_error());
		const columns = field_value_columns(store, resource);
		if (
			field_values_denied(
				resource,
				field_path,
				columns,
				FIELD_VALUES_ALLOW,
				field_value_refs(store, resource),
				field_values_session(actor),
			)
		) {
			return json(
				resource,
				fail(FIELD_VALUES_DENIED_MESSAGE, 400, { code: 'validation_error', field: field_path })
					.body,
				400,
			);
		}
		const termino = String(url.searchParams.get('termino') ?? '').trim();
		const scope = await record_rule_scope(store, actor, resource, method);
		// #327/#329: valores y conteos de la MISMA vista de la lista (filtros de
		// las otras columnas y contexto de la ruta, p. ej. el padre de la subtabla).
		const view_where = await field_values_view_where(store, resource, url, actor, field_path);
		const include_inactive = query_list(url).include_inactive;
		const cache_key = JSON.stringify({
			field_path,
			termino,
			include_inactive,
			actor: String(actor?._id ?? ''),
			match: scope.match ?? null,
			where: view_where ?? null,
		});
		const options = await cached_query(`fv:${resource}`, cache_key, async () => {
			const computed = await computed_distinct_counts(store, resource, field_path, {
				q: termino,
				mongo_match: scope.match,
				where: view_where,
				include_inactive,
			});
			const counted =
				computed ??
				(typeof store.distinct_counts === 'function'
					? await store.distinct_counts(resource, field_path, {
							q: termino,
							mongo_match: scope.match,
							where: view_where,
							include_inactive,
						})
					: null);
			const values = counted
				? counted.map((row) => row.v)
				: await store.distinct(resource, field_path, termino, scope.match);
			const metadata = await load_state_fields_metadata(store, resource);
			if (!state_field_for(metadata, field_path)) {
				const bound = store.has(resource)
					? store.loc(resource).columns.find((column) => column.name === field_path)?.option_list
					: undefined;
				const listed = await general_choice_options(
					store,
					model_id_for_resource(resource),
					field_path,
					bound,
				);
				if (listed) {
					const listed_counts = counted
						? new Map(
								field_values_from_counts(counted, field_path, null).map((o) => [o.value, o.count]),
							)
						: null;
					return listed_counts
						? listed.map((o) => ({ ...o, count: listed_counts.get(String(o.value)) ?? 0 }))
						: listed;
				}
			}
			return filter_pedido_estado_options(
				store,
				actor,
				resource,
				field_path,
				await label_ref_field_values(
					store,
					resource,
					field_path,
					counted
						? field_values_from_counts(counted, field_path, state_field_for(metadata, field_path))
						: field_values_from_distinct(values, field_path, state_field_for(metadata, field_path)),
				),
			);
		});
		return json(resource, ok(options, field_values_message(field_path), options.length));
	}
	if (method === 'GET' && segs[0] === 'export.csv' && segs.length === 1) {
		const { q, include_inactive, where, ids } = query_list(url);
		const scope = await record_rule_scope(store, actor, resource, method);
		const list_where = await resolve_list_filters(store, resource, where);
		return stream_export_csv(store, resource, {
			q,
			include_inactive,
			where: list_where,
			ids,
			mongo_match: scope.match,
		});
	}
	if (method === 'POST' && segs[0] === 'mass-query' && segs.length === 1) {
		const b = await body();
		const ids = (Array.isArray(b.ids) ? b.ids.map(String) : []).filter(Boolean);
		const capped = ids.slice(0, MASS_QUERY_MAX_IDS);
		const scope = await record_rule_scope(store, actor, resource, 'GET');
		const { rows, total } = await store.find_many(resource, {
			ids: capped,
			take: capped.length || 1,
			skip: 0,
			include_inactive: true,
			populate: false,
			skip_total: true,
			mongo_match: scope.match,
		});
		return json(
			resource,
			ok(await finalize_rows(store, resource, rows, 'list'), 'Consulta masiva', total),
		);
	}
	if (
		method === 'GET' &&
		resource === 'products' &&
		segs[0] === 'batch' &&
		segs[1] === 'estado' &&
		segs.length === 2
	) {
		const reply = product_batch_status(String(url.searchParams.get('id') ?? '').trim());
		return json(resource, reply.body, reply.status);
	}
	if (method === 'PUT' && segs[0] === 'batch' && segs.length === 1) {
		if (is_print_template_resource(resource)) {
			throw new Error('Method not implemented.');
		}
		if (is_physical_count_resource(resource)) {
			throw new Error('Los conteos físicos no soportan operaciones batch');
		}
		// El lote no pasa por apply_uploads: escribiría name_stored y related_model del cliente.
		if (resource === 'attachment-management') {
			throw new Error('Los adjuntos no soportan operaciones batch');
		}
		assert_inventory_ledger_write(resource, 'batch');
		if (resource === 'delivery-return') {
			throw new Error('Las devoluciones no soportan operaciones batch');
		}
		const dry_run = ['1', 'true'].includes(String(url.searchParams.get('dry_run') ?? '').trim());
		if (is_location_resource(resource)) {
			if (dry_run) throw new Error('La simulación no aplica al árbol de ubicaciones');
			const raw = await body();
			const payload = Array.isArray(raw)
				? { lineas: raw }
				: (as_object(raw) as Record<string, unknown>);
			return json(resource, await import_location_tree_from_body(store, payload));
		}
		const b = await body();
		const items = Array.isArray(b) ? b : Array.isArray(b.rows) ? b.rows : [];
		const match = String(url.searchParams.get('batch_match_field') ?? '').trim();
		const lista_id = String(url.searchParams.get('lista_id') ?? '').trim();
		if (product_batch_simulation_omitted(resource, items.length, dry_run)) {
			return json(resource, product_batch_simulation_body());
		}
		const run = (on_progress?: (progress: BatchImportProgress) => void) =>
			run_batch_import({
				store,
				resource,
				rows: items,
				match_field: match || null,
				lista_id: lista_id || null,
				row_numbers: Array.isArray(b.row_numbers) ? b.row_numbers : undefined,
				dry_run,
				on_progress,
				// La vista previa avisa lo que «Cargar» rechazaría al dar de alta (#506).
				validate_create:
					resource === 'user-pin'
						? undefined
						: (doc) => {
								apply_schema_setters(resource, doc);
								assert_required_fields(resource, doc, required_fields_for(resource));
							},
				persist_create: async (doc) =>
					store.insert(
						resource,
						await before_create(
							store,
							resource,
							resource === 'user-pin'
								? (await prepare_user_pin_write(store, doc, null)).persisted
								: await prepare_user_write(resource, doc, true),
							actor,
						),
					),
				// El lote de PIN debe hashear igual que el PATCH: nunca guardar plain_pin.
				persist_update: async (id, doc) =>
					store.update(
						resource,
						id,
						resource === 'user-pin'
							? await prepare_user_pin_batch_update(store, id, doc)
							: await prepare_user_write(resource, doc, false),
					),
			});
		if (product_batch_is_large(resource, items.length, dry_run)) {
			const reply = begin_product_batch({
				total: items.length,
				run: (on_progress) => run(on_progress),
			});
			return json(resource, reply.body, reply.status);
		}
		return json(resource, await run());
	}
	if (method === 'GET' && segs.length === 3 && segs[1] === 'array') {
		const field_path = decodeURIComponent(segs[2] ?? '').trim();
		if (!field_path) {
			throw new Error('No se proporciono el campo de arreglo solicitado.');
		}
		const doc = await store.find_id(resource, segs[0]!);
		if (!doc) {
			return json(resource, ok([], 'No se encontro el registro solicitado.', 0));
		}
		if (resource === 'pos-session' && pos_session_detail_requires_pin(doc, actor)) {
			await assert_pos_pin(
				store,
				req,
				segs[0]!,
				{ method: 'GET', path: '/pos-session/:id', label: 'Restaurar sesion POS' },
				actor,
			);
		}
		if (is_dashboard_resource(resource)) {
			const access = await dashboard_access(store, actor);
			if (!dashboard_is_visible(doc, access)) {
				return json(resource, ok([], 'No se encontro el registro solicitado.', 0));
			}
		}
		const scope = await record_rule_scope(store, actor, resource, method);
		await assert_id_in_scope(store, resource, segs[0]!, doc, scope, method);
		const [populated] = await finalize_rows(
			store,
			resource,
			await store.populate_docs(resource, [doc]),
			'detail',
		);
		const detail = is_project_resource(resource)
			? await hydrate_project(store, populated)
			: populated;
		const resolved = resolve_value_by_path(detail, field_path);
		if (!Array.isArray(resolved)) {
			throw new Error(`El campo "${field_path}" no es un arreglo en el registro solicitado.`);
		}
		const sort_field = String(url.searchParams.get('campoSort') ?? '').trim();
		const sort_order = Number(url.searchParams.get('sort')) === -1 ? -1 : 1;
		const sorted = sort_array_items([...resolved], sort_field, sort_order);
		const desde = non_negative_int(url.searchParams.get('desde'), 0);
		const limite_raw = url.searchParams.get('limite');
		const limite =
			limite_raw == null || limite_raw === ''
				? sorted.length
				: non_negative_int(limite_raw, sorted.length);
		const sliced =
			limite > 0 ? sorted.slice(desde, desde + limite) : sorted.slice(desde);
		return json(
			resource,
			ok(
				sliced as ImperiumDoc[],
				`Campo "${field_path}" obtenido correctamente.`,
				sorted.length,
			),
		);
	}
	if (method === 'DELETE' && segs[0] === 'id' && segs[1] && segs.length === 2) {
		if (is_print_template_resource(resource)) {
			throw new Error('Method not implemented.');
		}
		if (resource === 'delivery-package') {
			throw new Error('No se eliminan bultos. Usa «Anular bulto» para liberar el empaque.');
		}
		if (is_dashboard_resource(resource)) {
			const existing = await store.find_id(resource, segs[1]!);
			const access = await dashboard_access(store, actor);
			if (!dashboard_can_manage(existing, access)) {
				throw new Error('Solo el dueño del tablero puede eliminarlo');
			}
		}
		if (resource === 'delivery-return') {
			throw new Error('Las devoluciones no se pueden eliminar manualmente');
		}
		if (is_physical_count_resource(resource)) {
			throw new Error('Los conteos físicos no se pueden eliminar manualmente');
		}
		if (is_location_resource(resource)) {
			throw new Error('Las ubicaciones no soportan borrado manual');
		}
		assert_inventory_ledger_write(resource, 'delete');
		const scope = await record_rule_scope(store, actor, resource, method);
		const doc = await store.find_id(resource, segs[1]);
		if (is_user_resource(resource)) refuse_seed_admin_delete(doc ?? null);
		await assert_id_in_scope(store, resource, segs[1], doc, scope, method);
		await assert_no_incoming_references(store, resource, segs[1]!);
		if (is_pattern_parts_resource(resource)) {
			const deleted = await soft_delete_pattern_part(store, segs[1]!);
			return json(resource, ok([deleted], pattern_part_delete_message()));
		}
		const deleted = await store.remove(resource, segs[1]);
		if (!deleted) return json(resource, fail('No encontrado', 404).body, 404);
		if (resource === 'pos-tickets') await after_pos_ticket_mutate(store, doc, deleted);
		if (is_pattern_condition_resource(resource)) {
			await after_pattern_condition_delete(store, deleted);
			return json(resource, ok([deleted], pattern_condition_delete_message()));
		}
		if (resource === 'pedidos') await after_pedido_mutate(store, 'delete', deleted);
		return json(
			resource,
			await with_module_info(
				store,
				resource,
				ok([deleted], resource === 'pedidos' ? 'Pedido eliminado' : 'Eliminado correctamente'),
			),
		);
	}
	if (method === 'GET' && segs.length === 0) {
		const listed = await read_list_docs(store, resource, url, actor);
		const schema_validation = await schema_validation_for(store, resource);
		const list_fields = (schema_validation.metadata?.custom_fields?.fields ??
			[]) as CustomFieldDefinition[];
		const tipo = with_custom_list_instance_type(
			instance_type(store, resource, listed.rows),
			list_fields,
		);
		const fv_denied = list_fv_denied(store, resource, Object.keys(tipo), field_values_session(actor));
		if (listed.empty_project) {
			return json(resource, await with_module_info(store, resource, {
				...ok([], 'Sin proyecto especificado', 0),
				tipo_de_instancia: tipo,
				fv_denied,
				schema_validation,
			}));
		}
		return json(resource, await with_module_info(store, resource, {
			...ok(
				listed.rows,
				listed.excel ? 'Datos exportados para Excel con todas las columnas' : list_message(resource),
				listed.total,
			),
			tipo_de_instancia: tipo,
			fv_denied,
			schema_validation,
		}));
	}
	if (method === 'GET' && segs.length === 1) {
		const doc = is_postgres_table_tracker_resource(resource)
			? await lookup_tracker(store, segs[0]!)
			: await store.find_id(resource, segs[0]!);
		if (resource === 'pos-session' && pos_session_detail_requires_pin(doc, actor)) {
			await assert_pos_pin(
				store,
				req,
				segs[0]!,
				{ method: 'GET', path: '/pos-session/:id', label: 'Restaurar sesion POS' },
				actor,
			);
		}
		if (!doc) {
			return json(
				resource,
				fail(
					is_postgres_table_tracker_resource(resource)
						? 'No se encontró el modelo solicitado.'
						: 'No encontrado',
					404,
				).body,
				404,
			);
		}
		if (is_dashboard_resource(resource)) {
			const access = await dashboard_access(store, actor);
			if (!dashboard_is_visible(doc, access)) {
				return json(resource, fail('Tablero no encontrado', 404).body, 404);
			}
		}
		const scope = await record_rule_scope(store, actor, resource, method);
		await assert_id_in_scope(store, resource, segs[0]!, doc, scope, method);
		const [populated] = await finalize_rows(
			store,
			resource,
			await store.populate_docs(resource, [doc]),
			'detail',
		);
		let detail = is_project_resource(resource)
			? await hydrate_project(store, populated)
			: populated;
		if (resource === 'access-rights' && detail) {
			detail = await access_right_group_for_form(store, detail);
		}
		return json(resource, await with_module_info(store, resource, {
			...ok([detail], detail_message(resource)),
			schema_validation: await schema_validation_for(store, resource),
		}));
	}
	if (method === 'POST' && segs.length === 0) {
		assert_inventory_ledger_write(resource, 'create');
		let turn_claim: TurnCreateClaim<ImperiumDoc> | null = null;
		let confirmar_inventario_inconsistente = false;
		let permitir_faltante_pedido = false;
		let incoming = await prepare_user_write(
			resource,
			await apply_uploads(store, resource, await body(), actor, {
				method: 'POST',
			}),
			true,
		);
		if (resource === 'pedidos') {
			const raw_faltante = incoming.permitir_faltante_existencia;
			permitir_faltante_pedido = raw_faltante === true || raw_faltante === 'true';
			delete incoming.permitir_faltante_existencia;
			incoming = await prepare_pedido_create(store, incoming, actor, {
				permitir_faltante: permitir_faltante_pedido,
			});
		}
		if (resource === 'contacto') {
			incoming = strip_contacto_rutas(incoming);
			if (actor && !is_seed_admin(actor)) {
				incoming = con_vendedor_asignado(incoming, await build_access(store, actor), actor);
			}
		}
		if (resource === 'delivery-package') {
			const raw_flag = incoming.confirmar_inventario_inconsistente;
			confirmar_inventario_inconsistente = raw_flag === true || raw_flag === 'true';
			delete incoming.confirmar_inventario_inconsistente;
			if (!confirmar_inventario_inconsistente) {
				const pedido_id = String(incoming.pedido ?? '').trim();
				const pedido = pedido_id ? await store.find_id('pedidos', pedido_id) : null;
				if (pedido && pedido.is_active !== false) {
					const inconsistencias = await list_delivery_package_inventory_inconsistencies(
						store,
						pedido,
						incoming.contenido,
					);
					if (inconsistencias.length) {
						const message =
							'El inventario registrado no alcanza para apartar. Confirma si en físico sí está.';
						return json(
							resource,
							{
								data: [],
								total_elementos: 0,
								message,
								error: message,
								requiere_confirmacion_inventario: true,
								inconsistencias,
							},
							409,
						);
					}
				}
			}
			incoming = await prepare_delivery_package_create(store, incoming, {
				confirmar_inventario_inconsistente,
			});
		}
		if (resource === 'delivery-return') {
			incoming = await prepare_delivery_return_create(store, incoming);
		}
		if (is_delivery_route_resource(resource)) {
			incoming = await prepare_delivery_route_write(store, incoming);
		}
		if (resource === 'purchase-order') {
			incoming = await prepare_purchase_order_create(store, incoming);
		}
		if (resource === 'purchase-request') {
			incoming = await prepare_purchase_request_create(store, incoming, actor);
		}
		if (resource === 'supplier-invoice') {
			incoming = await prepare_supplier_invoice_create(store, incoming);
		}
		if (resource === 'ticketing-system-turn') {
			turn_claim = claim_turn_confirm(incoming.client_request_id);
			delete incoming.client_request_id;
			if (turn_claim.status === 'replay') {
				const turn = await turn_claim.turn;
				return json(resource, ok([turn], 'Turno ya registrado'), 200);
			}
			try {
				incoming = await prepare_ticketing_turn_create(store, incoming);
			} catch (error) {
				if (turn_claim.status === 'new') turn_claim.fail(error);
				throw error;
			}
		}
		if (resource === 'pos-session') {
			incoming = await prepare_pos_session_create(store, incoming, actor);
		}
		if (resource === 'pos-tickets') {
			incoming = await prepare_pos_ticket_create(store, incoming, actor);
			const replayed = take_offline_pos_replay(incoming);
			if (replayed) {
				return json(resource, ok([replayed], 'Ticket ya registrado'), 200);
			}
			incoming = await prepare_pos_return(store, incoming);
			await assert_pos_pin(
				store,
				req,
				String(incoming.pos_session ?? ''),
				{ method: 'POST', path: '/pos-tickets', label: 'Crear ticket POS' },
				actor,
			);	incoming = await refund_return_to_card(terminal, incoming);
		}
		if (resource === 'products') {
			incoming = await prepare_product_write(store, incoming);
		}
		if (resource === 'extras-venta') {
			incoming = prepare_extra_venta_write(incoming);
		}
		if (resource === 'vehicle') {
			incoming = await prepare_vehicle_write(store, incoming);
		}
		if (is_location_resource(resource)) {
			incoming = await prepare_location_write(store, incoming);
		}
		if (is_physical_count_resource(resource)) {
			incoming = await prepare_physical_count_create(store, incoming);
		}
		const project_seed = incoming;
		if (is_project_resource(resource)) {
			incoming = prepare_project_write(incoming, actor);
		}
		if (is_project_task_resource(resource)) {
			incoming = prepare_project_task_write(incoming, actor);
		}
		if (is_personal_task_resource(resource)) {
			incoming = prepare_personal_task_write(incoming, actor);
		}
		if (is_citizen_report_resource(resource)) {
			incoming = await prepare_citizen_report_write(store, incoming, true);
		}
		if (is_dashboard_resource(resource)) {
			incoming = prepare_dashboard_write(
				incoming,
				actor,
				await dashboard_access(store, actor),
				true,
			);
		}
		if (is_view_preset_resource(resource)) {
			incoming = prepare_view_preset_create(incoming, actor);
		}
		if (is_asociacion_resource(resource)) {
			incoming = prepare_asociacion_write(incoming, null, true);
		}
		if (is_incidencia_resource(resource)) {
			incoming = prepare_incidencia_write(incoming, true);
		}
		if (is_registro_asistencia_resource(resource)) {
			incoming = prepare_registro_asistencia_write(incoming, actor, true);
		}
		if (is_lista_asistencia_resource(resource)) {
			incoming = await prepare_lista_asistencia_write(store, incoming);
		}
		if (resource === 'reports') {
			await assert_report_template_write(store, incoming);
		}
		if (is_print_template_resource(resource)) {
			incoming = await prepare_print_template_write(store, incoming);
		}
		if (is_pattern_parts_resource(resource)) {
			incoming = await prepare_pattern_part_create(store, incoming);
		}
		if (resource === 'auto-increment-control') {
			incoming = await prepare_increment_create(store, incoming);
		}
		if (resource === 'api-keys') {
			incoming = await prepare_api_key_create(store, incoming);
		}
		let user_pin_notice: UserPinWriteNotice | undefined;
		if (resource === 'user-pin') {
			const prepared = await prepare_user_pin_write(store, incoming, null);
			incoming = prepared.persisted;
			user_pin_notice = prepared.notice;
		}
		if (resource === 'lectura') {
			incoming = await prepare_lectura_write(store, incoming);
			if (!incoming.fecha_lectura) incoming.fecha_lectura = new Date().toISOString();
		}
		if (resource === 'violation') {
			incoming = await prepare_violation_create(store, incoming);
		}
		let doc: ImperiumDoc;
		try {
			doc = await before_create(store, resource, incoming, actor);
		} catch (error) {
			if (turn_claim?.status === 'new') turn_claim.fail(error);
			throw error;
		}
		let created: ImperiumDoc;
		try {
			created = await store.insert(resource, doc);
		} catch (error) {
			if (turn_claim?.status === 'new') turn_claim.fail(error);
			throw error;
		}
		if (turn_claim?.status === 'new') turn_claim.settle(created);
		if (resource === 'products') void reportar_observacion_catalogo(created).catch(() => {});
		if (resource === 'attachment-management') bind_deferred_image_optimize(store, created);
		await link_attachments_to_record(store, resource, created);
		const notice = user_pin_notice
			? finalize_user_pin_notice(user_pin_notice, created, actor ? String(actor._id) : '')
			: await after_create(store, resource, created, actor);
		if (is_pattern_parts_resource(resource)) await after_pattern_part_write(store, created);
		if (is_pattern_condition_resource(resource)) {
			await after_pattern_condition_create(store, created);
		}
		if (resource === 'pedidos') {
			await after_pedido_mutate(store, 'create', created, null, {
				permitir_faltante: permitir_faltante_pedido,
			});
		}
		if (resource === 'access-rights') await link_access_right_to_group(store, created);
		if (resource === 'ticketing-system-turn') {
			schedule_ticketing_room_notice(() => notify_ticketing_rooms(store));
		}
		if (resource === 'purchase-order') {
			await sync_inbound_supplier_invoice(store, created);
			await ensure_pending_reception_from_purchase_order(store, created);
		}
		if (is_project_resource(resource)) {
			await after_project_write(store, created, project_seed, actor);
		}
		let result = created;
		if (resource === 'auto-increment-control') {
			const model_name = String(created.model_name ?? '');
			const increment_field = String(created.increment_field ?? '');
			if (model_name && increment_field) {
				const next = await store.next_auto_increment(model_name, increment_field);
				const shown = await store.find_id(resource, String(created._id));
				result = {
					...(shown ?? created),
					current_sequence: next,
					sequence: next,
					next_sequence: next,
					current_real_value: shown?.current_real_value ?? next,
				};
			}
		}
		if (resource === 'delivery-package') {
			await after_delivery_package_mutate(
				store,
				String(created.pedido ?? ''),
				confirmar_inventario_inconsistente
					? { permitir_inventario_inconsistente: true }
					: undefined,
			);
			result = (await store.find_id(resource, String(created._id))) ?? created;
		}
		if (is_project_resource(resource)) {
			result = (await store.find_id(resource, String(created._id))) ?? created;
			result = await hydrate_project(store, result);
		}
		if (is_registro_asistencia_resource(resource)) {
			result = await snapshot_attendance_entries(store, created);
		}
		let [populated] = await finalize_rows(
			store,
			resource,
			await store.populate_docs(resource, [result]),
			'detail',
		);
		if (resource === 'access-rights' && populated) {
			populated = await access_right_group_for_form(store, populated);
		}
		const message =
			resource === 'pos-session'
				? 'Sesión creada'
				: resource === 'pos-tickets'
				? 'Ticket creado'
				: resource === 'pedidos'
					? 'Pedido creado'
					: resource === 'delivery-package'
						? 'Bulto creado correctamente'
						: resource === 'delivery-return'
							? 'Devolución creada correctamente'
							: resource === 'purchase-order'
								? 'Orden de compra creada correctamente'
								: resource === 'vehicle'
									? 'Vehículo creado correctamente'
									: is_location_resource(resource)
										? 'Ubicación creada correctamente'
									: is_physical_count_resource(resource)
										? 'Conteo creado correctamente'
										: is_project_resource(resource)
										? 'Proyecto creado'
										: is_project_task_resource(resource)
											? 'Tarea de proyecto creada'
											: is_personal_task_resource(resource)
												? 'Tarea personal creada'
												: is_citizen_report_resource(resource)
													? 'Reporte ciudadano creado'
													: is_dashboard_resource(resource)
														? 'Tablero creado'
														: is_view_preset_resource(resource)
															? 'Configuración creada'
															: is_asociacion_resource(resource)
																? 'Asociación registrada correctamente'
																: is_incidencia_resource(resource)
																	? 'Incidencia registrada'
																	: is_registro_asistencia_resource(resource)
																		? 'Registro de asistencia creado'
																		: is_lista_asistencia_resource(resource)
																			? 'Fila de asistencia creada'
																			: resource === 'physical-device'
																				? 'Dispositivo creado'
																				: is_pattern_parts_resource(resource)
																					? pattern_part_create_message()
																					: is_pattern_condition_resource(resource)
																						? pattern_condition_create_message()
																						: resource === 'auto-increment-control'
																							? 'Control de auto-incremento creado correctamente.'
																							: resource === 'user-pin'
																								? 'PIN creado correctamente'
																								: 'Registro creado';
		const created_body = notice
			? { ...ok([populated], message), user_pin_notice: notice }
			: ok([populated], message);
		return json(resource, await with_module_info(store, resource, created_body), 201);
	}
	if (method === 'PUT' && segs.length === 0) {
		assert_inventory_ledger_write(resource, 'update');
		const raw = await body();
		const id = String(raw._id ?? raw.id ?? '');
		if (!id) return json(resource, fail('Se necesita un id para actualizar').body, 400);
		const previous = await store.find_id(resource, id);
		if (resource === 'pos-session') {
			const pin_route = pos_session_write_pin_route('PUT', previous?.status, raw);
			if (pin_route) {
				await assert_pos_pin(store, req, id, pin_route.route, actor, pin_route.options);
			}
		}
		if (resource === 'pedidos') {
			await assert_pedido_readable(store, actor, id, previous);
		}
		const scope = await record_rule_scope(store, actor, resource, method);
		await assert_id_in_scope(store, resource, id, previous, scope, method);
		let b = await prepare_user_write(
			resource,
			await apply_uploads(store, resource, raw, actor, {
				method: 'PUT',
				record_id: id,
				previous,
			}),
			false,
		);
		if (resource === 'api-keys') {
			b = prepare_api_key_update(b, previous);
		}
		if (resource === 'pedidos') {
			b = await prepare_pedido_update(store, b, actor, previous);
		}
		if (resource === 'contacto') b = strip_contacto_rutas(b);
		if (resource === 'delivery-package') {
			b = await prepare_delivery_package_update(store, b, previous);
		}
		if (resource === 'delivery-return') {
			b = await prepare_delivery_return_update(store, b, previous);
		}
		if (is_delivery_route_resource(resource)) {
			b = await prepare_delivery_route_write(store, b, previous);
		}
		if (resource === 'purchase-order') {
			b = await prepare_purchase_order_update(b, previous);
		}
		if (resource === 'purchase-request') {
			b = await prepare_purchase_request_update(store, b, previous);
		}
		if (resource === 'supplier-invoice') {
			b = await prepare_supplier_invoice_update(store, b, previous);
		}
		if (resource === 'pos-session') {
			b = await prepare_pos_session_update(store, b, previous, actor);
		}
		if (resource === 'products') {
			b = await prepare_product_write(store, b, String(previous?._id ?? ''));
		}
		if (resource === 'extras-venta') {
			b = prepare_extra_venta_write(b, previous);
		}
		if (resource === 'vehicle') {
			b = await prepare_vehicle_write(store, b, previous);
		}
		if (is_location_resource(resource)) {
			b = await prepare_location_write(store, b, previous);
		}
		if (is_physical_count_resource(resource)) {
			b = await prepare_physical_count_update(store, b, previous);
		}
		const project_seed = b;
		if (is_project_resource(resource)) {
			b = prepare_project_write(b, actor, previous);
		}
		if (is_project_task_resource(resource)) {
			b = prepare_project_task_write({ ...previous, ...b }, actor);
		}
		if (is_personal_task_resource(resource)) {
			assert_personal_task_owner(previous, actor);
			b = prepare_personal_task_write({ ...previous, ...b }, actor);
		}
		if (is_citizen_report_resource(resource)) {
			b = await prepare_citizen_report_write(store, b, false);
		}
		if (is_dashboard_resource(resource)) {
			const access = await dashboard_access(store, actor);
			if (!dashboard_can_manage(previous, access)) {
				throw new Error('Solo el dueño del tablero puede modificarlo');
			}
			b = prepare_dashboard_write(b, actor, access, false);
		}
		if (is_asociacion_resource(resource)) {
			b = prepare_asociacion_write(b, previous, false);
		}
		if (is_incidencia_resource(resource)) {
			b = prepare_incidencia_write(b, false);
		}
		if (is_registro_asistencia_resource(resource)) {
			if (!previous) throw new Error('No se encontró el registro de asistencia a actualizar');
			b = prepare_registro_asistencia_write({ ...previous, ...b }, actor, false);
		}
		if (is_lista_asistencia_resource(resource)) {
			if (!previous) throw new Error('No se encontró la fila de asistencia a actualizar');
			b = await prepare_lista_asistencia_write(store, { ...previous, ...b });
		}
		if (resource === 'reports') {
			await assert_report_template_write(store, { ...previous, ...b });
		}
		if (is_print_template_resource(resource)) {
			b = await prepare_print_template_write(store, { ...previous, ...b });
		}
		if (is_pattern_parts_resource(resource)) {
			b = await prepare_pattern_part_update(b, previous);
		}
		let user_pin_notice: UserPinWriteNotice | undefined;
		if (resource === 'user-pin') {
			if (!previous) throw new Error('No se encontro el PIN a actualizar');
			const prepared = await prepare_user_pin_write(store, b, previous);
			b = prepared.persisted;
			user_pin_notice = prepared.notice;
		}
		if (resource === 'lectura') {
			b = await prepare_lectura_write(store, b);
		}
		if (resource === 'violation') {
			b = await prepare_violation_update(store, b);
		}
		const updated = await store.update(resource, id, b);
		if (updated && resource === 'attachment-management') {
			bind_deferred_image_optimize(store, updated);
		}
		if (updated) await link_attachments_to_record(store, resource, updated);
		if (!updated) return json(resource, fail('No encontrado', 404).body, 404);
		if (resource === 'products') void reportar_observacion_catalogo(updated).catch(() => {});
		if (resource === 'lectura') await after_lectura_update(store, previous, updated);
		if (resource === 'pos-tickets') await after_pos_ticket_mutate(store, previous, updated);
		if (resource === 'pedidos') await after_pedido_mutate(store, 'update', updated, previous);
		if (resource === 'access-rights') await link_access_right_to_group(store, updated);
		if (is_pattern_parts_resource(resource)) {
			await after_pattern_part_write(store, updated, previous);
		}
		if (is_pattern_condition_resource(resource)) {
			await after_pattern_condition_update(store, updated, previous);
		}
		if (resource === 'purchase-order') {
			await sync_inbound_supplier_invoice(store, updated);
			await ensure_pending_reception_from_purchase_order(store, updated);
		}
		if (is_project_resource(resource)) {
			await after_project_write(store, updated, project_seed, actor, previous);
		}
		if (resource === 'delivery-package') {
			await after_delivery_package_mutate(
				store,
				String(previous?.pedido ?? ''),
				String(updated.pedido ?? ''),
			);
		}
		let shown = updated;
		if (is_project_resource(resource)) {
			shown = await hydrate_project(store, updated);
		}
		let [populated] = await finalize_rows(
			store,
			resource,
			await store.populate_docs(resource, [shown]),
			'detail',
		);
		if (resource === 'access-rights' && populated) {
			populated = await access_right_group_for_form(store, populated);
		}
		const update_message =
			resource === 'pedidos'
				? 'Pedido actualizado'
				: resource === 'delivery-package'
					? 'Bulto actualizado correctamente'
					: resource === 'delivery-return'
						? 'Devolución actualizada correctamente'
						: resource === 'purchase-order'
							? 'Orden de compra actualizada correctamente'
							: resource === 'vehicle'
								? 'Vehículo actualizado correctamente'
								: is_location_resource(resource)
									? 'Ubicación actualizada correctamente'
								: is_physical_count_resource(resource)
									? 'Conteo actualizado correctamente'
									: is_project_resource(resource)
									? 'Proyecto actualizado correctamente'
									: is_project_task_resource(resource)
										? 'Tarea de proyecto actualizada correctamente'
										: is_personal_task_resource(resource)
											? 'Tarea personal actualizada correctamente'
											: is_incidencia_resource(resource)
												? 'Incidencia actualizada correctamente'
												: is_registro_asistencia_resource(resource)
													? 'Actualizado correctamente'
													: is_lista_asistencia_resource(resource)
														? 'Fila de asistencia actualizada correctamente'
														: is_pattern_parts_resource(resource)
															? pattern_part_update_message()
															: resource === 'user-pin'
																? 'PIN actualizado correctamente'
																: 'Actualizado correctamente';
		const update_body = user_pin_notice
			? {
					...ok([populated], update_message),
					user_pin_notice: finalize_user_pin_notice(
						user_pin_notice,
						updated,
						actor ? String(actor._id) : '',
					),
				}
			: ok([populated], update_message);
		return json(resource, await with_module_info(store, resource, update_body));
	}
	if (method === 'PATCH' && segs.length === 1) {
		assert_inventory_ledger_write(resource, 'update');
		const raw_patch = await body();
		const previous = await store.find_id(resource, segs[0]!);
		if (resource === 'pos-session') {
			const pin_route = pos_session_write_pin_route('PATCH', previous?.status, raw_patch);
			if (pin_route) {
				await assert_pos_pin(store, req, segs[0]!, pin_route.route, actor, pin_route.options);
			}
		}
		// #384: un pedido que no se puede leer tampoco se puede cambiar.
		if (resource === 'pedidos') {
			await assert_pedido_readable(store, actor, segs[0]!, previous);
		}
		const scope = await record_rule_scope(store, actor, resource, method);
		await assert_id_in_scope(store, resource, segs[0]!, previous, scope, method);
		let patched = await prepare_user_write(
			resource,
			await apply_uploads(store, resource, raw_patch, actor, {
				method: 'PATCH',
				record_id: segs[0],
				previous,
			}),
			false,
		);
		if (resource === 'pos-session' && previous) {
			patched = await prepare_pos_session_update(store, patched, previous, actor);
		}
		if (resource === 'pedidos') {
			patched = await prepare_pedido_update(store, patched, actor, previous);
		}
		if (resource === 'contacto') patched = strip_contacto_rutas(patched);
		if (resource === 'delivery-package') {
			patched = await prepare_delivery_package_update(store, patched, previous);
		}
		if (resource === 'delivery-return') {
			patched = await prepare_delivery_return_update(store, patched, previous);
		}
		if (is_delivery_route_resource(resource)) {
			patched = await prepare_delivery_route_write(store, patched, previous);
		}
		if (resource === 'purchase-order') {
			patched = await prepare_purchase_order_update(patched, previous);
		}
		if (resource === 'purchase-request') {
			patched = await prepare_purchase_request_update(store, patched, previous);
		}
		if (resource === 'supplier-invoice') {
			patched = await prepare_supplier_invoice_update(store, patched, previous);
		}
		if (resource === 'products') {
			patched = await prepare_product_write(store, patched, String(previous?._id ?? ''));
		}
		if (resource === 'extras-venta') {
			patched = prepare_extra_venta_write(patched, previous);
		}
		if (resource === 'vehicle') {
			patched = await prepare_vehicle_write(store, patched, previous);
		}
		if (is_location_resource(resource)) {
			patched = await prepare_location_write(store, patched, previous);
		}
		if (is_physical_count_resource(resource)) {
			patched = await prepare_physical_count_update(store, patched, previous);
		}
		const project_seed = patched;
		if (is_project_resource(resource)) {
			patched = prepare_project_write({ ...previous, ...patched }, actor, previous);
		}
		if (is_project_task_resource(resource)) {
			patched = prepare_project_task_write({ ...previous, ...patched }, actor);
		}
		if (is_personal_task_resource(resource)) {
			assert_personal_task_owner(previous, actor);
			patched = prepare_personal_task_write(patched, actor);
		}
		if (is_citizen_report_resource(resource)) {
			patched = await prepare_citizen_report_write(store, patched, false);
		}
		if (is_dashboard_resource(resource)) {
			const access = await dashboard_access(store, actor);
			if (!dashboard_can_manage(previous, access)) {
				throw new Error('Solo el dueño del tablero puede modificarlo');
			}
			patched = prepare_dashboard_write(patched, actor, access, false);
		}
		if (is_asociacion_resource(resource)) {
			patched = prepare_asociacion_write(patched, previous, false);
		}
		if (is_incidencia_resource(resource)) {
			patched = prepare_incidencia_write(patched, false);
		}
		if (is_registro_asistencia_resource(resource)) {
			if (!previous) throw new Error('No se encontró el registro de asistencia a actualizar');
			patched = prepare_registro_asistencia_write({ ...previous, ...patched }, actor, false);
		}
		if (is_lista_asistencia_resource(resource)) {
			if (!previous) throw new Error('No se encontró la fila de asistencia a actualizar');
			patched = await prepare_lista_asistencia_write(store, { ...previous, ...patched });
		}
		if (resource === 'reports') {
			await assert_report_template_write(store, { ...previous, ...patched });
		}
		if (is_print_template_resource(resource)) {
			patched = await prepare_print_template_write(store, { ...previous, ...patched });
		}
		if (is_pattern_parts_resource(resource)) {
			patched = await prepare_pattern_part_update(patched, previous);
		}
		const updated = await store.update(resource, segs[0]!, patched);
		if (updated && resource === 'attachment-management') {
			bind_deferred_image_optimize(store, updated);
		}
		if (updated) await link_attachments_to_record(store, resource, updated);
		if (!updated) return json(resource, fail('No encontrado', 404).body, 404);
		if (resource === 'products') void reportar_observacion_catalogo(updated).catch(() => {});
		if (resource === 'pos-tickets') await after_pos_ticket_mutate(store, previous, updated);
		if (resource === 'pedidos') await after_pedido_mutate(store, 'update', updated, previous);
		if (resource === 'access-rights') await link_access_right_to_group(store, updated);
		if (is_pattern_parts_resource(resource)) {
			await after_pattern_part_write(store, updated, previous);
		}
		if (is_pattern_condition_resource(resource)) {
			await after_pattern_condition_update(store, updated, previous);
		}
		if (resource === 'purchase-order') {
			await sync_inbound_supplier_invoice(store, updated);
			await ensure_pending_reception_from_purchase_order(store, updated);
		}
		if (is_project_resource(resource)) {
			await after_project_write(store, updated, project_seed, actor, previous);
		}
		if (resource === 'delivery-package') {
			await after_delivery_package_mutate(
				store,
				String(previous?.pedido ?? ''),
				String(updated.pedido ?? ''),
			);
		}
		let shown = updated;
		if (is_project_resource(resource)) {
			shown = await hydrate_project(store, updated);
		}
		let [decorated] = await finalize_rows(
			store,
			resource,
			await store.populate_docs(resource, [shown]),
			'detail',
		);
		if (resource === 'access-rights' && decorated) {
			decorated = await access_right_group_for_form(store, decorated);
		}
		return json(
			resource,
			await with_module_info(
				store,
				resource,
			ok(
				[decorated],
				resource === 'pedidos'
					? 'Pedido actualizado'
					: resource === 'delivery-package'
						? 'Bulto actualizado correctamente'
						: resource === 'delivery-return'
							? 'Devolución actualizada correctamente'
							: resource === 'purchase-order'
								? 'Orden de compra actualizada correctamente'
								: resource === 'vehicle'
									? 'Vehículo actualizado correctamente'
									: is_location_resource(resource)
										? 'Ubicación actualizada correctamente'
									: is_physical_count_resource(resource)
										? 'Conteo actualizado correctamente'
										: is_project_resource(resource)
										? 'Proyecto actualizado correctamente'
										: is_project_task_resource(resource)
											? 'Tarea de proyecto actualizada correctamente'
											: is_personal_task_resource(resource)
												? 'Tarea personal actualizada correctamente'
												: is_incidencia_resource(resource)
													? 'Incidencia actualizada correctamente'
													: is_registro_asistencia_resource(resource)
														? 'Actualizado correctamente'
														: is_lista_asistencia_resource(resource)
															? 'Fila de asistencia actualizada correctamente'
															: is_pattern_parts_resource(resource)
																? pattern_part_update_message()
																: 'Actualizado correctamente',
			),
			),
		);
	}
	return null;
}

function is_excel_export(url: URL) {
	const raw = String(url.searchParams.get('export_excel') ?? '').trim().toLowerCase();
	return raw === '1' || raw === 'true';
}

/**
 * #327/#329: el `where` que usaría la lista para este recurso, sin la columna
 * cuyos valores se piden (su propio filtro no debe esconder sus opciones).
 */
async function field_values_view_where(
	store: ImperiumStore,
	resource: string,
	url: URL,
	actor: ImperiumDoc | null,
	field_path: string,
): Promise<Record<string, unknown>> {
	const q = query_list(url);
	let where = { ...q.where };
	for (const key of Object.keys(where)) {
		if (key === field_path) delete where[key];
	}
	if (is_personal_task_resource(resource)) {
		const uid = String(actor?._id ?? '');
		if (uid) where.owner_user = uid;
	}
	if (is_incidencia_resource(resource)) where = apply_incidencia_list_where(where);
	if (is_registro_asistencia_resource(resource)) where = apply_registro_asistencia_list_where(where);
	if (is_lista_asistencia_resource(resource)) where = apply_lista_asistencia_list_where(where);
	if (resource === 'reports') where = apply_report_list_where(store, where);
	where = await resolve_list_filters(store, resource, where);
	return strip_root_parent_where(where);
}

async function read_list_docs(
	store: ImperiumStore,
	resource: string,
	url: URL,
	actor: ImperiumDoc | null,
): Promise<{ rows: ImperiumDoc[]; total: number; empty_project?: boolean; excel?: boolean }> {
	const q = query_list(url);
	if (is_project_task_resource(resource) && !q.where.project_id) {
		return { rows: [], total: 0, empty_project: true };
	}
	if (is_personal_task_resource(resource)) {
		const uid = String(actor?._id ?? '');
		if (!uid) throw new Error('No se pudo resolver el usuario actual');
		q.where.owner_user = uid;
	}
	if (is_incidencia_resource(resource)) {
		q.where = apply_incidencia_list_where(q.where);
	}
	if (is_registro_asistencia_resource(resource)) {
		q.where = apply_registro_asistencia_list_where(q.where);
	}
	if (is_lista_asistencia_resource(resource)) {
		q.where = apply_lista_asistencia_list_where(q.where);
	}
	if (resource === 'reports') {
		q.where = apply_report_list_where(store, q.where);
	}
	q.where = await resolve_list_filters(store, resource, q.where);
	const where = strip_root_parent_where(q.where);
	const scope = await record_rule_scope(store, actor, resource, 'GET');
	const excel = is_excel_export(url);
	const found = await store.find_many(resource, {
		...q,
		where: Object.keys(where).length ? where : undefined,
		mongo_match: scope.match,
		take: q.where.parent_task === '__root__' || q.where.parent_task_id === '__root__' ? 2000 : q.take,
		list_project: !excel,
	});
	let filtered = apply_root_parent_filter(resource, q.where, found.rows);
	if (is_lista_asistencia_resource(resource) && !url.searchParams.get('campoSort')) {
		filtered = [...filtered].sort((a, b) => {
			const by_number = Number(a.numero_lista ?? 0) - Number(b.numero_lista ?? 0);
			if (by_number) return by_number;
			return String(a.alumno_nombre_snapshot ?? a.name ?? '').localeCompare(
				String(b.alumno_nombre_snapshot ?? b.name ?? ''),
				'es',
			);
		});
	}
	const total = filtered.length === found.rows.length ? found.total : filtered.length;
	let decorated = await finalize_rows(store, resource, filtered, excel ? 'excel' : 'list');
	if (is_dashboard_resource(resource)) {
		const access = await dashboard_access(store, actor);
		if (!access.full) {
			decorated = decorated.filter((doc) => dashboard_is_visible(doc, access));
			decorated = await attach_custom_list_fields(store, resource, filtered, decorated);
			return { rows: decorated, total: decorated.length, excel };
		}
	}
	decorated = await attach_custom_list_fields(store, resource, filtered, decorated);
	return { rows: decorated, total, excel };
}

async function attach_custom_list_fields(
	store: ImperiumStore,
	resource: string,
	source: ImperiumDoc[],
	projected: ImperiumDoc[],
) {
	const fields = await load_custom_field_definitions(store, model_id_for_resource(resource));
	return apply_custom_list_values(source, projected, fields);
}

function tag_ids(value: unknown): string[] {
	return as_array(value)
		.map((item) => {
			if (item && typeof item === 'object') {
				const rec = item as Record<string, unknown>;
				return String(rec._id ?? rec.id ?? '');
			}
			return String(item ?? '');
		})
		.filter(Boolean);
}

async function populate_shared_tags(
	store: ImperiumStore,
	docs: ImperiumDoc[],
): Promise<ImperiumDoc[]> {
	if (!store.has('tags') || !docs.length) return docs;
	const ids = [...new Set(docs.flatMap((doc) => tag_ids(doc.tags)))];
	if (!ids.length) return docs;
	const { rows } = await store.find_many('tags', {
		ids,
		take: ids.length,
		include_inactive: true,
		populate: false,
	});
	const by_id = new Map(rows.map((row) => [String(row._id), row]));
	return docs.map((doc) => {
		const current = as_array(doc.tags);
		if (!current.length) return doc;
		return {
			...doc,
			tags: current.map((item) => {
				const id =
					item && typeof item === 'object'
						? String((item as ImperiumDoc)._id ?? (item as ImperiumDoc).id ?? '')
						: String(item ?? '');
				const tag = by_id.get(id);
				if (!tag) return item;
				return {
					_id: tag._id,
					name: tag.name,
					description: tag.description ?? '',
					color: tag.color ?? '',
				};
			}),
		};
	});
}

async function finalize_rows(
	store: ImperiumStore,
	resource: string,
	rows: ImperiumDoc[],
	mode: 'list' | 'detail' | 'excel',
): Promise<ImperiumDoc[]> {
	const project = mode === 'list';
	if (is_pedido_resource(resource) && mode !== 'detail') {
		const flat = store.flatten_list_docs(
			resource,
			await con_consecutivo_vendedor(store, await enrich_pedidos_list(store, rows)),
		);
		return project ? project_list_docs(resource, flat) : flat;
	}
	if (resource === 'contacto') {
		const decorated = await decorate_contacto_rutas(store, rows);
		if (mode === 'detail') return populate_shared_tags(store, decorated);
		const flat = store.flatten_list_docs(resource, decorated);
		return project ? project_list_docs(resource, flat) : flat;
	}
	if (is_delivery_route_resource(resource)) {
		const decorated = await decorate_delivery_routes(store, rows, mode === 'excel' ? 'list' : mode);
		const flat = store.flatten_list_docs(resource, decorated);
		return project ? project_list_docs(resource, flat) : flat;
	}
	if (resource === 'inventory-reception' && mode !== 'detail') {
		const flat = store.flatten_list_docs(resource, decorate_inventory_reception_list(rows));
		return project ? project_list_docs(resource, flat) : flat;
	}
	if (resource === 'inventory-stock-quant' && mode !== 'detail') {
		const flat = store.flatten_list_docs(
			resource,
			await decorate_inventory_stock_quant_list(store, rows),
		);
		return project ? project_list_docs(resource, flat) : flat;
	}
	if (resource === 'attachment-management' && mode !== 'detail') {
		const flat = store.flatten_list_docs(resource, await decorate_attachment_list(store, rows));
		return project ? project_list_docs(resource, flat) : flat;
	}
	const decorated = decorate_rows(resource, rows);
	if (mode === 'detail') {
		const with_pedido = is_pedido_resource(resource)
			? await con_consecutivo_vendedor(
				store,
				await Promise.all(decorated.map((row) => hydrate_pedido_detail(store, row))),
			)
			: decorated;
		return populate_shared_tags(store, with_pedido);
	}
	const flat = store.flatten_list_docs(resource, decorated);
	return project ? project_list_docs(resource, flat) : flat;
}

function decorate_rows(resource: string, rows: ImperiumDoc[]): ImperiumDoc[] {
	if (is_pedido_resource(resource)) return rows.map((row) => decorate_pedido(row, 'detail'));
	if (resource === 'products') return rows.map(decorate_product);
	if (resource === 'vehicle') return rows.map(decorate_vehicle);
	if (resource === 'pos-tickets') return rows.map(decorate_pos_ticket);
	if (is_physical_count_resource(resource)) return rows.map(decorate_physical_count);
	if (resource === 'custom-field-control') return rows.map(decorate_custom_field_control);
	if (resource === 'user-pin') return rows.map(serialize_user_pin_record);
	return rows;
}

function decorate_custom_field_control(doc: ImperiumDoc): ImperiumDoc {
	return { ...doc, fields_count: as_array(doc.fields).length };
}

/**
 * El original hace $lookup de `created_by_id` → `usuarios.nombre`.
 */
async function decorate_attachment_list(
	store: ImperiumStore,
	rows: ImperiumDoc[],
): Promise<ImperiumDoc[]> {
	const ids = [
		...new Set(
			rows
				.map((row) => String(row.created_by_id ?? '').trim())
				.filter((id) => /^[a-f0-9]{24}$/i.test(id)),
		),
	];
	const names = new Map<string, string>();
	if (ids.length && store.has('user')) {
		const { rows: users } = await store.find_many('user', {
			ids,
			take: ids.length,
			include_inactive: true,
			populate: false,
		});
		for (const user of users) {
			names.set(String(user._id), String(user.name ?? user.nombre ?? '').trim());
		}
	}
	return rows.map((row) => ({
		...row,
		created_by: names.get(String(row.created_by_id ?? '').trim()) ?? '',
	}));
}

/** Ticket POS cancelado por el CRUD: libera el apartado abierto o revierte el reingreso de la devolución. */
async function after_pos_ticket_mutate(
	store: ImperiumStore,
	previous: ImperiumDoc | null,
	current: ImperiumDoc | null,
): Promise<void> {
	if (!previous) return;
	await release_layaway_on_cancel(store, previous, current);
	const was_live = previous.is_active !== false && !POS_CANCELLED_STATES.has(String(previous.state ?? '').toLowerCase());
	const now_live = !!current && current.is_active !== false && !POS_CANCELLED_STATES.has(String(current.state ?? '').toLowerCase());
	if (is_linked_return(previous) && was_live && !now_live) await revert_pos_return_entry(store, previous);
}

const POS_CANCELLED_STATES = new Set(['cancelado', 'canceled', 'cancelled']);

function decorate_pos_ticket(doc: ImperiumDoc): ImperiumDoc {
	const items = as_array(doc.items).map((raw) => {
		const item = as_object(raw);
		const product = as_object(item.item_id);
		const item_id = String(product._id ?? item.item_id ?? '');
		const item_name = String(item.item_name ?? product.name ?? '').trim();
		return { ...item, item_id, ...(item_name ? { item_name } : {}) };
	});
	return { ...doc, items };
}

function list_message(resource: string) {
	if (resource === 'font-awesome-icon-catalog') return 'Íconos de Font Awesome';
	if (resource === 'custom-pattern-increment-sequence-parts') {
		return 'Partes del patrón cargadas correctamente.';
	}
	return 'Elementos encontrados.';
}

function detail_message(resource: string) {
	if (resource === 'delivery-package') return 'Bulto encontrado';
	if (resource === 'delivery-return') return 'Devolución encontrada';
	if (resource === 'vehicle') return 'Vehículo encontrado';
	if (resource === 'font-awesome-icon-catalog') return 'Ícono encontrado';
	if (resource === 'purchase-order') return 'Orden de compra encontrada';
	if (resource === 'pos-session') return 'Sesión encontradda';
	if (resource === 'physical-device') return 'Dispositivo encontrado';
	if (resource === 'custom-pattern-increment-sequence-parts') {
		return 'Parte del patrón encontrada.';
	}
	if (is_postgres_table_tracker_resource(resource)) {
		return 'Modelo encontrado correctamente.';
	}
	if (is_location_resource(resource)) return 'Ubicación encontrada';
	if (is_physical_count_resource(resource)) return 'Conteo encontrado';
	if (is_dashboard_resource(resource)) return 'Tablero encontrado';
	if (is_view_preset_resource(resource)) return 'Configuración encontrada';
	return 'Registro encontrado';
}

function instance_type(
	store: ImperiumStore,
	resource: string,
	_rows: ImperiumDoc[],
): Record<string, { nombre_encabezado: string; tipo: string }> {
	const projected = list_instance_type(resource);
	if (projected) return decorate_list_instance_type(resource, projected);
	const keys = ['_id', 'name', 'description', 'is_active', '_ref'];
	for (const col of store.loc(resource).columns) {
		if (USER_SECRET_KEYS.has(col.name) || ALWAYS_SECRET_KEYS.has(col.name)) continue;
		if (!keys.includes(col.name)) keys.push(col.name);
	}
	const out: Record<string, { nombre_encabezado: string; tipo: string }> = {};
	for (const k of keys) {
		out[k] = { nombre_encabezado: k.replace(/_/g, ' '), tipo: 'string' };
	}
	return decorate_list_instance_type(resource, out);
}

export const USER_SECRET_KEYS = new Set([
	'password',
	'reset_password_token_hash',
	'reset_password_expires',
	'reset_password_kind',
	'recovery_token',
	'recovery_expires',
]);
/** El original nunca selecciona `pin_hash` en list/detalle; solo en verify. */
export const ALWAYS_SECRET_KEYS = new Set(['pin_hash']);

function is_user_resource(resource: string) {
	return resource === 'user' || resource === 'usuario';
}

function strip_user_secrets(doc: ImperiumDoc): ImperiumDoc {
	const out = { ...doc };
	for (const key of USER_SECRET_KEYS) delete out[key];
	return out;
}

function strip_always_secrets(doc: ImperiumDoc): ImperiumDoc {
	const out = { ...doc };
	for (const key of ALWAYS_SECRET_KEYS) delete out[key];
	return out;
}

function sanitize_payload(resource: string, body: unknown): unknown {
	if (!body || typeof body !== 'object') return body;
	const payload = body as Record<string, unknown>;
	if (!Array.isArray(payload.data)) return payload;
	return {
		...payload,
		data: payload.data.map((item) => {
			if (!item || typeof item !== 'object') return item;
			const stripped = strip_always_secrets(item as ImperiumDoc);
			return is_user_resource(resource) ? strip_user_secrets(stripped) : stripped;
		}),
	};
}

export async function prepare_user_write(
	resource: string,
	doc: ImperiumDoc,
	require_password: boolean,
): Promise<ImperiumDoc> {
	if (!is_user_resource(resource)) return doc;
	const out: ImperiumDoc = apply_public_user_create({ ...doc });
	if (typeof out.email === 'string') out.email = out.email.trim().toLowerCase();
	if (out.password === undefined) {
		if (require_password) assert_password_policy(out.password);
		return out;
	}
	const value = typeof out.password === 'string' ? out.password : '';
	if (!require_password && value.trim() === '') {
		delete out.password;
		return out;
	}
	const plain = assert_password_policy(out.password);
	const argon2 = await import('argon2');
	out.password = await argon2.hash(plain, {
		type: argon2.argon2id,
		memoryCost: 2 ** 16,
		timeCost: 3,
		parallelism: 1,
	});
	return out;
}

function resolve_value_by_path(source: Record<string, unknown>, path: string): unknown {
	return path.split('.').reduce<unknown>((current, segment) => {
		if (
			current === null ||
			current === undefined ||
			typeof current !== 'object' ||
			Array.isArray(current)
		) {
			return undefined;
		}
		return (current as Record<string, unknown>)[segment];
	}, source);
}

function non_negative_int(raw: string | null, fallback: number): number {
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return fallback;
	return Math.trunc(parsed);
}

function sort_array_items(items: unknown[], sort_field: string, sort_order: 1 | -1): unknown[] {
	if (!sort_field) return items;
	return items.sort((left, right) => {
		const left_value = resolve_sort_value(left, sort_field);
		const right_value = resolve_sort_value(right, sort_field);
		return compare_sort_values(left_value, right_value, sort_order);
	});
}

function resolve_sort_value(item: unknown, sort_field: string): unknown {
	if (item === null || item === undefined) return item;
	if (typeof item !== 'object' || Array.isArray(item)) {
		return sort_field === 'value' ? item : undefined;
	}
	return resolve_value_by_path(item as Record<string, unknown>, sort_field);
}

function compare_sort_values(left: unknown, right: unknown, sort_order: 1 | -1): number {
	if (left === right) return 0;
	if (left === null || left === undefined) return 1;
	if (right === null || right === undefined) return -1;
	const normalized_left = normalize_sort_value(left);
	const normalized_right = normalize_sort_value(right);
	if (normalized_left < normalized_right) return -1 * sort_order;
	if (normalized_left > normalized_right) return 1 * sort_order;
	return 0;
}

function normalize_sort_value(value: unknown): number | string | boolean {
	if (value instanceof Date) return value.getTime();
	if (typeof value === 'string') return value.toLocaleLowerCase();
	if (typeof value === 'number' || typeof value === 'boolean') return value;
	return JSON.stringify(value);
}

function json(resource: string, body: unknown, status = 200): Response {
	return Response.json(sanitize_payload(resource, body), { status });
}

export const MASS_QUERY_MAX_IDS = 500;
export const EXPORT_PAGE_SIZE = 1000;

function stream_export_csv(
	store: ImperiumStore,
	resource: string,
	input: {
		q?: string;
		include_inactive?: boolean;
		where: Record<string, unknown>;
		ids?: string[];
		mongo_match?: Record<string, unknown> | null;
	},
): Response {
	const max_rows = Number(process.env.EXPORT_STREAM_MAX_ROWS ?? 1_000_000);
	const encoder = new TextEncoder();
	const base_where = Object.keys(input.where).length ? { ...input.where } : {};
	let after_id = '';
	let cols: string[] | null = null;
	let emitted = 0;
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (emitted >= max_rows) {
				controller.close();
				return;
			}
			const take = Math.min(EXPORT_PAGE_SIZE, max_rows - emitted);
			const where = { ...base_where };
			if (after_id) where.id = { gt: after_id };
			const { rows } = await store.find_many(resource, {
				q: input.q,
				take,
				include_inactive: input.include_inactive,
				where: Object.keys(where).length ? where : undefined,
				ids: input.ids,
				mongo_match: input.mongo_match,
				populate: false,
				skip_total: true,
				sort: 'id:asc',
			});
			if (!rows.length) {
				if (!cols) controller.enqueue(encoder.encode(''));
				controller.close();
				return;
			}
			const decorated = await finalize_rows(store, resource, rows, 'list');
			if (!cols) {
				const keys = new Set<string>();
				for (const row of decorated) for (const key of Object.keys(row)) keys.add(key);
				cols = [...keys]
					.filter((key) => key !== 'payload' && !USER_SECRET_KEYS.has(key))
					.slice(0, 40);
				controller.enqueue(encoder.encode(`${cols.join(',')}\n`));
			}
			controller.enqueue(
				encoder.encode(`${decorated.map((row) => cols!.map((col) => csv(row[col])).join(',')).join('\n')}\n`),
			);
			emitted += rows.length;
			after_id = String(rows[rows.length - 1]?._id ?? rows[rows.length - 1]?.id ?? '');
			if (rows.length < take) controller.close();
		},
	});
	return new Response(stream, {
		headers: {
			'content-type': 'text/csv; charset=utf-8',
			'content-disposition': `attachment; filename="${resource}.csv"`,
		},
	});
}

function csv(v: unknown): string {
	if (v == null) return '';
	const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
	if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
	return s;
}

async function before_create(
	store: ImperiumStore,
	resource: string,
	doc: ImperiumDoc,
	actor: ImperiumDoc | null,
): Promise<ImperiumDoc> {
	const incoming = { ...doc };
	if (actor?._id && incoming.created_by === undefined) {
		incoming.created_by = String(actor._id);
	}
	if (resource === 'pos-tickets') await assert_pos_ticket_stock(store, incoming);
	return assign_document_increments(store, resource, incoming);
}

async function after_create(
	store: ImperiumStore,
	resource: string,
	created: ImperiumDoc,
	actor: ImperiumDoc | null,
): Promise<unknown> {
	if (resource === 'pos-session') {
		return maybe_create_pos_session_pin(store, created, actor);
	}
	if (resource === 'lectura') {
		await after_lectura_create(store, created);
		return null;
	}
	if (resource !== 'pos-tickets') return null;
	await assert_return_within_sale(store, created);
	await register_pos_ticket_exit(store, created);
	await register_layaway_effects(store, created);
	await register_quote_conversion(store, created);
	if (is_linked_return(created)) {
		const restock_result = await register_pos_return_entry(store, created);
		await store.update('pos-tickets', String(created._id), { restock_result });
	}
}

