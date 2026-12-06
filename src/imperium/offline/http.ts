import { replay_durable, type SyncStore } from "./durable";
import type { NamedMutation } from "./types";
import { verify_sync_batch, type SyncDeviceRegistry } from "./sync-device-auth";

export type SyncHttpAuth = {
	devices: SyncDeviceRegistry;
	/** Usuario de la sesión (o null). Solo se usa para registrar el aparato. */
	actor: () => Promise<{ _id?: unknown } | null>;
};

const UNAUTHORIZED = {
	message: "Aparato no registrado o firma inválida",
	error: "Aparato no registrado o firma inválida",
};

export async function handle_sync_http(
	req: Request,
	path: string,
	store: SyncStore,
	auth: SyncHttpAuth,
): Promise<Response> {
	if (req.method === "POST" && path === "/sync/v1/aparato") {
		const actor = await auth.actor().catch(() => null);
		const user_id = String(actor?._id ?? "").trim();
		if (!user_id) {
			return Response.json(
				{ message: "No estás autenticado", error: "No estás autenticado" },
				{ status: 401 },
			);
		}
		const body = (await req.json().catch(() => ({}))) as { label?: unknown };
		const device = await auth.devices.register({
			user_id,
			label: String(body.label ?? "").trim(),
		});
		return Response.json(device, { status: 201 });
	}
	if (req.method !== "POST" || path !== "/sync/v1/mutaciones") {
		return Response.json(
			{ message: "Ruta de sync desconocida", error: "Ruta de sync desconocida" },
			{ status: 404 },
		);
	}
	const raw = await req.text();
	if (!(await verify_sync_batch(auth.devices, req.headers, raw))) {
		return Response.json(UNAUTHORIZED, { status: 401 });
	}
	let body: { server_id?: string; mutations?: NamedMutation[] };
	try {
		body = JSON.parse(raw) as typeof body;
	} catch {
		return Response.json(
			{ message: "Lote inválido", error: "Lote inválido" },
			{ status: 400 },
		);
	}
	const server_id = String(body.server_id ?? "").trim();
	if (!server_id) {
		return Response.json(
			{ message: "Falta el servidor", error: "Falta el servidor" },
			{ status: 400 },
		);
	}
	const mutations = (Array.isArray(body.mutations) ? body.mutations : []).map((mutation) => ({
		...mutation,
		server_id: mutation.server_id || server_id,
	}));
	const results = await replay_durable(store, mutations);
	return Response.json({ results });
}
