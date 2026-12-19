/**
 * Ticket de turno a una impresora de red (TCP RAW 9100) desde el núcleo (#506).
 * El navegador/PWA no abre sockets: manda el ZPL o ESC/POS ya armado y el
 * núcleo lo escribe a la dirección configurada en Parámetros del sistema.
 * El destino sale solo de la configuración, nunca del cuerpo.
 */
import { parse_pdf_direct_target, write_raw, type PdfDirectTarget } from './pdf-direct.ts';
import type { ImperiumStore } from './store.ts';

export const TURN_PRINTER_REF = 'configuration-turnos-impresora-red';
export const TURN_DIRECT_PRINT_REF = 'configuration-turnos-impresion-directa';
export const TURN_NETWORK_ESCPOS_REF = 'configuration-turnos-impresora-red-escpos';
export const TURN_TICKET_MAX_BYTES = 256 * 1024;

function cfg_text(value: unknown) {
	return String(value ?? '').replace(/^"+|"+$/g, '').trim();
}

async function read_config_value(store: ImperiumStore, ref: string): Promise<unknown> {
	const doc = await store.find_where('configuration', { ref });
	return doc?.value ?? null;
}

/** El kiosco no tiene lectura del modelo Configuration. */
export async function read_turn_print_settings(store: ImperiumStore) {
	const [direct, network_printer, network_escpos] = await Promise.all([
		read_config_value(store, TURN_DIRECT_PRINT_REF),
		read_config_value(store, TURN_PRINTER_REF),
		read_config_value(store, TURN_NETWORK_ESCPOS_REF),
	]);
	return { direct, network_printer, network_escpos };
}

export async function get_turn_printer_target(
	store: ImperiumStore,
): Promise<PdfDirectTarget | null> {
	const raw = cfg_text(await read_config_value(store, TURN_PRINTER_REF));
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
