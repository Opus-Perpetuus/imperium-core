import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { handle_auth } from './auth.ts';
import { DEVICE_CODE_TTL_S } from './cli-device-code.ts';
import type { ImperiumDoc } from './envelope.ts';
import { PUSH_ENROLL_TTL_S } from './push-login-enroll.ts';
import type { ImperiumStore } from './store.ts';

afterEach(() => setSystemTime());

type Row = ImperiumDoc & { _id: string };

type DeviceRow = {
	id: string;
	user_id: string;
	name: string;
	model: string | null;
	public_key: string;
	fcm_token: string | null;
	status: string;
	attestation: string | null;
};

type CodeRow = {
	id: string;
	user_id: string;
	code_hash: string;
	expires_at: number;
	used_at: number | null;
};

function spki(kind: 'p256' | 'p384' | 'rsa'): string {
	if (kind === 'rsa') {
		const { publicKey } = generateKeyPairSync('rsa', {
			modulusLength: 2048,
			publicKeyEncoding: { type: 'spki', format: 'der' },
			privateKeyEncoding: { type: 'pkcs8', format: 'der' },
		});
		return Buffer.from(publicKey).toString('base64url');
	}
	const { publicKey } = generateKeyPairSync('ec', {
		namedCurve: kind === 'p256' ? 'prime256v1' : 'secp384r1',
		publicKeyEncoding: { type: 'spki', format: 'der' },
		privateKeyEncoding: { type: 'pkcs8', format: 'der' },
	});
	return Buffer.from(publicKey).toString('base64url');
}

function par_p256(): { publica: string; privada: string } {
	const { publicKey, privateKey } = generateKeyPairSync('ec', {
		namedCurve: 'prime256v1',
		publicKeyEncoding: { type: 'spki', format: 'der' },
		privateKeyEncoding: { type: 'pkcs8', format: 'der' },
	});
	return {
		publica: Buffer.from(publicKey).toString('base64url'),
		privada: Buffer.from(privateKey).toString('base64url'),
	};
}

function fixture() {
	const data: Record<string, Row[]> = {
		user: [
			{
				_id: 'u-1',
				email: 'ana@local',
				type: 'internal',
				is_active: true,
			},
		],
	};
	const devices: DeviceRow[] = [];
	const codes: CodeRow[] = [];
	const sessions = new Map<string, { payload: ImperiumDoc; exp: number }>();
	const log: Array<{ query: string; params: unknown[] }> = [];
	const store = {
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => row._id === id) ?? null;
		},
	};
	const sql = {
		async unsafe(query: string, params: unknown[] = []) {
			return run(query, params, true);
		},
		async begin<T>(fn: (tx: { unsafe: (query: string, params?: unknown[]) => Promise<unknown> }) => Promise<T>) {
			let release: (() => void) | null = null;
			const tx = {
				async unsafe(query: string, params: unknown[] = []) {
					if (query.includes('pg_advisory_xact_lock')) {
						release = await acquire(String(params[0]));
						log.push({ query, params });
						return [];
					}
					return run(query, params, true);
				},
			};
			try {
				return await fn(tx);
			} finally {
				release?.();
			}
		},
	};
	const gates = new Map<string, Promise<void>>();
	function acquire(user_id: string): Promise<() => void> {
		const prev = gates.get(user_id) ?? Promise.resolve();
		let release!: () => void;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		gates.set(
			user_id,
			prev.then(() => mine),
		);
		return prev.then(() => release);
	}
	async function run(query: string, params: unknown[], yield_turn: boolean) {
		log.push({ query, params });
		if (yield_turn) await Promise.resolve();
		if (query.includes('imperium_sessions')) {
			const session = sessions.get(String(params[0]));
			return session ? [{ payload: session.payload, exp: session.exp }] : [];
		}
		if (query.includes('user_device_enroll_code')) {
			if (query.includes('count(*)')) {
				const user_id = String(params[0]);
				const n = codes.filter(
					(row) => row.user_id === user_id && row.used_at === null && row.expires_at > Date.now(),
				).length;
				return [{ n }];
			}
			if (query.includes('INSERT')) {
				codes.push({
					id: String(params[0]),
					user_id: String(params[1]),
					code_hash: String(params[2]),
					expires_at: Date.parse(String(params[3])),
					used_at: null,
				});
				return [];
			}
			const hash = String(params[0]);
			const live = () =>
				codes.find(
					(row) => row.code_hash === hash && row.used_at === null && row.expires_at > Date.now(),
				);
			if (query.includes('UPDATE')) {
				const row = live();
				if (!row) return [];
				row.used_at = Date.now();
				return [{ user_id: row.user_id }];
			}
			if (query.includes('SELECT')) {
				const row = live();
				return row ? [{ user_id: row.user_id }] : [];
			}
			return [];
		}
		if (query.includes('INSERT INTO public.user_device')) {
			devices.push({
				id: String(params[0]),
				user_id: String(params[1]),
				name: String(params[2]),
				model: (params[3] as string | null) ?? null,
				public_key: String(params[4]),
				fcm_token: (params[5] as string | null) ?? null,
				status: String(params[8]),
				attestation: (params[9] as string | null) ?? null,
			});
			return [];
		}
		if (query.includes('count(*)')) {
			const user_id = String(params[0]);
			const n = devices.filter((row) => row.user_id === user_id && row.status === 'activo').length;
			return [{ n }];
		}
		return [];
	}
	return {
		data,
		devices,
		codes,
		sessions,
		log,
		store: store as unknown as ImperiumStore,
		sql: sql as unknown as Bun.SQL,
	};
}

