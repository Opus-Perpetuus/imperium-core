/**
 * Puerto de adeudos. El POS no calcula: pide la lista, muestra lo que el
 * módulo ya armó y le devuelve la captura para que el módulo cobre.
 * Cada proveedor se registra aquí. Tope de búsqueda: 20 filas por proveedor.
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export const ADEUDO_TOPE = 20;

export interface CapturaCampo {
	campo: 'numero' | 'ciudadano';
	etiqueta: string;
}

export interface PagoPublico {
	slug: string;
	title: string;
	description: string;
	kind: 'one_time';
	required_model_id: string | null;
	lookup_label: string | null;
	billable: boolean;
}

export interface ServicioRegistrado {
	id: string;
	titulo: string;
	descripcion: string;
	captura: CapturaCampo[];
	mostrador?: boolean;
	reclama_referencia?: (texto: string) => boolean;
	pago_publico?: PagoPublico;
}

export interface CapturaAdeudo {
	texto?: string;
	numero?: string;
	ciudadano?: string;
	tope?: number;
}

export interface LineaLista {
	concepto: string;
	cantidad: number;
	monto: number;
}

/** Datos listos. El POS los muestra y no los interpreta. */
export interface AdeudoListo {
	proveedor: string;
	origen_id: string;
	folio: string;
	concepto: string;
	monto: number;
	saldo: number;
	pagado: number;
	ciudadano: string;
	etiqueta?: string;
	persona_id?: string;
	estado: string;
	lineas: LineaLista[];
	aviso?: string | null;
	aviso_monto?: number | null;
	legado?: ImperiumDoc;
	mensaje?: string;
}

export interface OrdenCobro {
	proveedor: string;
	origen_id: string;
	monto: number;
	forma_pago: string;
	sesion_id: string;
	numero?: string;
	ciudadano?: string;
	efectivo?: number;
	otro?: number;
}

export interface ProveedorAdeudo {
	servicio: ServicioRegistrado;
	disponible(store: ImperiumStore, actor: ImperiumDoc | null): Promise<boolean>;
	buscar(
		store: ImperiumStore,
		actor: ImperiumDoc | null,
		captura: CapturaAdeudo,
	): Promise<AdeudoListo[]>;
	liquidar(
		store: ImperiumStore,
		actor: ImperiumDoc | null,
		orden: OrdenCobro,
	): Promise<AdeudoListo>;
	revertir(
		store: ImperiumStore,
		origen_id: string,
		monto: number,
	): Promise<void>;
	sincronizar?(store: ImperiumStore, charge: ImperiumDoc): Promise<void>;
}

const registro: ProveedorAdeudo[] = [];

export function register_proveedor_adeudo(provider: ProveedorAdeudo): void {
	const index = registro.findIndex((row) => row.servicio.id === provider.servicio.id);
	if (index >= 0) registro[index] = provider;
	else registro.push(provider);
}

export function proveedores_adeudo(): readonly ProveedorAdeudo[] {
	return registro;
}

export function tope_de(captura: CapturaAdeudo | undefined): number {
	const raw = Number(captura?.tope ?? ADEUDO_TOPE);
	if (!Number.isFinite(raw) || raw < 1) return 1;
	return Math.min(Math.floor(raw), ADEUDO_TOPE);
}

/** Lista vacía en la estación = todos. El cajero sin lista hereda la estación. */
export function proveedores_para_caja(
	todos: readonly string[],
	estacion: readonly string[] | null | undefined,
	cajero: readonly string[] | null | undefined,
): string[] {
	const de_estacion =
		!estacion || estacion.length === 0
			? [...todos]
			: todos.filter((id) => estacion.includes(id));
	if (!cajero || cajero.length === 0) return de_estacion;
	return de_estacion.filter((id) => cajero.includes(id));
}

export function catalogo_pagos_publicos(): PagoPublico[] {
	return registro.flatMap((row) => (row.servicio.pago_publico ? [row.servicio.pago_publico] : []));
}

