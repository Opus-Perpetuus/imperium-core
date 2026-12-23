/**
 * Sesión POS y tickets: create/update, consecutivo y cierre como el service original.
 */
import { as_array, as_object, type ImperiumDoc } from './envelope.ts';
import { find_increment_control } from './custom-pattern-render.ts';
import { normalize_lineas_con_extras } from './extras-venta.ts';
import { extras_de_carrito } from './offline/extras-venta-linea.ts';
import { CREDIT_METHOD, TICKET_ABONO, prepare_credit_rules } from './pos-credit.ts';
import { TICKET_ABONO_APARTADO, TICKET_APARTADO, prepare_layaway_rules } from './pos-layaway.ts';
import { TICKET_COTIZACION, prepare_quote_rules } from './pos-quote.ts';
import { STORE_CREDIT_METHOD, prepare_store_credit_sale } from './pos-store-credit.ts';
import { CARD_REFUNDS_KEY, card_refunds_total, non_cash_amount, payments_by_method, prepare_pos_payments } from './pos-payments.ts';
import type { ImperiumStore } from './store.ts';

const TICKET_VENTA = 'VENTA';
const TICKET_DEVOLUCION = 'DEVOLUCION';
const TICKET_RETIRO = 'RETIRO_MANUAL_CAJA';
/** Entrada de efectivo a la caja (cambio, fondo extra): suma a la caja esperada. */
export const TICKET_ENTRADA = 'ENTRADA_EFECTIVO';
const TICKET_TYPES = new Set([
	TICKET_VENTA,
	TICKET_DEVOLUCION,
	TICKET_RETIRO,
	TICKET_ENTRADA,
	TICKET_ABONO,
	TICKET_APARTADO,
	TICKET_ABONO_APARTADO,
	TICKET_COTIZACION,
]);
export const POS_REPORT_PARTIAL = 'VENTAS_PARCIAL';
export const POS_REPORT_CLOSE = 'CIERRE_CAJA';
const INVALID_SIGNATURES = new Set([
	'null',
	'undefined',
	'[object object]',
	'[object file]',
	'[object blob]',
]);

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function ref_id(value: unknown): string {
	if (value == null) return '';
	if (typeof value === 'object') return String((value as { _id?: unknown })._id ?? '').trim();
	return String(value).trim();
}

export function round_money(value: number): number {
	return Number((Number(value) || 0).toFixed(2));
}

function actor_id(actor: ImperiumDoc | null): string {
	return text(actor?._id);
}

export const OFFLINE_POS_REPLAY_FLAG = '__offline_replay';

export function offline_pos_ref(client_key: string): string {
	const key = text(client_key);
	if (!key) throw new Error('Falta la clave del ticket offline');
	return `offline-pos:${key}`;
}

export function take_offline_pos_replay(doc: ImperiumDoc): ImperiumDoc | null {
	if (doc[OFFLINE_POS_REPLAY_FLAG] !== true) return null;
	const copy = { ...doc };
	delete copy[OFFLINE_POS_REPLAY_FLAG];
	return copy;
}

function normalize_branch_slug(name: string): string {
	const normalized = String(name ?? '')
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-zA-Z0-9 ]+/g, ' ')
		.trim()
		.replace(/\s+/g, '-')
		.toUpperCase();
	return normalized || 'SIN-SUCURSAL';
}

function normalize_signature(value: unknown): string {
	if (typeof value !== 'string') return '';
	const normalized = value.trim();
	if (!normalized) return '';
	if (INVALID_SIGNATURES.has(normalized.toLowerCase())) return '';
	return normalized;
}

function usage_entry(params: {
	started_at?: string;
	used_by_user?: string;
	cashier?: unknown;
	cashier_name?: string;
	release_reason?: string;
	ended_at?: string;
}): ImperiumDoc {
	return {
		started_at: params.started_at ?? new Date().toISOString(),
		used_by_user: params.used_by_user ?? null,
		cashier: params.cashier ?? null,
		cashier_name: params.cashier_name ?? '',
		release_reason: params.release_reason ?? '',
		...(params.ended_at ? { ended_at: params.ended_at } : {}),
	};
}

export function release_usage_history(session: ImperiumDoc, reason: string): ImperiumDoc[] {
	const history = as_array(session.usage_history).map((raw) => ({ ...as_object(raw) }));
	const last = history[history.length - 1];
	if (last && !last.ended_at) {
		last.ended_at = new Date().toISOString();
		last.release_reason = reason;
	}
	return history;
}