type Fixture = ReturnType<typeof fixture>;

function abrir(f: Fixture, user: Row = f.data.user[0]!): string {
	const sid = `sid-${crypto.randomUUID()}`;
	f.sessions.set(sid, {
		payload: { ...user },
		exp: Date.now() + 7 * 24 * 3600 * 1000,
	});
	return sid;
}

async function post(f: Fixture, path: string, body: Record<string, unknown>, sid?: string) {
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (sid) headers.cookie = `connect.sid=${encodeURIComponent(sid)}`;
	const req = new Request(`http://core${path}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
	});
	const res = await handle_auth(f.store, f.sql, req, new URL(req.url));
	return {
		status: res?.status ?? 0,
		body: (await res?.json()) as Record<string, unknown>,
	};
}

describe('POST /auth/push/enroll', () => {
	test('el enlace dura lo mismo que el código de dispositivo de la CLI', () => {
		expect(PUSH_ENROLL_TTL_S).toBe(DEVICE_CODE_TTL_S);
	});

	test('sin cookie rechaza', async () => {
		const f = fixture();
		const res = await post(f, '/auth/push/enroll', {
			name: 'Pixel de Ana',
			public_key: spki('p256'),
		});
		expect(res.status).toBe(401);
		expect(res.body.code).toBe('sin_sesion');
		expect(f.devices).toHaveLength(0);
	});

	test('llave RSA rechaza', async () => {
		const f = fixture();
		const sid = abrir(f);
		const rsa = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Pixel de Ana', public_key: spki('rsa') },
			sid,
		);
		expect(rsa.status).toBe(400);
		expect(rsa.body.code).toBe('llave_invalida');
		const p384 = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Pixel de Ana', public_key: spki('p384') },
			sid,
		);
		expect(p384.status).toBe(400);
		expect(p384.body.code).toBe('llave_invalida');
		expect(f.devices).toHaveLength(0);
	});

	test('la llave privada no está en la base', async () => {
		const f = fixture();
		const sid = abrir(f);
		const par = par_p256();
		const pem = `-----BEGIN PRIVATE KEY-----\n${par.privada}\n-----END PRIVATE KEY-----`;
		const colada = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Pixel de Ana', public_key: par.publica, private_key: pem },
			sid,
		);
		expect(colada.status).toBe(400);
		expect(colada.body.code).toBe('llave_privada');
		expect(f.devices).toHaveLength(0);

		const como_publica = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Pixel de Ana', public_key: par.privada },
			sid,
		);
		expect(como_publica.status).toBe(400);
		expect(como_publica.body.code).toBe('llave_privada');
		expect(f.devices).toHaveLength(0);

		const alta = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Pixel de Ana', public_key: par.publica, fcm_token: 'sekreto-fcm' },
			sid,
		);
		expect(alta.status).toBe(200);
		expect(JSON.stringify(alta.body)).not.toContain('sekreto-fcm');
		expect(JSON.stringify(alta.body)).not.toContain(par.privada);
		expect(f.devices).toHaveLength(1);
		expect(f.devices[0]).toMatchObject({
			user_id: 'u-1',
			public_key: par.publica,
			fcm_token: 'sekreto-fcm',
			status: 'activo',
		});
		const volcado = JSON.stringify(f.log);
		expect(volcado).not.toContain(par.privada);
		expect(volcado).not.toContain('BEGIN PRIVATE KEY');
	});

	test('atestación vacía no rechaza', async () => {
		const f = fixture();
		const sid = abrir(f);
		const key = spki('p256');
		const vacia = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Pixel de Ana', public_key: key, attestation: '' },
			sid,
		);
		expect(vacia.status).toBe(200);
		expect(f.devices[0]?.attestation).toBeNull();
		const ausente = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Otro Pixel', public_key: key, model: 'Pixel 8' },
			sid,
		);
		expect(ausente.status).toBe(200);
		expect(f.devices[1]).toMatchObject({ attestation: null, model: 'Pixel 8' });
	});

	test('el cuarto dispositivo rechaza y uno revocado no cuenta', async () => {
		const f = fixture();
		const sid = abrir(f);
		const key = spki('p256');
		for (let i = 0; i < 3; i++) {
			f.devices.push({
				id: `rev-${i}`,
				user_id: 'u-1',
				name: `Viejo ${i}`,
				model: null,
				public_key: key,
				fcm_token: null,
				status: 'revocado',
				attestation: null,
			});
		}
		for (let i = 0; i < 3; i++) {
			const res = await post(f, '/auth/push/enroll', { name: `Cel ${i}`, public_key: key }, sid);
			expect(res.status).toBe(200);
		}
		const cuarto = await post(f, '/auth/push/enroll', { name: 'Cel 4', public_key: key }, sid);
		expect(cuarto.status).toBe(409);
		expect(cuarto.body.code).toBe('tope');
		expect(f.devices.filter((row) => row.status === 'activo')).toHaveLength(3);

		f.data.user.push({
			_id: 'u-2',
			email: 'beto@local',
			type: 'internal',
			is_active: true,
		});
		const otro = abrir(f, f.data.user[1]!);
		const de_otro = await post(f, '/auth/push/enroll', { name: 'Cel de Beto', public_key: key }, otro);
		expect(de_otro.status).toBe(200);
		expect(f.devices.find((row) => row.user_id === 'u-2')?.name).toBe('Cel de Beto');
	});

	test('altas simultáneas no pasan de 3 activos', async () => {
		const f = fixture();
		const sid = abrir(f);
		const key = spki('p256');
		const results = await Promise.all(
			Array.from({ length: 8 }, (_, i) =>
				post(f, '/auth/push/enroll', { name: `Cel ${i}`, public_key: key }, sid),
			),
		);
		expect(results.filter((row) => row.status === 200)).toHaveLength(3);
		expect(results.filter((row) => row.status === 409 && row.body.code === 'tope')).toHaveLength(5);
		expect(f.devices.filter((row) => row.status === 'activo')).toHaveLength(3);
		expect(f.log.some((row) => row.query.includes('pg_advisory_xact_lock'))).toBe(true);
	});

	test('inactivo o externo no registra', async () => {
		const f = fixture();
		f.data.user[0]!.is_active = false;
		const inactivo = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Pixel de Ana', public_key: spki('p256') },
			abrir(f),
		);
		expect(inactivo.status).toBe(401);
		expect(inactivo.body.code).toBe('cuenta_no_puede');

		f.data.user[0]!.is_active = true;
		f.data.user[0]!.type = 'external';
		const externo = await post(
			f,
			'/auth/push/enroll',
			{ name: 'Pixel de Ana', public_key: spki('p256') },
			abrir(f),
		);
		expect(externo.status).toBe(401);
		expect(externo.body.code).toBe('cuenta_no_puede');
		expect(f.devices).toHaveLength(0);
	});

	test('el código ipush1_ es de un solo uso, caduca a los 10 min y no se guarda en claro', async () => {
		const f = fixture();
		const inicio = Date.parse('2026-11-27T18:00:00.000Z');
		setSystemTime(new Date(inicio));
		const sid = abrir(f);
		const sin_sesion = await post(f, '/auth/push/link', {});
		expect(sin_sesion.status).toBe(401);

		const minted = await post(f, '/auth/push/link', {}, sid);
		expect(minted.status).toBe(200);
		const code = String(minted.body.code);
		expect(code).toMatch(/^ipush1_[A-Za-z0-9_-]{43}$/);
		expect(f.codes).toHaveLength(1);
		expect(f.codes[0]?.code_hash).toBe(createHash('sha256').update(code, 'utf8').digest('hex'));
		expect(f.codes[0]?.expires_at).toBe(inicio + PUSH_ENROLL_TTL_S * 1000);
		expect(JSON.stringify(f.log)).not.toContain(code);
		const otro = await post(f, '/auth/push/link', {}, sid);
		expect(otro.status).toBe(409);
		expect(otro.body.code).toBe('enlace_tope');
		expect(f.codes.filter((row) => row.used_at === null)).toHaveLength(1);

		const nonce = await post(f, '/auth/push/nonce', { code });
		expect(nonce.status).toBe(200);
		expect(String(nonce.body.nonce)).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(f.codes[0]?.used_at).toBeNull();
		expect(JSON.stringify(f.log)).not.toContain(String(nonce.body.nonce));

		const key = spki('p256');
		const alta = await post(f, '/auth/push/enroll', {
			code,
			name: 'Pixel de Ana',
			public_key: key,
			attestation: 'cadena-keystore',
		});
		expect(alta.status).toBe(200);
		expect(f.devices[0]).toMatchObject({
			user_id: 'u-1',
			name: 'Pixel de Ana',
			attestation: 'cadena-keystore',
		});
		expect(f.codes[0]?.used_at).not.toBeNull();
		expect(JSON.stringify(alta.body)).not.toContain(code);

		const repetido = await post(f, '/auth/push/enroll', {
			code,
			name: 'Otro',
			public_key: key,
		});
		expect(repetido.status).toBe(401);
		expect(repetido.body.code).toBe('enlace_invalido');
		expect(f.devices).toHaveLength(1);

		setSystemTime(new Date(inicio));
		const segundo = await post(f, '/auth/push/link', {}, sid);
		const code2 = String(segundo.body.code);
		setSystemTime(new Date(inicio + (PUSH_ENROLL_TTL_S + 1) * 1000));
		const vencido = await post(f, '/auth/push/enroll', {
			code: code2,
			name: 'Tarde',
			public_key: key,
		});
		expect(vencido.status).toBe(401);
		expect(vencido.body.code).toBe('enlace_invalido');
		expect(f.devices).toHaveLength(1);
	});
});
