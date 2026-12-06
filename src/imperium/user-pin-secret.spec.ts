import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { issue_unlock_token, pin_secret, verify_unlock_token } from './user-pin.ts';

const PIN = { _id: 'pin-1', document_id: 'pos-1', document_model: 'PosSession', pin_version: 1 };
const saved = {
	pin: process.env.USER_PIN_TOKEN_SECRET,
	session: process.env.SESSION_SECRET,
	origin: process.env.ORIGIN,
};

afterEach(() => {
	for (const [key, value] of [
		['USER_PIN_TOKEN_SECRET', saved.pin],
		['SESSION_SECRET', saved.session],
		['ORIGIN', saved.origin],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function b64url(value: Buffer) {
	return value.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** Token de 12 h firmado a mano con una llave que un atacante conoce. */
function forged_with(key: string) {
	const payload = {
		pin_id: 'pin-1',
		document_id: 'pos-1',
		document_model: 'PosSession',
		pin_version: 1,
		expires_at: Date.now() + 60_000,
	};
	const encoded = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
	return `${encoded}.${b64url(createHmac('sha256', key).update(encoded).digest())}`;
}

describe('token del PIN del POS (#382)', () => {
	test('sin USER_PIN_TOKEN_SECRET no acepta tokens firmados con SESSION_SECRET, ORIGIN ni la cadena fija', () => {
		delete process.env.USER_PIN_TOKEN_SECRET;
		process.env.SESSION_SECRET = 'valor-del-instalador';
		process.env.ORIGIN = 'https://tienda.example.com';
		for (const known of ['valor-del-instalador', 'https://tienda.example.com', 'imperium-user-pin-secret']) {
			expect(verify_unlock_token(forged_with(known), PIN)).toBe(false);
		}
		const own = issue_unlock_token(PIN);
		expect(verify_unlock_token(own.token, PIN)).toBe(true);
		for (const known of ['valor-del-instalador', 'https://tienda.example.com', 'imperium-user-pin-secret']) {
			expect(own.token).not.toBe(forged_with(known));
		}
	});

	test('sin la variable la llave es aleatoria del proceso, no un texto', () => {
		delete process.env.USER_PIN_TOKEN_SECRET;
		const key = pin_secret();
		expect(Buffer.isBuffer(key)).toBe(true);
		expect((key as Buffer).length).toBe(32);
	});

	test('con USER_PIN_TOKEN_SECRET firma con ella y un token de otra llave no pasa', () => {
		process.env.USER_PIN_TOKEN_SECRET = 'llave-de-prueba-del-pin';
		expect(verify_unlock_token(forged_with('llave-de-prueba-del-pin'), PIN)).toBe(true);
		expect(verify_unlock_token(forged_with('otra-llave'), PIN)).toBe(false);
	});
});