function ids_de(list: unknown): string[] {
	if (!Array.isArray(list)) return [];
	return list.map((item) => String(item ?? '').trim()).filter(Boolean);
}

export async function filtro_de_sesion(
	store: ImperiumStore,
	sesion_id: string,
): Promise<{ estacion: string[]; cajero: string[] }> {
	if (!sesion_id || !store.has('pos-session')) return { estacion: [], cajero: [] };
	const session = await store.find_id('pos-session', sesion_id);
	if (!session) return { estacion: [], cajero: [] };
	const estacion = ids_de(session.servicios_permitidos);
	const cashier_id = String(session.cashier ?? '').trim();
	if (!cashier_id || !store.has('employee')) return { estacion, cajero: [] };
	const employee = await store.find_id('employee', cashier_id);
	return { estacion, cajero: ids_de(employee?.servicios_permitidos) };
}

export async function servicios_visibles(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	sesion_id = '',
): Promise<ServicioRegistrado[]> {
	const { estacion, cajero } = await filtro_de_sesion(store, sesion_id);
	const permitidos = new Set(
		proveedores_para_caja(
			registro.map((row) => row.servicio.id),
			estacion,
			cajero,
		),
	);
	const out: ServicioRegistrado[] = [];
	for (const row of registro) {
		if (!permitidos.has(row.servicio.id)) continue;
		if (!(await row.disponible(store, actor))) continue;
		out.push(row.servicio);
	}
	return out;
}

export async function buscar_adeudos(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	captura: CapturaAdeudo,
	opts: { sesion_id?: string; proveedor?: string } = {},
): Promise<AdeudoListo[]> {
	const visibles = await servicios_visibles(store, actor, opts.sesion_id ?? '');
	const tope = tope_de(captura);
	const hits: AdeudoListo[] = [];
	for (const servicio of visibles) {
		if (opts.proveedor && servicio.id !== opts.proveedor) continue;
		const provider = registro.find((row) => row.servicio.id === servicio.id);
		if (!provider) continue;
		const rows = await provider.buscar(store, actor, { ...captura, tope });
		for (const row of rows.slice(0, tope)) {
			const { legado: _legado, ...publico } = row;
			hits.push(publico);
		}
	}
	return hits;
}

export async function buscar_mostrador(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	texto: string,
): Promise<AdeudoListo | null> {
	const mostrador = registro.filter((row) => row.servicio.mostrador !== false);
	const claimed = mostrador.filter((row) => row.servicio.reclama_referencia?.(texto));
	const rest = mostrador.filter((row) => !claimed.includes(row));
	for (const provider of [...claimed, ...rest]) {
		if (!(await provider.disponible(store, actor))) continue;
		const hits = await provider.buscar(store, actor, { texto, tope: 1 });
		if (hits[0]?.legado) return hits[0];
	}
	return null;
}

export async function hay_mostrador(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
): Promise<boolean> {
	for (const provider of registro) {
		if (provider.servicio.mostrador === false) continue;
		if (await provider.disponible(store, actor)) return true;
	}
	return false;
}

export async function sincronizar_cargo(
	store: ImperiumStore,
	charge: ImperiumDoc | null,
): Promise<void> {
	if (!charge) return;
	const source = String(charge.source_module ?? '').trim();
	const provider = registro.find((row) => row.servicio.id === source);
	if (provider?.sincronizar) await provider.sincronizar(store, charge);
}

export function estado_de_saldo(total: number, paid: number): {
	paid_amount: number;
	balance: number;
	status: string;
} {
	const paid_amount = round_money(paid);
	const balance = Math.max(round_money(total - paid_amount), 0);
	const status = balance <= 0 ? 'PAGADO' : paid_amount > 0 ? 'PARCIAL' : 'PENDIENTE';
	return { paid_amount, balance, status };
}