function activate_usage_history(
	session: ImperiumDoc,
	actor: ImperiumDoc | null,
	cashier: unknown,
	cashier_name: string,
): ImperiumDoc[] {
	const history = as_array(session.usage_history).map((raw) => ({ ...as_object(raw) }));
	const last = history[history.length - 1];
	if (last && !last.ended_at) {
		last.used_by_user = actor_id(actor) || text(last.used_by_user);
		last.cashier = cashier || last.cashier;
		last.cashier_name = cashier_name || text(last.cashier_name);
		return history;
	}
	history.push(
		usage_entry({
			used_by_user: actor_id(actor) || text(session.created_by),
			cashier,
			cashier_name,
		}),
	);
	return history;
}

async function resolve_branch_name(store: ImperiumStore, branch_id: string): Promise<string> {
	if (!branch_id) return 'SIN-SUCURSAL';
	const branch = store.has('branchoffice')
		? await store.find_id('branchoffice', branch_id)
		: null;
	return text(branch?.name ?? branch?._name) || 'SIN-SUCURSAL';
}

async function resolve_cashier_name(store: ImperiumStore, cashier_id: string): Promise<string> {
	if (!cashier_id || !store.has('employee')) return '';
	const employee = await store.find_id('employee', cashier_id);
	return text(employee?.name);
}

const POS_SESSION_STATUS_ALIASES: Record<string, string> = {
	abierta: 'abierta',
	open: 'abierta',
	ABIERTA: 'abierta',
	cerrada: 'cerrada',
	closed: 'cerrada',
	CERRADA: 'cerrada',
	cancelada: 'cancelada',
	canceled: 'cancelada',
	cancelled: 'cancelada',
	CANCELADA: 'cancelada',
};

export function normalize_pos_session_status_value(value: unknown): string {
	const raw = text(value);
	if (!raw) return raw;
	return POS_SESSION_STATUS_ALIASES[raw] ?? POS_SESSION_STATUS_ALIASES[raw.toLowerCase()] ?? raw;
}

/**
 * Cerrar o reabrir pide el diálogo de PIN una sola vez. `reload` queda en
 * false: la transición no programa otra carga de la lista ni del motivo.
 */
export function resolve_pos_session_status_prompt(input: {
	previous_status: unknown;
	next_status: unknown;
	dialog_open: boolean;
}): {
	ask_pin: boolean;
	open_dialog: boolean;
	reload: boolean;
	normalized_status: string;
} {
	const previous = normalize_pos_session_status_value(input.previous_status);
	const next = normalize_pos_session_status_value(input.next_status);
	const was_open = previous === 'abierta';
	const will_open = next === 'abierta';
	const changes_open_state = Boolean(next) && next !== previous && was_open !== will_open;
	const ask_pin = changes_open_state;
	return {
		ask_pin,
		open_dialog: ask_pin && !input.dialog_open,
		reload: false,
		normalized_status: next,
	};
}

export function is_pos_session_open(doc: ImperiumDoc): boolean {
	const raw = text(doc.status ?? doc.estado).toLowerCase();
	return raw === 'abierta' || raw === 'open';
}

export function actor_can_restore_pos_session(
	session: ImperiumDoc | null,
	actor: ImperiumDoc | null,
): boolean {
	if (!session || !actor || !is_pos_session_open(session)) return false;
	const uid = actor_id(actor);
	if (!uid) return false;
	if (ref_id(session.created_by) === uid) return true;
	const history = as_array(session.usage_history).map(as_object);
	const active = [...history].reverse().find((entry) => !text(entry.ended_at));
	return ref_id(active?.used_by_user) === uid;
}

/** Leer el registro para restaurar la caja reta el PIN también al dueño. */
export function pos_session_detail_requires_pin(
	session: ImperiumDoc | null,
	actor: ImperiumDoc | null,
): boolean {
	if (actor_can_restore_pos_session(session, actor)) return true;
	return true;
}

/** Tomar la caja (en uso, cajero o historial de uso) siempre reta el PIN (#493). */
export function pos_session_patch_takes_session(patch: ImperiumDoc): boolean {
	if (patch.on_use === true) return true;
	if (patch.cashier != null && text(patch.cashier) !== '') return true;
	return patch.usage_history !== undefined;
}

export type PosSessionPinRoute = {
	route: { method: string; path: string; label: string };
	options?: { skip_assignee_check?: boolean };
};

/**
 * Qué PIN pide el núcleo antes de escribir una sesión POS. Se decide aquí y no
 * en la pantalla: ni la guía, ni una recarga, ni una sesión nueva toman o
 * cierran la caja sin PIN (#493).
 */
