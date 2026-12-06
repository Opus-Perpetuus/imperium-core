import { describe, expect, test } from 'bun:test';
import {
	PASSWORD_EMPTY_MESSAGE,
	PASSWORD_TOO_LONG_MESSAGE,
	PASSWORD_TRIVIAL_MESSAGE,
	PASSWORD_VARIETY_MESSAGE,
	assert_password_policy,
} from './password-policy.ts';

const LARGA = 'Aa1' + 'b'.repeat(1021);
const MAS_LARGA = ` ${LARGA}`;

describe('assert_password_policy', () => {
	test('tabla de casos', () => {
		expect(LARGA.length).toBe(1024);
		expect(MAS_LARGA.length).toBe(1025);
		expect(MAS_LARGA.trim().length).toBe(1024);

		const aceptadas = ['aB3$', 'Aa1', 'a1!', LARGA, ' Ab1', 'Zz9!'];
		for (const clave of aceptadas) {
			expect(assert_password_policy(clave)).toBe(clave);
		}
		expect(' Ab1'.trim()).not.toBe(' Ab1');

		const rechazadas: Array<[unknown, string]> = [
			['abcdefgh', PASSWORD_VARIETY_MESSAGE],
			['Ab', PASSWORD_VARIETY_MESSAGE],
			[' password', PASSWORD_VARIETY_MESSAGE],
			['password', PASSWORD_TRIVIAL_MESSAGE],
			['PASSWORD', PASSWORD_TRIVIAL_MESSAGE],
			['Contraseña', PASSWORD_TRIVIAL_MESSAGE],
			['123456', PASSWORD_TRIVIAL_MESSAGE],
			['', PASSWORD_EMPTY_MESSAGE],
			[undefined, PASSWORD_EMPTY_MESSAGE],
			[null, PASSWORD_EMPTY_MESSAGE],
			[12, PASSWORD_EMPTY_MESSAGE],
			[true, PASSWORD_EMPTY_MESSAGE],
			[{ length: 20 }, PASSWORD_EMPTY_MESSAGE],
			[MAS_LARGA, PASSWORD_TOO_LONG_MESSAGE],
			['b'.repeat(1025), PASSWORD_TOO_LONG_MESSAGE],
		];
		for (const [clave, mensaje] of rechazadas) {
			expect(() => assert_password_policy(clave)).toThrow(mensaje);
		}
	});
});
