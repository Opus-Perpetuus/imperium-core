import { describe, expect, test } from 'bun:test';
import { createServer, type AddressInfo } from 'node:net';
import { assert_http_access, HttpAccessDeniedError, is_public_extra_action } from './auth.ts';
import extra_routes from './extra-routes.json';
import {
	read_turn_print_settings,
	send_turn_ticket_raw,
	TURN_DIRECT_PRINT_REF,
	TURN_NETWORK_ESCPOS_REF,
	TURN_PRINTER_REF,
	TURN_TICKET_MAX_BYTES,
} from './turn-print.ts';
import type { ImperiumStore } from './store.ts';

function store_with(value: unknown): ImperiumStore {
	return {
		find_where: async (_resource: string, where: { ref?: string }) =>
			where.ref === TURN_PRINTER_REF ? { value } : null,
	} as unknown as ImperiumStore;
}

/** Impresora virtual RAW 9100: guarda lo que llega por TCP. */
async function virtual_raw_printer() {
	const received: Buffer[] = [];
	const server = createServer((socket) => socket.on('data', (chunk) => received.push(chunk)));
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;
	return { port, received, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe('ticket de turno a impresora de red (#506)', () => {
	test('escribe el ZPL tal cual en la impresora RAW configurada', async () => {
		const printer = await virtual_raw_printer();
		try {
			const result = await send_turn_ticket_raw(store_with(`127.0.0.1:${printer.port}`), {
				data: '^XA^FDA014^FS^XZ',
			});
			await Bun.sleep(20);
			expect(Buffer.concat(printer.received).toString()).toBe('^XA^FDA014^FS^XZ');
			expect(result).toEqual({ ok: true, bytes: 16, printer: `127.0.0.1:${printer.port}` });
		} finally {
			await printer.close();
		}
	});

	test('ESC/POS en base64 conserva los bytes > 0x7f', async () => {
		const bytes = [0x1b, 0x40, 0xa4, 0x1d, 0x56, 0x42, 0x00];
		const sent: Uint8Array[] = [];
		await send_turn_ticket_raw(
			store_with('"10.0.0.9"'),
			{ dataBase64: Buffer.from(bytes).toString('base64') },
			async (target, data) => {
				expect(target).toEqual({ host: '10.0.0.9', port: 9100 });
				sent.push(data);
			},
		);
		expect([...sent[0]]).toEqual(bytes);
	});

	test('sin dirección configurada no escribe y lo dice', async () => {
		let wrote = false;
		await expect(
			send_turn_ticket_raw(store_with(''), { data: '^XA^XZ' }, async () => {
				wrote = true;
			}),
		).rejects.toThrow('No hay impresora de red para turnos');
		expect(wrote).toBe(false);
	});

	test('impresora apagada: el error sube; la acción responde 424 y el front cae a Browser Print', async () => {
		const printer = await virtual_raw_printer();
		const port = printer.port;
		await printer.close();
		await expect(
			send_turn_ticket_raw(store_with(`127.0.0.1:${port}`), { data: '^XA^XZ' }),
		).rejects.toThrow(`La impresora de red de turnos (127.0.0.1:${port}) no respondió`);
	});

	test('vacío o demasiado grande no se manda', async () => {
		const noop = async () => undefined;
		await expect(send_turn_ticket_raw(store_with('10.0.0.9'), {}, noop)).rejects.toThrow('vacío');
		await expect(
			send_turn_ticket_raw(store_with('10.0.0.9'), { data: 'x'.repeat(TURN_TICKET_MAX_BYTES + 1) }, noop),
		).rejects.toThrow('demasiado grande');
	});

	test('la ruta existe, exige sesión y solo pide lectura', () => {
		const route = (extra_routes as Array<Record<string, string>>).find(
			(r) => r.resource === 'ticketing-system-turn' && r.action === 'print_turn_ticket',
		);
		expect(route).toEqual({
			resource: 'ticketing-system-turn',
			method: 'post',
			path: '/print-ticket',
			action: 'print_turn_ticket',
		});
		expect(is_public_extra_action('ticketing-system-turn', 'print_turn_ticket')).toBe(false);
	});
});

describe('ajustes de impresión del turno sin CRUD de Configuration', () => {
	function store_with(values: Record<string, unknown>): ImperiumStore {
		return {
			find_where: async (_resource: string, where: { ref?: string }) => {
				const ref = where.ref ?? '';
				return ref in values ? { value: values[ref] } : null;
			},
		} as unknown as ImperiumStore;
	}

	test('devuelve los tres parámetros y null si faltan', async () => {
		await expect(
			read_turn_print_settings(
				store_with({
					[TURN_DIRECT_PRINT_REF]: true,
					[TURN_PRINTER_REF]: '10.0.0.9:9100',
					[TURN_NETWORK_ESCPOS_REF]: 'true',
				}),
			),
		).resolves.toEqual({
			direct: true,
			network_printer: '10.0.0.9:9100',
			network_escpos: 'true',
		});
		await expect(read_turn_print_settings(store_with({}))).resolves.toEqual({
			direct: null,
			network_printer: null,
			network_escpos: null,
		});
	});

	test('la ruta es de sesión y no es el CRUD de Configuration', async () => {
		const route = (extra_routes as Array<Record<string, string>>).find(
			(r) => r.resource === 'ticketing-system-turn' && r.action === 'read_print_settings',
		);
		expect(route).toEqual({
			resource: 'ticketing-system-turn',
			method: 'get',
			path: '/print-settings',
			action: 'read_print_settings',
		});
		expect(is_public_extra_action('ticketing-system-turn', 'read_print_settings')).toBe(false);
		const cajero = { _id: 'u-caja', email: 'caja@empresa.com' };
		const store = {
			has: (resource: string) => resource === 'user-group' || resource === 'access-rights',
			loc: (resource: string) => ({ resource }),
			is_model_installed: () => true,
			available_mongoose_models: () => [],
			resource_for_model: () => null,
			async *scan() {
				yield [];
			},
		} as unknown as ImperiumStore;
		await assert_http_access(store, cajero, 'ticketing-system-turn', 'GET', {
			extra: true,
			action: 'read_print_settings',
		});
		await expect(
			assert_http_access(store, cajero, 'configuration', 'GET', {
				rest: `/ref----${TURN_DIRECT_PRINT_REF}`,
			}),
		).rejects.toBeInstanceOf(HttpAccessDeniedError);
	});
});