export function pos_session_write_pin_route(
	method: 'PUT' | 'PATCH',
	previous_status: unknown,
	patch: ImperiumDoc,
): PosSessionPinRoute | null {
	const prompt = resolve_pos_session_status_prompt({
		previous_status,
		next_status: patch.status,
		dialog_open: false,
	});
	if (prompt.ask_pin) {
		return {
			route: { method: 'PATCH', path: '/pos-session/:id', label: 'Cerrar o reabrir sesion POS' },
			options: { skip_assignee_check: true },
		};
	}
	if (method === 'PUT') {
		return { route: { method: 'PUT', path: '/pos-session', label: 'Actualizar sesion POS' } };
	}
	if (pos_session_patch_takes_session(patch)) {
		return { route: { method: 'PATCH', path: '/pos-session/:id', label: 'Tomar sesion POS' } };
	}
	return null;
}

const POS_WORK_MODES = new Set(['ONLINE', 'OFFLINE']);

function normalize_runtime_product_snapshot(snapshot: unknown): ImperiumDoc | undefined {
	const product = as_object(snapshot);
	if (!Object.keys(product).length) return undefined;
	return {
		_id: text(product._id),
		name: text(product.name),
		description: text(product.description),
		codigo: text(product.codigo),
		image: text(product.image),
		costoVenta: round_money(Number(product.costoVenta ?? 0)),
		etiquetas: as_array(product.etiquetas)
			.map((tag) => text(tag))
			.filter(Boolean),
		unidad: text(product.unidad),
		positional_code: text(product.positional_code),
	};
}

function normalize_runtime_item(item: unknown): ImperiumDoc | null {
	const runtime_item = as_object(item);
	if (!Object.keys(runtime_item).length) return null;
	const product_id = text(runtime_item.product_id);
	const quantity = Number(runtime_item.quantity ?? 0);
	const unit_price = Number(runtime_item.unit_price ?? 0);
	if (!product_id || !Number.isFinite(quantity) || quantity <= 0) return null;
	const extras = extras_de_carrito(runtime_item.extras);
	const extras_ofrecidos = extras_de_carrito(runtime_item.extras_ofrecidos);
	return {
		product_id,
		quantity: Math.max(1, Math.trunc(quantity)),
		unit_price: Number.isFinite(unit_price) && unit_price > 0 ? round_money(unit_price) : 0,
		product_snapshot: normalize_runtime_product_snapshot(runtime_item.product_snapshot),
		...(extras.length ? { extras } : {}),
		...(extras_ofrecidos.length ? { extras_ofrecidos } : {}),
	};
}

function normalize_runtime_client(client: unknown): ImperiumDoc | null {
	const runtime_client = as_object(client);
	if (!Object.keys(runtime_client).length) return null;
	return {
		_id: text(runtime_client._id),
		name: text(runtime_client.name),
		calle: text(runtime_client.calle),
		numeroInterior: text(runtime_client.numeroInterior),
		numeroExterior: text(runtime_client.numeroExterior),
		colonia: text(runtime_client.colonia),
		codigoPostal: text(runtime_client.codigoPostal),
		estado: text(runtime_client.estado),
		pais: text(runtime_client.pais),
		ciudad: text(runtime_client.ciudad),
	};
}

export function normalize_pos_runtime_state(raw_state: unknown): ImperiumDoc {
	const runtime_state = as_object(raw_state);
	const raw_mode = text(runtime_state.mode ?? 'ONLINE').toUpperCase();
	const mode = POS_WORK_MODES.has(raw_mode) ? raw_mode : 'ONLINE';
	const raw_sequence = Number(runtime_state.sequence ?? 1);
	const raw_cash = Number(runtime_state.cash ?? 0);
	const items = as_array(runtime_state.items)
		.map(normalize_runtime_item)
		.filter((item): item is ImperiumDoc => Boolean(item));
	return {
		mode,
		sequence: Number.isFinite(raw_sequence) && raw_sequence > 0 ? Math.trunc(raw_sequence) : 1,
		cash: Number.isFinite(raw_cash) && raw_cash > 0 ? round_money(raw_cash) : 0,
		items,
		client: normalize_runtime_client(runtime_state.client),
		updated_at: new Date().toISOString(),
	};
}

export function assert_pos_runtime_writable(session: ImperiumDoc | null, actor: ImperiumDoc | null) {
	const current_user_id = actor_id(actor);
	if (!current_user_id) {
		throw new Error('No se pudo validar el usuario que intenta guardar el POS');
	}
	if (!session) {
		throw new Error('La sesión POS especificada no existe');
	}
	if (session.is_active === false) {
		throw new Error('No se puede guardar el POS porque la sesión está inactiva');
	}
	if (!is_pos_session_open(session)) {
		throw new Error('No se puede guardar el POS porque la sesión no está abierta');
	}
	const active_usage = [...as_array(session.usage_history)].reverse().find((raw) => {
		const entry = as_object(raw);
		return !text(entry.ended_at);
	});
	const active_usage_user_id = ref_id(as_object(active_usage).used_by_user);
	const created_by_user_id = ref_id(session.created_by);
	if (created_by_user_id !== current_user_id && active_usage_user_id !== current_user_id) {
		throw new Error('No se puede guardar el POS porque la sesión no pertenece al usuario actual');
	}
}

