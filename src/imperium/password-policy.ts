export const PASSWORD_MAX_LENGTH = 1024;

export const PASSWORD_EMPTY_MESSAGE = 'La contraseña no puede estar vacía.';
export const PASSWORD_TOO_LONG_MESSAGE = `La contraseña no puede superar ${PASSWORD_MAX_LENGTH} caracteres.`;
export const PASSWORD_VARIETY_MESSAGE =
	'La contraseña debe combinar al menos 3 de estas 4: minúsculas, mayúsculas, números y símbolos.';
export const PASSWORD_TRIVIAL_MESSAGE = 'Esa contraseña es demasiado común.';
export const PASSWORD_POLICY_HINT =
	'Mezcla al menos 3 de estas 4: minúsculas, mayúsculas, números y símbolos.';

const TRIVIAL = new Set([
	'password',
	'contraseña',
	'contrasena',
	'admin',
	'administrador',
	'imperium',
	'qwerty',
	'123456',
	'12345678',
	'123456789',
	'1q2w3e4r',
	'letmein',
	'admin123',
	'password1',
	'qwerty123',
]);

const POLICY_MESSAGES = new Set([
	PASSWORD_EMPTY_MESSAGE,
	PASSWORD_TOO_LONG_MESSAGE,
	PASSWORD_VARIETY_MESSAGE,
	PASSWORD_TRIVIAL_MESSAGE,
]);

function character_classes(text: string): number {
	let count = 0;
	if (/[a-z]/.test(text)) count++;
	if (/[A-Z]/.test(text)) count++;
	if (/\d/.test(text)) count++;
	if (/[^A-Za-z0-9]/.test(text)) count++;
	return count;
}

export function assert_password_policy(value: unknown): string {
	if (typeof value !== 'string' || value.length === 0) {
		throw new Error(PASSWORD_EMPTY_MESSAGE);
	}
	if (value.length > PASSWORD_MAX_LENGTH) {
		throw new Error(PASSWORD_TOO_LONG_MESSAGE);
	}
	if (TRIVIAL.has(value.toLowerCase())) {
		throw new Error(PASSWORD_TRIVIAL_MESSAGE);
	}
	if (character_classes(value) < 3) {
		throw new Error(PASSWORD_VARIETY_MESSAGE);
	}
	return value;
}

export function password_policy_message(err: unknown): string | undefined {
	if (!(err instanceof Error)) return undefined;
	return POLICY_MESSAGES.has(err.message) ? err.message : undefined;
}
