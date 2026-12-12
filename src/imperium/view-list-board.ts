/**
 * Kanban genérico de la view-list: qué colecciones lo habilitan y cómo se ve
 * sale del parámetro `configuration-view-list-kanban` (JSON por colección).
 * Viaja en `schema_validation.metadata.board`, así lo recibe todo el que puede
 * leer la colección sin pedir permiso sobre Parámetros.
 */
import { as_object } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export const VIEW_LIST_BOARD_REF = 'configuration-view-list-kanban';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export type BoardColumnOverride = { value: string; label?: string; color?: string };

export type BoardMetadata = {
	field?: string;
	columns: BoardColumnOverride[];
	card_fields: string[];
	title_field?: string;
	default_view: 'list' | 'board';
};

function text(value: unknown) {
	return typeof value === 'string' ? value.trim() : '';
}

function text_list(value: unknown) {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.map(text).filter(Boolean))];
}

function normalize_column(value: unknown): BoardColumnOverride | null {
	if (typeof value === 'string') return text(value) ? { value: text(value) } : null;
	const rec = as_object(value);
	const id = text(rec.value);
	if (!id) return null;
	const column: BoardColumnOverride = { value: id };
	const label = text(rec.label);
	const color = text(rec.color);
	if (label) column.label = label;
	if (HEX_COLOR.test(color)) column.color = color;
	return column;
}

export function normalize_board_entry(value: unknown): BoardMetadata | null {
	if (value === false) return null;
	const rec = as_object(value);
	if (rec.enabled === false) return null;
	const entry: BoardMetadata = {
		columns: (Array.isArray(rec.columns) ? rec.columns : [])
			.map(normalize_column)
			.filter((column): column is BoardColumnOverride => column !== null),
		card_fields: text_list(rec.card_fields),
		default_view: rec.default_view === 'board' ? 'board' : 'list',
	};
	const field = text(rec.field);
	const title_field = text(rec.title_field);
	if (field) entry.field = field;
	if (title_field) entry.title_field = title_field;
	return entry;
}

/** Mapa colección → config. Acepta JSON en texto, objeto o lista de nombres. */
export function parse_board_parameter(raw: unknown): Record<string, BoardMetadata> {
	let value = raw;
	if (typeof value === 'string') {
		if (!value.trim()) return {};
		try {
			value = JSON.parse(value);
		} catch {
			return {};
		}
	}
	const entries: [string, unknown][] = Array.isArray(value)
		? value.map((name) => [text(name), {}])
		: Object.entries(as_object(value));
	const map: Record<string, BoardMetadata> = {};
	for (const [key, entry] of entries) {
		const name = text(key);
		const normalized = name ? normalize_board_entry(entry) : null;
		if (name && normalized) map[name] = normalized;
	}
	return map;
}

/** `keys`: nombres de la colección (resource, canónico, model_id, alias). */
export function board_entry_for(
	map: Record<string, BoardMetadata>,
	keys: string[],
): BoardMetadata | null {
	for (const key of keys) if (key && map[key]) return map[key];
	const wanted = new Set(keys.filter(Boolean).map((key) => key.toLowerCase()));
	const hit = Object.keys(map).find((name) => wanted.has(name.toLowerCase()));
	return hit ? map[hit] : null;
}

export async function load_board_metadata(
	store: ImperiumStore,
	keys: string[],
): Promise<BoardMetadata | null> {
	if (!store.has('configuration')) return null;
	const doc =
		(await store.find_where('configuration', { _ref: VIEW_LIST_BOARD_REF })) ??
		(await store.find_where('configuration', { ref: VIEW_LIST_BOARD_REF }));
	if (!doc || doc.is_active === false) return null;
	return board_entry_for(parse_board_parameter(doc.value), keys);
}