export async function preview_pos_consecutive(store: ImperiumStore): Promise<number> {
	let floor = 0;
	if (store.has('pos-session')) {
		floor = await store.max_numeric('pos-session', 'consecutivo');
	}
	if (store.has('auto-increment-control')) {
		const hit = await find_increment_control(store, 'PosSession', 'consecutivo');
		const current = Number(hit?.current_sequence ?? hit?.current ?? hit?.valor ?? 0);
		if (Number.isFinite(current)) floor = Math.max(floor, current);
	}
	return floor + 1;
}

export async function prepare_pos_session_create(
	store: ImperiumStore,
	doc: ImperiumDoc,
	actor: ImperiumDoc | null,
): Promise<ImperiumDoc> {
	const out = { ...doc };
	delete out._id;
	delete out.name;
	delete out.consecutivo;
	delete out.closing_date;
	delete out.fecha_cierre;
	const opening = out.opening_date ?? new Date().toISOString();
	const branch_id = ref_id(out.branch_office) || text(out.branch_office);
	const opening_money = round_money(Number(out.cash_register_opening_money ?? 0));
	if (branch_id && Number.isFinite(opening_money)) {
		const last = await build_last_closure_reference(store, branch_id);
		const suggested = round_money(Number(last.suggested_opening_money ?? 0));
		const difference = round_money(opening_money - suggested);
		const reason = text(out.razon_de_diferencia_con_ultimo_cierre);
		if (difference !== 0 && !reason) {
			throw new Error('Debes especificar la razón de diferencia con el último cierre');
		}
		out.diferencia_de_ultimo_cierre = difference;
		out.razon_de_diferencia_con_ultimo_cierre = difference === 0 ? '' : reason;
	} else {
		out.diferencia_de_ultimo_cierre = 0;
		out.razon_de_diferencia_con_ultimo_cierre = '';
	}
	const consecutivo = await store.next_auto_increment('PosSession', 'consecutivo', {
		resource: 'pos-session',
		context: out,
	});
	const unix = Math.floor(new Date(String(opening)).getTime() / 1000);
	const slug = normalize_branch_slug(await resolve_branch_name(store, branch_id));
	const cashier = out.cashier ? ref_id(out.cashier) || out.cashier : undefined;
	const cashier_name = text(out.cashier_name) || (await resolve_cashier_name(store, text(cashier)));
	const uid = actor_id(actor);
	delete out.on_use;
	return {
		...out,
		consecutivo,
		name: `SES-${consecutivo}-${slug}-${unix}`,
		status: 'abierta',
		estado: 'abierta',
		state: 'abierta',
		on_use: false,
		opening_date: opening,
		created_by: out.created_by ?? uid,
		cashier,
		cashier_name,
		cash_register_opening_money: opening_money,
		usage_history: [],
		branch_office: branch_id || out.branch_office,
	};
}

export async function prepare_pos_session_update(
	store: ImperiumStore,
	doc: ImperiumDoc,
	previous: ImperiumDoc | null,
	actor: ImperiumDoc | null,
): Promise<ImperiumDoc> {
	if (!previous) throw new Error('No se encontró la sesión a actualizar');
	const patch: ImperiumDoc = { ...doc };
	delete patch._id;
	delete patch.id;
	delete patch.name;
	delete patch.consecutivo;
	// El historial de uso lo arma el núcleo; el cliente no lo dicta (#493).
	delete patch.usage_history;

	const cashier_in_patch = patch.cashier != null && text(patch.cashier) !== '';
	const cashier = cashier_in_patch ? ref_id(patch.cashier) || patch.cashier : undefined;
	if (cashier !== undefined) patch.cashier = cashier;

	let cashier_name = text(patch.cashier_name);
	if (!cashier_name && cashier_in_patch) {
		cashier_name = await resolve_cashier_name(store, text(cashier));
	}
	if (cashier_name) patch.cashier_name = cashier_name;
	else delete patch.cashier_name;

	if (doc.on_use === true) {
		const resolved_cashier = cashier ?? previous.cashier;
		const resolved_name =
			cashier_name ||
			text(previous.cashier_name) ||
			(await resolve_cashier_name(store, text(resolved_cashier)));
		patch.usage_history = activate_usage_history(
			previous,
			actor,
			resolved_cashier,
			resolved_name,
		);
		patch.cashier = ref_id(resolved_cashier) || resolved_cashier;
		if (resolved_name) patch.cashier_name = resolved_name;
	}
	if (doc.on_use === false) {
		patch.usage_history = release_usage_history(previous, text(doc.release_reason) || 'VIEW_EXIT');
	}

	if (patch.status !== undefined) {
		const next = normalize_pos_session_status_value(patch.status);
		patch.status = next;
		patch.estado = next;
		patch.state = next;
		if (is_pos_session_open(previous) && next !== 'abierta') {
			patch.closing_date = new Date().toISOString();
			patch.on_use = false;
			patch.usage_history = release_usage_history(
				previous,
				next === 'cancelada' ? 'SESSION_CANCELED' : 'CIERRE_CAJA',
			);
		} else if (next === 'abierta' && !is_pos_session_open(previous)) {
			patch.closing_date = null;
		}
	}
	return patch;
}

