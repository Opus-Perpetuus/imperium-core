/**
 * #403: chequeo de solo lectura de los menús. Compara los menús que declaran
 * las apps instaladas (código/catálogo + snapshots) contra la base, y por grupo
 * lo que se puede buscar (filas permitidas con ruta) contra lo que sale en el
 * árbol del menú. «Pedidos por empacar» salía al buscar pero no navegando.
 */
import { reshape_subject_menus } from './auth.ts';
import type { ImperiumDoc } from './envelope.ts';
import {
	filter_menus_for_access,
	id_list,
	keep_reshaped_menus_for_access,
	type MenuAccessSlice,
} from './group-access.ts';
import type { ImperiumStore } from './store.ts';

type MenuView = Pick<ImperiumStore, 'subjects'>;

export type MenuAuditRow = { _id: string; _ref: string; name: string; path: string };

export type MenuAuditGroup = {
	group: string;
	ref: string;
	searchable: number;
	in_tree: number;
	hidden_in_tree: MenuAuditRow[];
};

export type MenuAuditReport = {
	declared: number;
	missing: Array<{ subject: string; ref: string; name: string; path: string }>;
	inactive: MenuAuditRow[];
	groups: MenuAuditGroup[];
	ok: boolean;
};

const is_on = (row: ImperiumDoc) => {
	const v = row.is_active;
	return v === undefined || v === null || v === true || v === 't' || v === 'true' || v === 1;
};
const trimmed = (v: unknown) => String(v ?? '').trim();
const brief = (row: ImperiumDoc): MenuAuditRow => ({
	_id: trimmed(row._id),
	_ref: trimmed(row._ref),
	name: trimmed(row.name),
	path: trimmed(row.path),
});

function declared_menus(view: MenuView, disabled: Set<string>) {
	const out: Array<{ subject: string; ref: string; name: string; path: string }> = [];
	for (const sub of view.subjects) {
		if (disabled.has(sub.slug)) continue;
		if (trimmed(sub.menu_ref)) {
			out.push({ subject: sub.slug, ref: trimmed(sub.menu_ref), name: sub.name, path: trimmed(sub.path) });
		}
		for (const mod of sub.modules ?? []) {
			if (trimmed(mod.menu_ref)) {
				out.push({ subject: sub.slug, ref: trimmed(mod.menu_ref), name: trimmed(mod.name), path: trimmed(mod.path) });
			}
		}
		for (const menu of (sub as { menus?: Array<{ menu_ref?: string; name?: string; path?: string }> }).menus ?? []) {
			if (trimmed(menu.menu_ref)) {
				out.push({ subject: sub.slug, ref: trimmed(menu.menu_ref), name: trimmed(menu.name), path: trimmed(menu.path) });
			}
		}
	}
	const seen = new Set<string>();
	return out.filter((item) => (seen.has(item.ref) ? false : (seen.add(item.ref), true)));
}

/** Lo que el menú de alguien con ese acceso muestra: igual que `build_menus`. */
export function menu_tree_for_access(
	view: MenuView,
	active_rows: ImperiumDoc[],
	disabled: Set<string>,
	access: MenuAccessSlice,
): { allowed: ImperiumDoc[]; tree: ImperiumDoc[] } {
	if (access.has_full_access === true) {
		return { allowed: active_rows, tree: reshape_subject_menus(view, active_rows, disabled, true) };
	}
	const allowed = filter_menus_for_access(active_rows, access);
	const tree = keep_reshaped_menus_for_access(
		allowed,
		reshape_subject_menus(view, allowed, disabled, false),
	);
	return { allowed, tree };
}

export function audit_menu_visibility(input: {
	view: MenuView;
	rows: ImperiumDoc[];
	disabled?: Set<string>;
	groups: Array<{ name: string; ref?: string; access: MenuAccessSlice }>;
}): MenuAuditReport {
	const disabled = input.disabled ?? new Set<string>();
	const by_ref = new Map<string, ImperiumDoc[]>();
	for (const row of input.rows) {
		const ref = trimmed(row._ref);
		if (!ref) continue;
		by_ref.set(ref, [...(by_ref.get(ref) ?? []), row]);
	}
	const declared = declared_menus(input.view, disabled);
	const missing = declared.filter((item) => !by_ref.has(item.ref));
	const inactive = declared
		.map((item) => by_ref.get(item.ref) ?? [])
		.filter((rows) => rows.length > 0 && !rows.some(is_on))
		.map((rows) => brief(rows[0]));
	const active_rows = input.rows.filter(is_on);
	const groups = input.groups.map(({ name, ref, access }) => {
		const { allowed, tree } = menu_tree_for_access(input.view, active_rows, disabled, access);
		const in_tree = new Set(tree.map((row) => trimmed(row._id)));
		const searchable = allowed.filter((row) => trimmed(row.path));
		return {
			group: name,
			ref: ref ?? '',
			searchable: searchable.length,
			in_tree: searchable.filter((row) => in_tree.has(trimmed(row._id))).length,
			hidden_in_tree: searchable
				.filter((row) => !in_tree.has(trimmed(row._id)))
				.map(brief),
		};
	});
	return {
		declared: declared.length,
		missing,
		inactive,
		groups,
		ok: !missing.length && !inactive.length && groups.every((g) => !g.hidden_in_tree.length),
	};
}

/** Acceso de menú de un grupo, como lo arma `build_access` para sus usuarios. */
export function group_menu_access(
	group: ImperiumDoc,
	rights: ImperiumDoc[],
	is_model_installed: (model: string) => boolean = () => true,
): MenuAccessSlice {
	const right_ids = new Set(id_list(group.access_rights_ids));
	const refs = new Set([trimmed(group._id), trimmed(group._ref)].filter(Boolean));
	const read = (v: unknown) => v === true || v === 'true' || v === 't' || v === 1;
	const models = new Set<string>();
	for (const right of rights) {
		if (!is_on(right)) continue;
		const gid = trimmed(right.group_id);
		const mine = right_ids.has(trimmed(right._id)) || (!!gid && refs.has(gid));
		const model = trimmed(right.model_id);
		if (mine && model && read(right.allow_read) && is_model_installed(model)) models.add(model);
	}
	return {
		has_full_access: false,
		has_user_groups: true,
		menu_ids: id_list(group.menus_ids),
		models: [...models],
	};
}
