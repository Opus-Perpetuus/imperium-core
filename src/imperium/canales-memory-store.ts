import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

type Row = ImperiumDoc;

function matches(row: Row, where?: Record<string, unknown>): boolean {
	if (!where) return true;
	return Object.entries(where).every(([key, value]) => {
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			const clause = value as Record<string, unknown>;
			if (Array.isArray(clause.in)) return clause.in.includes(row[key]);
			if ('gte' in clause) return String(row[key] ?? '') >= String(clause.gte);
			if ('gt' in clause) return String(row[key] ?? '') > String(clause.gt);
		}
		return row[key] === value;
	});
}

/** Doble del store para specs de canales: sin Postgres. */
export function memory_store(seed: Record<string, Row[]>) {
	const data: Record<string, Row[]> = {};
	for (const [key, rows] of Object.entries(seed)) data[key] = rows.map((row) => ({ ...row }));
	let seq = 0;
	const store = {
		data,
		has: (resource: string) => Object.hasOwn(data, resource),
		async find_id(resource: string, id: string) {
			return (data[resource] ?? []).find((row) => String(row._id) === String(id)) ?? null;
		},
		async find_where(resource: string, where: Record<string, unknown>) {
			return (data[resource] ?? []).find((row) => matches(row, where)) ?? null;
		},
		async find_many(
			resource: string,
			opts: {
				where?: Record<string, unknown>;
				take?: number;
				ids?: string[];
				sort?: string;
				include_inactive?: boolean;
			} = {},
		) {
			const rows = (data[resource] ?? []).filter(
				(row) =>
					(opts.include_inactive || row.is_active !== false) &&
					matches(row, opts.where) &&
					(!opts.ids || opts.ids.includes(String(row._id))),
			);
			const [campo, dir] = (opts.sort ?? '').split(':');
			if (campo) {
				const signo = dir === 'desc' ? -1 : 1;
				rows.sort((a, b) => {
					const x = String(a[campo] ?? '');
					const y = String(b[campo] ?? '');
					return x === y ? 0 : x < y ? -signo : signo;
				});
			}
			return { rows: rows.slice(0, opts.take ?? rows.length), total: rows.length };
		},
		async *scan(resource: string, opts: { where?: Record<string, unknown> } = {}) {
			yield (data[resource] ?? []).filter((row) => matches(row, opts.where));
		},
		async insert(resource: string, doc: Row) {
			const row = { ...doc, _id: doc._id ?? `id-${++seq}` };
			data[resource] = data[resource] ?? [];
			data[resource].push(row);
			return row;
		},
		async update(resource: string, id: string, patch: Row) {
			const rows = data[resource] ?? [];
			const index = rows.findIndex((row) => String(row._id) === String(id));
			if (index < 0) return null;
			rows[index] = { ...rows[index], ...patch, _id: id };
			return rows[index];
		},
	};
	return store as unknown as ImperiumStore & { data: Record<string, Row[]> };
}