export async function prepare_pos_ticket_create(
	store: ImperiumStore,
	doc: ImperiumDoc,
	actor: ImperiumDoc | null,
): Promise<ImperiumDoc> {
	const session_id = text(doc.pos_session);
	if (!session_id) {
		throw new Error('Se requiere el id de la sesión POS para generar el ticket');
	}
	const current_user_id = actor_id(actor);
	if (!current_user_id) {
		throw new Error('No se pudo validar el usuario que intenta generar el ticket');
	}
	const session = await store.find_id('pos-session', session_id);
	if (!session) throw new Error('La sesión POS especificada no existe');
	if (session.is_active === false) {
		throw new Error('No se puede generar el ticket porque la sesión POS está inactiva');
	}
	if (!is_pos_session_open(session)) {
		throw new Error('No se puede generar el ticket porque la sesión POS no está abierta');
	}
	if (session.on_use === false) {
		throw new Error('No se puede generar el ticket porque la sesión POS no está en uso');
	}
	const history = as_array(session.usage_history).map(as_object);
	const active = [...history].reverse().find((entry) => !entry.ended_at);
	const usage_user = text(active?.used_by_user);
	const created_by = text(session.created_by);
	if (created_by !== current_user_id && usage_user !== current_user_id) {
		throw new Error(
			'No se puede generar el ticket porque la sesión POS no pertenece al usuario actual',
		);
	}
	const client_key = text(doc.offline_client_key);
	if (client_key) {
		const existing = await store.find_where('pos-tickets', { ref: offline_pos_ref(client_key) });
		if (existing?._id) {
			if (text(existing.pos_session) !== session_id) {
				throw new Error('La clave offline ya pertenece a otra sesión POS');
			}
			return { ...existing, [OFFLINE_POS_REPLAY_FLAG]: true };
		}
	}
	const ticket_type = text(doc.ticket_type).toUpperCase() || 'VENTA';
	if (!TICKET_TYPES.has(ticket_type)) {
		throw new Error('El tipo de ticket especificado no es válido');
	}
	const out = {
		...doc,
		ticket_type,
		state: 'confirmado',
		pos_session: session_id,
		name: text(doc.name) || text(doc.ticket_sequence) || `Ticket ${new Date().toISOString()}`,
	};
	if (Array.isArray(out.items)) out.items = normalize_lineas_con_extras(out.items, 'unit_price', 'quantity');
	if (client_key) {
		const ref = offline_pos_ref(client_key);
		out.ref = ref;
		out._ref = ref;
	}
	if (ticket_type === TICKET_VENTA || ticket_type === TICKET_COTIZACION) {
		Object.assign(out, await prepare_quote_rules(store, out));
	}
	if (ticket_type === TICKET_COTIZACION) {
		delete out.payments;
		delete out.payment_method;
	}
	if (ticket_type === TICKET_VENTA) {
		Object.assign(out, prepare_pos_payments(out, [CREDIT_METHOD, STORE_CREDIT_METHOD]));
		Object.assign(out, await prepare_credit_rules(store, out));
		Object.assign(out, await prepare_store_credit_sale(store, out));
	}
	if (ticket_type === TICKET_ABONO) {
		Object.assign(out, prepare_pos_payments(out));
		Object.assign(out, await prepare_credit_rules(store, out));
	}
	if (ticket_type === TICKET_APARTADO || ticket_type === TICKET_ABONO_APARTADO) {
		if (!text(out.created_by)) out.created_by = current_user_id;
		Object.assign(out, await prepare_layaway_rules(store, out));
	}
	if (ticket_type === TICKET_ENTRADA) {
		const cash_in_amount = Number(out.cash_in_amount ?? 0);
		const cash_in_reason = text(out.cash_in_reason);
		if (!Number.isFinite(cash_in_amount) || cash_in_amount <= 0) {
			throw new Error('La entrada de efectivo requiere una cantidad mayor a 0');
		}
		if (!cash_in_reason) {
			throw new Error('La entrada de efectivo requiere especificar un motivo');
		}
		out.cash_in_amount = round_money(cash_in_amount);
		out.cash_in_reason = cash_in_reason;
		out.items = [];
	}
	if (ticket_type !== 'RETIRO_MANUAL_CAJA') {
		out.withdrawal_amount = 0;
		out.withdrawal_reason = '';
		out.withdrawal_signature = '';
		return out;
	}
	const withdrawal_amount = Number(out.withdrawal_amount ?? 0);
	const withdrawal_reason = text(out.withdrawal_reason);
	const withdrawal_signature = normalize_signature(out.withdrawal_signature);
	if (!Number.isFinite(withdrawal_amount) || withdrawal_amount <= 0) {
		throw new Error('El retiro manual de caja requiere una cantidad mayor a 0');
	}
	if (!withdrawal_reason) {
		throw new Error('El retiro manual de caja requiere especificar un motivo');
	}
	if (!withdrawal_signature) {
		throw new Error('El retiro manual de caja requiere una firma válida');
	}
	out.withdrawal_amount = withdrawal_amount;
	out.withdrawal_reason = withdrawal_reason;
	out.withdrawal_signature = withdrawal_signature;
	return out;
}

