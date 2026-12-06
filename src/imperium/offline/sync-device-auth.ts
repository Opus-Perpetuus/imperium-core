/**
 * Aparatos de la cola offline (#382). Un lote de `POST /sync/v1/mutaciones`
 * solo entra si viene de un aparato registrado y trae la firma HMAC de su
 * cuerpo. El aparato se registra con sesión (`POST /sync/v1/aparato`) y guarda
 * su secreto; la firma es determinista, así que reintentar el mismo lote sigue
 * funcionando (la reejecución ya es idempotente por `server_id`/`seq`).
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { FEATURE_MAP_TEST_COLUMN_DDL } from '../feature-map-test.ts';

export const SYNC_DEVICE_HEADER = 'x-imperium-sync-device';
export const SYNC_SIGNATURE_HEADER = 'x-imperium-sync-signature';

export type SyncDeviceRegistry = {
	register(input: { user_id: string; label: string }): Promise<{
		device_id: string;
		device_secret: string;
	}>;
	secret_of(device_id: string): Promise<string | null>;
};

/** Hex de HMAC-SHA256(secreto, cuerpo crudo). Igual en Electron y Android. */
export function sign_sync_batch(secret: string, body: string): string {
	return createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

export async function verify_sync_batch(
	registry: SyncDeviceRegistry,
	headers: Headers,
	body: string,
): Promise<boolean> {
	const device_id = String(headers.get(SYNC_DEVICE_HEADER) ?? '').trim();
	const signature = String(headers.get(SYNC_SIGNATURE_HEADER) ?? '').trim().toLowerCase();
	if (!device_id || !/^[0-9a-f]{64}$/.test(signature)) return false;
	const secret = await registry.secret_of(device_id).catch(() => null);
	if (!secret) return false;
	const expected = Buffer.from(sign_sync_batch(secret, body), 'hex');
	const given = Buffer.from(signature, 'hex');
	return expected.length === given.length && timingSafeEqual(expected, given);
}

function new_device() {
	return { device_id: randomUUID(), device_secret: randomBytes(32).toString('hex') };
}

/** Para specs: aparatos en memoria. */
export function memory_sync_devices(): SyncDeviceRegistry & { size(): number } {
	const rows = new Map<string, string>();
	return {
		async register() {
			const device = new_device();
			rows.set(device.device_id, device.device_secret);
			return device;
		},
		async secret_of(device_id) {
			return rows.get(device_id) ?? null;
		},
		size: () => rows.size,
	};
}

let table_ready: Promise<void> | null = null;

export function ensure_sync_device_table(sql: Bun.SQL): Promise<void> {
	table_ready ??= (async () => {
		await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS public.imperium_sync_devices (
      id TEXT PRIMARY KEY,
      secret TEXT NOT NULL,
      user_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      revoked_at TIMESTAMPTZ,
      ${FEATURE_MAP_TEST_COLUMN_DDL}
    )
  `);
	})().catch((err) => {
		table_ready = null;
		throw err;
	});
	return table_ready;
}

export function postgres_sync_devices(sql: Bun.SQL): SyncDeviceRegistry {
	return {
		async register({ user_id, label }) {
			await ensure_sync_device_table(sql);
			const device = new_device();
			await sql.unsafe(
				`INSERT INTO public.imperium_sync_devices (id, secret, user_id, label) VALUES ($1, $2, $3, $4)`,
				[device.device_id, device.device_secret, user_id, label.slice(0, 120)],
			);
			return device;
		},
		async secret_of(device_id) {
			await ensure_sync_device_table(sql);
			const rows = (await sql.unsafe(
				`SELECT secret FROM public.imperium_sync_devices WHERE id = $1 AND revoked_at IS NULL LIMIT 1`,
				[device_id],
			)) as Array<{ secret?: string }>;
			return rows[0]?.secret ? String(rows[0].secret) : null;
		},
	};
}
