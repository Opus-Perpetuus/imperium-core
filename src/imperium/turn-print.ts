/**
 * Ticket de turno a una impresora de red (TCP RAW 9100) desde el núcleo (#506).
 * El navegador/PWA no abre sockets: manda el ZPL o ESC/POS ya armado y el
 * núcleo lo escribe a la dirección configurada en Parámetros del sistema.
 * El destino sale solo de la configuración, nunca del cuerpo.
 */
import { parse_pdf_direct_target, write_raw, type PdfDirectTarget } from './pdf-direct.ts';
import type { ImperiumStore } from './store.ts';

export const TURN_PRINTER_REF = 'configuration-turnos-impresora-red';
export const TURN_TICKET_MAX_BYTES = 256 * 1024;

function cfg_text(value: unknown) {
	return String(value ?? '').replace(/^"+|"+$/g, '').trim();
}

export async function get_turn_printer_target(
	store: ImperiumStore,
): Promise<PdfDirectTarget | null> {
	const doc = await store.find_where('configuration', { ref: TURN_PRINTER_REF });
	const raw = cfg_text(doc?.value);
	return raw ? parse_pdf_direct_target(raw, 9100) : null;
}

export function turn_ticket_bytes(body: Record<string, unknown>): Uint8Array {
	const b64 = String(body.dataBase64 ?? '').trim();
	const bytes = b64
		? new Uint8Array(Buffer.from(b64, 'base64'))
		: new TextEncoder().encode(String(body.data ?? ''));
	if (!bytes.length) throw new Error('El ticket a imprimir está vacío.');
	if (bytes.length > TURN_TICKET_MAX_BYTES) {
		throw new Error('El ticket de turno es demasiado grande para imprimir.');
	}
	return bytes;
}

export async function send_turn_ticket_raw(
	store: ImperiumStore,
	body: Record<string, unknown>,
	write = write_raw,
) {
	const target = await get_turn_printer_target(store);
	if (!target) {
		throw new Error(
			'No hay impresora de red para turnos (Parámetros del sistema → Turnos · Impresora de red).',
		);
	}
	const bytes = turn_ticket_bytes(body);
	try {
		await write(target, bytes);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(
			`La impresora de red de turnos (${target.host}:${target.port}) no respondió: ${detail}.`,
		);
	}
	return { ok: true, bytes: bytes.length, printer: `${target.host}:${target.port}` };
}