function ticket_created_at(ticket: ImperiumDoc): Date {
	const raw = ticket.createdAt ?? ticket.created_at;
	const date = raw instanceof Date ? raw : new Date(String(raw ?? ''));
	return Number.isNaN(date.getTime()) ? new Date(0) : date;
}

function is_reportable_ticket(ticket: ImperiumDoc, generated_at: Date): boolean {
	if (ticket.is_active === false) return false;
	if (!text(ticket.ticket_sequence)) return false;
	const state = text(ticket.state ?? ticket.estado).toLowerCase();
	if (state === 'cancelado' || state === 'canceled' || state === 'cancelled') return false;
	return ticket_created_at(ticket) <= generated_at;
}

function resolve_withdrawal_amount(ticket: ImperiumDoc, ticket_type: string): number {
	if (ticket_type !== TICKET_RETIRO) return 0;
	const withdrawal_amount = Number(ticket.withdrawal_amount ?? 0);
	if (Number.isFinite(withdrawal_amount) && withdrawal_amount > 0) {
		return round_money(withdrawal_amount);
	}
	return round_money(Number(ticket.subtotal ?? 0));
}

function resolve_cash_in_amount(ticket: ImperiumDoc, ticket_type: string): number {
	if (ticket_type !== TICKET_ENTRADA) return 0;
	const amount = Number(ticket.cash_in_amount ?? 0);
	return Number.isFinite(amount) && amount > 0 ? round_money(amount) : 0;
}

/** Tickets que cobran: a la caja solo entra lo que no es tarjeta, transferencia o crédito. */
const PAID_TYPES = new Set([TICKET_VENTA, TICKET_ABONO, TICKET_APARTADO, TICKET_ABONO_APARTADO]);

function ticket_cash_effect(
	ticket_type: string,
	subtotal: number,
	withdrawal_amount: number,
	cash_in_amount = 0,
	non_cash = 0,
): number {
	if (ticket_type === TICKET_RETIRO) return round_money(-withdrawal_amount);
	if (ticket_type === TICKET_ENTRADA) return round_money(cash_in_amount);
	if (ticket_type === TICKET_COTIZACION) return 0;
	if (PAID_TYPES.has(ticket_type) && non_cash > 0) {
		return round_money(subtotal - non_cash);
	}
	if (ticket_type === TICKET_DEVOLUCION && non_cash > 0) return round_money(subtotal + non_cash);
	return round_money(subtotal);
}

function ticket_display_amount(
	ticket_type: string,
	subtotal: number,
	withdrawal_amount: number,
	cash_in_amount = 0,
): number {
	if (ticket_type === TICKET_RETIRO) return round_money(withdrawal_amount);
	if (ticket_type === TICKET_ENTRADA) return round_money(cash_in_amount);
	return round_money(subtotal);
}

function ticket_client_name(ticket: ImperiumDoc, ticket_type: string): string {
	if (ticket_type === TICKET_RETIRO) return 'Retiro manual de caja';
	if (ticket_type === TICKET_ENTRADA) return 'Entrada de efectivo';
	const full = `${text(ticket.client_name)} ${text(ticket.client_lastname)}`.trim();
	return full || 'Publico general';
}