export async function abonos_del_cargo(store: ImperiumStore, charge_id: string): Promise<ImperiumDoc[]> {
	if (!store.has('cobranza-payment')) return [];
	const ids: string[] = [];
	for await (const page of store.scan('cobranza-payment', {
		where: { charge_id },
		include_inactive: true,
	})) {
		for (const row of page) {
			const id = String(row._id ?? '');
			if (id) ids.push(id);
		}
	}
	const rows: ImperiumDoc[] = [];
	for (let i = 0; i < ids.length; i += 500) {
		const chunk = ids.slice(i, i + 500);
		const page = await store.find_many('cobranza-payment', {
			ids: chunk,
			take: chunk.length,
			include_inactive: true,
			populate: true,
			skip_total: true,
		});
		rows.push(...page.rows);
	}
	return rows.sort((a, b) =>
		String(b.createdAt ?? b.created_at ?? '').localeCompare(String(a.createdAt ?? a.created_at ?? '')),
	);
}

export async function suma_abonos(store: ImperiumStore, charge_id: string): Promise<number> {
	const rows = await abonos_del_cargo(store, charge_id);
	return rows.reduce((sum, row) => {
		const status = String(row.status ?? row.estado ?? '').trim().toUpperCase();
		if (status === 'CANCELADO' || status === 'CANCELED') return sum;
		return sum + Number(row.amount ?? 0);
	}, 0);
}

export function round_money(value: number): number {
	return Math.round(value * 100) / 100;
}

export async function aplicar_monto_en_caja(
	store: ImperiumStore,
	charge: ImperiumDoc,
	monto: number,
): Promise<ImperiumDoc> {
	const balance = Number(charge.balance ?? 0);
	if (!Number.isFinite(monto) || monto <= 0) {
		throw new Error('El monto del pago debe ser mayor a cero.');
	}
	if (balance <= 0) throw new Error('Este folio ya está cobrado.');
	if (monto > balance + 0.009) {
		throw new Error(`El monto excede el saldo pendiente (${balance.toFixed(2)}).`);
	}
	const en_caja = round_money(Number(charge.liquidado_en_caja ?? 0) + monto);
	const abonos = await suma_abonos(store, String(charge._id));
	const next = estado_de_saldo(Number(charge.total_amount ?? 0), abonos + en_caja);
	const updated = await store.update('cobranza', String(charge._id), {
		liquidado_en_caja: en_caja,
		paid_amount: next.paid_amount,
		balance: next.balance,
		status: next.status,
		estado: next.status.toLowerCase(),
	});
	return updated ?? { ...charge, liquidado_en_caja: en_caja, ...next, estado: next.status.toLowerCase() };
}

export async function revertir_monto_en_caja(
	store: ImperiumStore,
	charge_id: string,
	monto: number,
): Promise<void> {
	const charge = await store.find_id('cobranza', charge_id);
	if (!charge) return;
	const en_caja = Math.max(0, round_money(Number(charge.liquidado_en_caja ?? 0) - monto));
	const abonos = await suma_abonos(store, charge_id);
	const next = estado_de_saldo(Number(charge.total_amount ?? 0), abonos + en_caja);
	const updated = await store.update('cobranza', charge_id, {
		liquidado_en_caja: en_caja,
		paid_amount: next.paid_amount,
		balance: next.balance,
		status: next.status,
		estado: next.status.toLowerCase(),
	});
	await sincronizar_cargo(store, updated);
}

export async function liquidar_en_modulo(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	orden: OrdenCobro,
): Promise<AdeudoListo> {
	const provider = registro.find((row) => row.servicio.id === orden.proveedor);
	if (!provider) throw new Error('Ese servicio no está disponible.');
	const visibles = await servicios_visibles(store, actor, orden.sesion_id);
	if (!visibles.some((row) => row.id === provider.servicio.id)) {
		throw new Error('Ese servicio no está habilitado en esta caja.');
	}
	return provider.liquidar(store, actor, orden);
}

export async function revertir_en_modulo(
	store: ImperiumStore,
	proveedor: string,
	origen_id: string,
	monto: number,
): Promise<void> {
	const provider = registro.find((row) => row.servicio.id === proveedor);
	if (!provider) return;
	await provider.revertir(store, origen_id, monto);
}
