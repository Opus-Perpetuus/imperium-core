/**
 * Lectura del video, el banner y las prioridades para el grupo Turnos.
 * El núcleo no corre las siembras de Express: un grupo no hereda los
 * access-rights globales. Solo lectura. No crea el grupo: si Turnos no
 * está instalada, o el grupo no existe, no escribe nada.
 */
import type { ImperiumDoc } from './envelope.ts';
import { id_list } from './group-access.ts';
import { access_flag } from './record-rules.ts';
import type { ImperiumStore } from './store.ts';

export const GROUP_REF_TURNOS = 'user-group-turnos';
export const PRIORITY_MENU_REF = 'ticketing-system-priority-menu-management-0';
const RECURSO_TURNOS = 'ticketing-system-priority';

const LECTURAS = [
	['news-banner-control', 'NewsBannerControl', 'el banner del tablero'],
	['ticketing-system-turn-youtube', 'TicketingSystemTurnYoutube', 'el video del tablero'],
	['ticketing-system-priority', 'TicketingSystemPriority', 'el catálogo de prioridades'],
] as const;

type Row = ImperiumDoc;

function norm_name(value: unknown): string {
	return String(value ?? '')
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.trim();
}

function es_grupo_turnos(row: { _ref?: unknown; name?: unknown }): boolean {
	if (String(row._ref ?? '').trim() === GROUP_REF_TURNOS) return true;
	return norm_name(row.name) === 'turnos';
}

function clave_grupo(row: Row): string {
	const ref = String(row._ref ?? '').trim();
	if (ref) return ref;
	return String(row._id ?? row.id ?? '').trim();
}

function ref_lectura(slug: string, group_id: string): string {
	const base = `turnos-access-rights-${slug}-read`;
	if (group_id === GROUP_REF_TURNOS) return base;
	const sufijo = group_id.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
	return sufijo ? `${base}-${sufijo}` : base;
}

function lectura(slug: string, model_id: string, para: string, group_id: string): Row {
	return {
		_ref: ref_lectura(slug, group_id),
		name: `${model_id} | Turnos (leer)`,
		description: `Turnos: leer ${para}.`,
		model_id,
		group_id,
		allow_read: true,
		allow_create: false,
		allow_update: false,
		allow_delete: false,
		is_active: true,
	};
}

async function filas(store: ImperiumStore, resource: string): Promise<Row[]> {
	const out: Row[] = [];
	for await (const page of store.scan(resource, { include_inactive: true })) out.push(...page);
	return out;
}

function claves_de(row: Row): Set<string> {
	return new Set(
		[clave_grupo(row), String(row._id ?? ''), String(row._ref ?? '')]
			.map((item) => item.trim())
			.filter(Boolean),
	);
}

function ya_lee(rights: Row[], model_id: string, keys: Set<string>): Row | undefined {
	return rights.find((row) => {
		if (String(row.model_id ?? '') !== model_id) return false;
		if (!keys.has(String(row.group_id ?? '').trim())) return false;
		if (row.is_active === false) return false;
		return access_flag(row.allow_read);
	});
}

export async function ensure_turnos_lectura_access(
	store: ImperiumStore,
): Promise<{ rights: number }> {
	if (!store.is_resource_installed(RECURSO_TURNOS)) return { rights: 0 };
	if (!store.has('access-rights') || !store.has('user-group')) return { rights: 0 };
	const groups = await filas(store, 'user-group');
	const rights = await filas(store, 'access-rights');
	const menus = store.has('menu-management') ? await filas(store, 'menu-management') : [];
	const menu = menus.find((row) => String(row._ref ?? '') === PRIORITY_MENU_REF);
	const menu_id = menu ? String(menu._id ?? menu.id ?? '') : '';

	const targets = groups.filter(es_grupo_turnos);
	if (!targets.length) return { rights: 0 };

	let inserted_rights = 0;
	for (const group of targets) {
		const gid = clave_grupo(group);
		if (!gid) continue;
		const keys = claves_de(group);
		const ligados: string[] = [];
		for (const [slug, model_id, para] of LECTURAS) {
			const previo = ya_lee(rights, model_id, keys);
			if (previo) {
				const id = String(previo._id ?? previo.id ?? '');
				if (id) ligados.push(id);
				continue;
			}
			const planned = lectura(slug, model_id, para, gid);
			if (rights.some((row) => String(row._ref ?? '') === planned._ref)) continue;
			const row = await store.insert('access-rights', planned);
			rights.push(row);
			inserted_rights += 1;
			const id = String(row._id ?? row.id ?? '');
			if (id) ligados.push(id);
		}
		const group_id = String(group._id ?? group.id ?? '');
		if (!group_id) continue;
		const menus_ids = id_list(group.menus_ids);
		const access_ids = id_list(group.access_rights_ids);
		const next_menus = menu_id && !menus_ids.includes(menu_id) ? [...menus_ids, menu_id] : menus_ids;
		const next_rights = [...access_ids];
		for (const id of ligados) if (!next_rights.includes(id)) next_rights.push(id);
		const patch: Row = {};
		if (next_menus.length !== menus_ids.length) patch.menus_ids = next_menus;
		if (next_rights.length !== access_ids.length) patch.access_rights_ids = next_rights;
		if (Object.keys(patch).length) await store.update('user-group', group_id, patch);
	}
	return { rights: inserted_rights };
}