function summarize_pos_ticket(ticket: ImperiumDoc): ImperiumDoc {
	const ticket_type = text(ticket.ticket_type).toUpperCase() || TICKET_VENTA;
	const subtotal = Number(ticket.subtotal ?? 0);
	const withdrawal_amount = resolve_withdrawal_amount(ticket, ticket_type);
	const cash_in_amount = resolve_cash_in_amount(ticket, ticket_type);
	const non_cash =
		PAID_TYPES.has(ticket_type) || ticket_type === TICKET_DEVOLUCION ? non_cash_amount(ticket) : 0;
	// Del apartado entra el anticipo, no el total.
	const charged = ticket_type === TICKET_APARTADO ? Number(ticket.total_paid ?? 0) : subtotal;
	return {
		_id: String(ticket._id ?? ''),
		ticket_sequence: text(ticket.ticket_sequence),
		ticket_type,
		client_name: ticket_client_name(ticket, ticket_type),
		withdrawal_amount,
		withdrawal_reason: text(ticket.withdrawal_reason),
		withdrawal_signature: normalize_signature(ticket.withdrawal_signature),
		...(ticket_type === TICKET_ENTRADA
			? { cash_in_amount, cash_in_reason: text(ticket.cash_in_reason) }
			: {}),
		...(text(ticket.payment_method)
			? { payment_method: text(ticket.payment_method), non_cash_amount: non_cash, payments: ticket.payments }
			: {}),
		...(ticket_type === TICKET_APARTADO ? { layaway_status: text(ticket.layaway_status) } : {}),
		cash_effect: ticket_cash_effect(ticket_type, charged, withdrawal_amount, cash_in_amount, non_cash),
		display_amount: ticket_display_amount(ticket_type, charged, withdrawal_amount, cash_in_amount),
		subtotal,
		total_paid: Number(ticket.total_paid ?? 0),
		createdAt: ticket_created_at(ticket).toISOString(),
	};
}

export async function ticket_summaries_for_session(
	store: ImperiumStore,
	session_id: string,
	generated_at: Date,
): Promise<ImperiumDoc[]> {
	if (!store.has('pos-tickets')) return [];
	const summaries: ImperiumDoc[] = [];
	for await (const page of store.scan('pos-tickets', {
		where: { pos_session: session_id },
		include_inactive: true,
	})) {
		for (const ticket of page) {
			if (!is_reportable_ticket(ticket, generated_at)) continue;
			summaries.push(summarize_pos_ticket(ticket));
		}
	}
	return summaries.sort(
		(a, b) => ticket_created_at(a).getTime() - ticket_created_at(b).getTime(),
	);
}

export function total_sales_of(summaries: ImperiumDoc[]): number {
	return summaries.reduce(
		(sum, ticket) =>
			text(ticket.ticket_type) === TICKET_VENTA ? sum + Number(ticket.subtotal ?? 0) : sum,
		0,
	);
}

function total_withdrawals_of(summaries: ImperiumDoc[]): number {
	return round_money(
		summaries.reduce(
			(sum, ticket) =>
				text(ticket.ticket_type) === TICKET_RETIRO
					? sum + Number(ticket.withdrawal_amount ?? 0)
					: sum,
			0,
		),
	);
}

function total_cash_in_of(summaries: ImperiumDoc[]): number {
	return round_money(
		summaries.reduce(
			(sum, ticket) =>
				text(ticket.ticket_type) === TICKET_ENTRADA ? sum + Number(ticket.cash_in_amount ?? 0) : sum,
			0,
		),
	);
}

function total_layaway_payments_of(tickets: ImperiumDoc[]): number {
	return round_money(
		tickets.reduce((sum, ticket) => {
			const type = text(ticket.ticket_type);
			if (type === TICKET_APARTADO) return sum + Number(ticket.display_amount ?? 0);
			if (type === TICKET_ABONO_APARTADO) return sum + Number(ticket.subtotal ?? 0);
			return sum;
		}, 0),
	);
}

function total_credit_payments_of(summaries: ImperiumDoc[]): number {
	return round_money(
		summaries.reduce(
			(sum, ticket) => (text(ticket.ticket_type) === TICKET_ABONO ? sum + Number(ticket.subtotal ?? 0) : sum),
			0,
		),
	);
}

function with_card_refunds(totals: Record<string, number>, returns: ImperiumDoc[]): Record<string, number> {
	const card_refunds = card_refunds_total(returns);
	return card_refunds > 0 ? { ...totals, [CARD_REFUNDS_KEY]: card_refunds } : totals;
}

export function expected_cash_of(opening_money: number, summaries: ImperiumDoc[]): number {
	const movements = summaries.reduce((sum, ticket) => sum + Number(ticket.cash_effect ?? 0), 0);
	return round_money(opening_money + movements);
}

