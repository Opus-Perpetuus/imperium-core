/**
 * Cifrado de secretos de Parámetros (AES-256-GCM). El token `enc:v1:` no es la
 * llave: sin el secreto del núcleo no se abre, y las respuestas lo enmascaran.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { master_secret } from './subject-secret.ts';

export const SECRET_PREFIX = 'enc:v1:';

export function secret_material(): string {
	return String(process.env.SEARCH_ENGINE_SECRET ?? '').trim() || master_secret();
}

export function encrypt_secret(plain: string, label: string): string {
	const material = secret_material();
	if (!material) {
		throw new Error(
			'Falta CORE_SUBJECT_GATEWAY_SECRET (o SEARCH_ENGINE_SECRET) en el núcleo para guardar la llave cifrada.',
		);
	}
	const iv = randomBytes(12);
	const key = createHmac('sha256', material).update(label).digest();
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
	return SECRET_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

/** Vacío si el token no corresponde a esta etiqueta o el secreto cambió. Nunca lanza. */
export function decrypt_secret(token: unknown, label: string): string {
	const text = String(token ?? '');
	const material = secret_material();
	if (!text.startsWith(SECRET_PREFIX) || !material) return '';
	try {
		const raw = Buffer.from(text.slice(SECRET_PREFIX.length), 'base64');
		const key = createHmac('sha256', material).update(label).digest();
		const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
		decipher.setAuthTag(raw.subarray(12, 28));
		return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
	} catch {
		return '';
	}
}

export function generate_engine_secret(): string {
	return randomBytes(32).toString('base64url');
}

/** URL que se puede mostrar o escribir en un log: sin usuario ni contraseña. */
export function public_endpoint(value: string): string {
	const text = String(value ?? '').trim();
	if (!text) return '';
	try {
		const parsed = new URL(text);
		parsed.username = '';
		parsed.password = '';
		return parsed.toString().replace(/\/+$/, '');
	} catch {
		return text.replace(/\/\/([^/@\s]+)@/g, '//');
	}
}

/** Quita llaves, contraseñas y cabeceras Bearer de un texto que se va a loguear. */
export function redact_secrets(text: string, secrets: readonly string[] = []): string {
	let out = String(text ?? '');
	for (const secret of secrets) {
		if (secret && secret.length >= 4) out = out.split(secret).join('***');
	}
	return out
		.replace(/Bearer\s+\S+/gi, 'Bearer ***')
		.replace(/MEILI_MASTER_KEY=\S+/g, 'MEILI_MASTER_KEY=***')
		.replace(/REDIS_PASSWORD=\S+/g, 'REDIS_PASSWORD=***')
		.replace(/requirepass\s+\S+/gi, 'requirepass ***')
		.replace(/:[^:@/\s]+@/g, ':***@');
}
