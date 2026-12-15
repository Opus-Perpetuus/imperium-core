import { as_array, type ImperiumDoc } from './envelope.ts';

export type InteractiveManualAccess = {
	user_id: string;
	has_full_access?: boolean;
	models?: readonly string[];
	user_group_ids?: readonly string[];
};

function ref_id(value: unknown): string {
	if (value == null || value === '') return '';
	if (typeof value === 'object') {
		const rec = value as { _id?: unknown; id?: unknown };
		return String(rec._id ?? rec.id ?? '');
	}
	return String(value);
}

function id_list(value: unknown): string[] {
	return as_array(value).map(ref_id).filter(Boolean);
}

export function interactive_manual_readable(
	doc: ImperiumDoc,
	access: InteractiveManualAccess,
): boolean {
	if (access.has_full_access) return true;
	const user_id = access.user_id;
	if (!user_id) return false;
	if (id_list(doc.assigned_user_ids).includes(user_id)) return true;
	const groups = new Set(access.user_group_ids ?? []);
	if (groups.size > 0 && id_list(doc.assigned_group_ids).some((id) => groups.has(id))) {
		return true;
	}
	if (doc.is_default_for_module !== true) return false;
	const model = String(doc.module_model_id ?? '').trim();
	if (!model) return true;
	return (access.models ?? []).some((id) => String(id) === model);
}