export function session_employee_name(session: ImperiumDoc): string {
	const cashier_name = text(session.cashier_name);
	if (cashier_name) return cashier_name;
	const cashier = as_object(session.cashier);
	const from_ref = text(cashier.name ?? cashier._name);
	if (from_ref) return from_ref;
	const active = [...as_array(session.usage_history)].reverse().find((raw) => {
		const entry = as_object(raw);
		return !text(entry.ended_at);
	});
	return text(as_object(active).cashier_name) || 'Sin asignar';
}

function session_branch_name(session: ImperiumDoc): string {
	const branch = as_object(session.branch_office);
	return text(branch.name ?? branch._name) || 'Sin asignar';
}

export async function build_pos_session_report(
	store: ImperiumStore,
	session: ImperiumDoc,
	report_type: string,
	user_name: string,
	generated_at = new Date(),
): Promise<ImperiumDoc> {
	const summaries = await ticket_summaries_for_session(store, String(session._id), generated_at);
	const opening_money = round_money(Number(session.cash_register_opening_money ?? 0));
	let branch_office_name = session_branch_name(session);
	if (branch_office_name === 'Sin asignar') {
		const branch_id = ref_id(session.branch_office);
		if (branch_id) {
			const resolved = await resolve_branch_name(store, branch_id);
			if (resolved && resolved !== 'SIN-SUCURSAL') branch_office_name = resolved;
		}
	}
	let employee_name = session_employee_name(session);
	if (employee_name === 'Sin asignar') {
		const cashier_id = ref_id(session.cashier);
		const resolved = await resolve_cashier_name(store, cashier_id);
		if (resolved) employee_name = resolved;
	}
	return {
		report_type,
		generated_at: generated_at.toISOString(),
		session_id: String(session._id),
		session_name: text(session.name),
		branch_office_name,
		opening_date: session.opening_date ?? generated_at.toISOString(),
		closing_date: session.closing_date ?? session.fecha_cierre,
		user_name: user_name || 'Usuario actual',
		employee_name,
		total_tickets: summaries.length,
		total_sales: round_money(total_sales_of(summaries)),
		total_manual_withdrawals: total_withdrawals_of(summaries),
		total_cash_in: total_cash_in_of(summaries),
		total_credit_payments: total_credit_payments_of(summaries),
		total_layaway_payments: total_layaway_payments_of(summaries),
		payments_by_method: with_card_refunds(
			payments_by_method(summaries.filter((t) => text(t.ticket_type) === TICKET_VENTA)),
			summaries.filter((t) => text(t.ticket_type) === TICKET_DEVOLUCION),
		),
		expected_cash: expected_cash_of(opening_money, summaries),
		cash_register_opening_money: opening_money,
		tickets: summaries,
	};
}

export async function build_last_closure_reference(
	store: ImperiumStore,
	branch_office_id: string,
): Promise<ImperiumDoc> {
	const branch = text(branch_office_id);
	if (!branch) {
		throw new Error('Se necesita la sucursal para consultar el último cierre');
	}
	const { rows } = await store.find_many('pos-session', {
		where: { branch_office: branch, status: 'cerrada' },
		take: 1,
		sort: 'closing_date:desc',
		include_inactive: false,
		populate: false,
	});
	const last = rows[0];
	if (!last) {
		return {
			found: false,
			branch_office_id: branch,
			total_sales: 0,
			last_closure_amount: 0,
			suggested_opening_money: 0,
		};
	}
	const generated_at = last.closing_date || last.fecha_cierre
		? new Date(String(last.closing_date ?? last.fecha_cierre))
		: new Date();
	const summaries = await ticket_summaries_for_session(store, String(last._id), generated_at);
	const opening = round_money(Number(last.cash_register_opening_money ?? 0));
	return {
		found: true,
		branch_office_id: branch,
		last_session_id: last._id,
		last_session_name: last.name,
		closing_date: last.closing_date ?? last.fecha_cierre,
		total_sales: round_money(total_sales_of(summaries)),
		last_closure_amount: expected_cash_of(opening, summaries),
		suggested_opening_money: opening,
	};
}

export function conclude_pos_session_patch(session: ImperiumDoc): ImperiumDoc {
	const closed_at = new Date().toISOString();
	return {
		status: 'cerrada',
		estado: 'cerrada',
		on_use: false,
		closing_date: closed_at,
		fecha_cierre: closed_at,
		usage_history: release_usage_history(session, 'CIERRE_CAJA'),
	};
}

export function cancel_pos_session_patch(session: ImperiumDoc): ImperiumDoc {
	const closed_at = new Date().toISOString();
	return {
		status: 'cancelada',
		estado: 'cancelada',
		on_use: false,
		closing_date: closed_at,
		fecha_cancelacion: closed_at,
		usage_history: release_usage_history(session, 'SESSION_CANCELED'),
	};
}
