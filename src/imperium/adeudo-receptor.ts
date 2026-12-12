/**
 * Receptor del POS. No conoce servicios: escribe un ticket con los datos
 * que el módulo ya devolvió y, si el ticket no se guarda, pide revertir.
 */
import { is_pos_session_open } from './pos-session-flow.ts';
import {
	liquidar_en_modulo,
	revertir_en_modulo,
	type AdeudoListo,
	type OrdenCobro,
} from './adeudo-port.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export async function cobrar_desde_pos(
	store: ImperiumStore,
	actor: ImperiumDoc | null,
	orden: OrdenCobro,
): Promise<{ adeudo: AdeudoListo; ticket: ImperiumDoc | null }> {
	if (!orden.sesion_id) throw new Error('Se requiere una sesión de caja abierta.');
	if (!store.has('pos-session')) throw new Error('Se requiere una sesión de caja abierta.');
	const session = await store.find_id('pos-session', orden.sesion_id);
	if (!session || !is_pos_session_open(session)) {
		throw new Error('La sesión de caja no está abierta.');
	}
	const adeudo = await liquidar_en_modulo(store, actor, orden);
	try {
		const ticket = await escribir_ticket(store, orden, adeudo);
		return { adeudo, ticket };
	} catch (error) {
		await revertir_en_modulo(store, orden.proveedor, orden.origen_id, orden.monto);
		throw error;
	}
}

async function escribir_ticket(
	store: ImperiumStore,
	orden: OrdenCobro,
	adeudo: AdeudoListo,
): Promise<ImperiumDoc | null> {
	if (!store.has('pos-tickets')) return null;
	return store.insert('pos-tickets', {
		name: adeudo.folio || adeudo.concepto,
		ticket_type: 'VENTA',
		ticket_sequence: `ADE-${Date.now()}`,
		pos_session: orden.sesion_id,
		payment_method: orden.forma_pago,
		subtotal: orden.monto,
		total: orden.monto,
		total_paid: orden.monto,
		change: 0,
		client_id: adeudo.persona_id ?? '',
		client_name: adeudo.ciudadano,
		items: adeudo.lineas.map((line) => ({
			name: line.concepto,
			quantity: line.cantidad,
			unit_price: line.monto,
		})),
		adeudo_proveedor: adeudo.proveedor,
		adeudo_origen: adeudo.origen_id,
		adeudo_folio: adeudo.folio,
		etiqueta: adeudo.etiqueta ?? '',
		is_active: true,
	});
}
