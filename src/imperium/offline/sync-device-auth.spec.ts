import { describe, expect, test } from "bun:test";
import { handle_sync_http } from "./http";
import { sqlite_imperium_sync } from "./durable";
import {
	memory_sync_devices,
	postgres_sync_devices,
	sign_sync_batch,
	SYNC_DEVICE_HEADER,
	SYNC_SIGNATURE_HEADER,
} from "./sync-device-auth";

const LOTE = JSON.stringify({
	server_id: "srv-a",
	mutations: [
		{
			server_id: "srv-a",
			client_id: "dev-1",
			seq: 1,
			name: "record.create",
			version: 1,
			payload: { resource: "contacto", id: "c-382", fields: { nombre: "Ana" } },
		},
	],
});

function post(path: string, body: string, headers: Record<string, string> = {}) {
	return new Request(`http://local${path}`, { method: "POST", body, headers });
}

describe("sync offline exige aparato registrado y lote firmado (#382)", () => {
	test("sin aparato, con aparato desconocido o con firma mala responde 401 y no escribe", async () => {
		const devices = memory_sync_devices();
		const auth = { devices, actor: async () => null };
		const store = sqlite_imperium_sync();
		const device = await devices.register({ user_id: "u-1", label: "caja" });
		const casos: Record<string, string>[] = [
			{},
			{ [SYNC_DEVICE_HEADER]: "otro", [SYNC_SIGNATURE_HEADER]: sign_sync_batch(device.device_secret, LOTE) },
			{ [SYNC_DEVICE_HEADER]: device.device_id, [SYNC_SIGNATURE_HEADER]: sign_sync_batch("otra-llave", LOTE) },
			{ [SYNC_DEVICE_HEADER]: device.device_id, [SYNC_SIGNATURE_HEADER]: sign_sync_batch(device.device_secret, `${LOTE} `) },
		];
		for (const headers of casos) {
			const res = await handle_sync_http(post("/sync/v1/mutaciones", LOTE, headers), "/sync/v1/mutaciones", store, auth);
			expect(res.status).toBe(401);
		}
		expect(await store.find_id("contacto", "c-382")).toBeNull();
		store.close();
	});

	test("un lote firmado entra y su reintento devuelve lo mismo sin duplicar", async () => {
		const devices = memory_sync_devices();
		const auth = { devices, actor: async () => null };
		const store = sqlite_imperium_sync();
		const device = await devices.register({ user_id: "u-1", label: "caja" });
		const headers = {
			[SYNC_DEVICE_HEADER]: device.device_id,
			[SYNC_SIGNATURE_HEADER]: sign_sync_batch(device.device_secret, LOTE),
		};
		const first = await handle_sync_http(post("/sync/v1/mutaciones", LOTE, headers), "/sync/v1/mutaciones", store, auth);
		const again = await handle_sync_http(post("/sync/v1/mutaciones", LOTE, headers), "/sync/v1/mutaciones", store, auth);
		expect(first.status).toBe(200);
		expect(again.status).toBe(200);
		expect((await store.find_id("contacto", "c-382"))?.nombre).toBe("Ana");
		expect(store.inserted()).toBe(1);
		store.close();
	});

	test("registrar el aparato pide sesión", async () => {
		const devices = memory_sync_devices();
		const store = sqlite_imperium_sync();
		const anon = await handle_sync_http(post("/sync/v1/aparato", "{}"), "/sync/v1/aparato", store, {
			devices,
			actor: async () => null,
		});
		expect(anon.status).toBe(401);
		expect(devices.size()).toBe(0);
		const ok = await handle_sync_http(post("/sync/v1/aparato", '{"label":"Caja 1"}'), "/sync/v1/aparato", store, {
			devices,
			actor: async () => ({ _id: "u-1" }),
		});
		expect(ok.status).toBe(201);
		const body = (await ok.json()) as { device_id: string; device_secret: string };
		expect(body.device_id).toBeTruthy();
		expect(body.device_secret).toMatch(/^[0-9a-f]{64}$/);
		expect(await devices.secret_of(body.device_id)).toBe(body.device_secret);
		store.close();
	});

	test("en Postgres el secreto se lee solo de aparatos no revocados y con parámetros", async () => {
		const calls: Array<{ query: string; params: unknown[] }> = [];
		const sql = {
			unsafe(query: string, params: unknown[] = []) {
				calls.push({ query, params });
				return Promise.resolve([]);
			},
		} as unknown as Bun.SQL;
		const registry = postgres_sync_devices(sql);
		const device = await registry.register({ user_id: "u-1", label: "caja" });
		expect(await registry.secret_of(device.device_id)).toBeNull();
		expect(calls.some((c) => c.query.includes("CREATE TABLE IF NOT EXISTS public.imperium_sync_devices"))).toBe(true);
		expect(calls.find((c) => c.query.includes("CREATE TABLE"))?.query).toContain("feature_map_test");
		const select = calls.find((c) => c.query.startsWith("SELECT secret"));
		expect(select?.query).toContain("revoked_at IS NULL");
		expect(select?.params).toEqual([device.device_id]);
		const insert = calls.find((c) => c.query.startsWith("INSERT"));
		expect(insert?.params).not.toContain(undefined);
	});
});
