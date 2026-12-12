/**
 * Alta/edición de infracciones en el núcleo: monto por UMA, clave pública
 * de 6 dígitos, folio consecutivo y reincidencia (paridad con el legado
 * violation.service.ts → __create). Ticket #485.
 */
import { randomInt } from 'node:crypto';
import { as_array, as_object, type ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { read_config_value } from './subject-versions.ts';

export const UMA_FALLBACK_MXN = 113.14;
export const UMA_CONFIG_REF = 'configuration-violation-uma-value';
const RECIDIVISM_WINDOW_MONTHS = 3;

function round_money(value: number): number {
	return Math.round(value * 100) / 100;
}

export async function read_uma_value(store: ImperiumStore): Promise<number> {
	const parsed = Number(await read_config_value(store, UMA_CONFIG_REF));
	return Number.isFinite(parsed) && parsed > 0 ? parsed : UMA_FALLBACK_MXN;
}

/** Completa uma_price y recalcula uma_total = uma_qty × uma_price en cada renglón. */
export function price_broken_laws(laws: unknown, uma: number): ImperiumDoc[] {
	return as_array(laws).map((raw) => {
		const law = as_object(raw);
		const qty = Number(law.uma_qty) || 0;
		const given = Number(law.uma_price);
		const price = Number.isFinite(given) && given > 0 ? given : uma;
		return { ...law, uma_price: price, uma_total: round_money(qty * price) };
	});
}

export function normalize_plates(plates: unknown): string {
	return String(plates ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function allocate_public_code(store: ImperiumStore): Promise<string> {
	for (let attempt = 0; attempt < 16; attempt++) {
		const code = String(randomInt(100000, 1000000));
		if (!(await store.find_where('violation', { code }))) return code;
	}
	throw new Error('No se pudo generar una clave única para la infracción.');
}

async function mark_recidivism(store: ImperiumStore, doc: ImperiumDoc, laws: ImperiumDoc[]) {
	const wanted = normalize_plates(doc.plates);
	if (!doc.has_plates || !wanted || !laws.length) return laws;
	const since = new Date();
	since.setMonth(since.getMonth() - RECIDIVISM_WINDOW_MONTHS);
	const seen = new Set<string>();
	for await (const page of store.scan('violation', { include_inactive: true })) {
		for (const row of page) {
			if (normalize_plates(row.plates) !== wanted) continue;
			if (String(row.status ?? '').toUpperCase() === 'CANCELADA') continue;
			const created = new Date(String(row.createdAt ?? row.created_at ?? ''));
			if (Number.isNaN(created.getTime()) || created < since) continue;
			for (const law of as_array(row.broken_laws).map(as_object)) {
				const id = String(law.fraction_id ?? '');
				if (id) seen.add(id);
			}
		}
	}
	if (!seen.size) return laws;
	return laws.map((law) =>
		seen.has(String(law.fraction_id ?? '')) ? { ...law, is_recidivist: true } : law,
	);
}

export async function prepare_violation_create(
	store: ImperiumStore,
	doc: ImperiumDoc,
): Promise<ImperiumDoc> {
	const out: ImperiumDoc = { ...doc };
	if (out.offline_draft) {
		delete out.folio;
		out.offline_draft = false;
	}
	let laws = price_broken_laws(out.broken_laws, await read_uma_value(store));
	laws = await mark_recidivism(store, out, laws);
	out.broken_laws = laws;
	if (!String(out.code ?? '').trim()) out.code = await allocate_public_code(store);
	if (out.folio == null || String(out.folio).trim() === '') {
		out.folio = await store.next_auto_increment('Violation', 'folio', {
			resource: 'violation',
			context: out,
		});
	}
	if (!out.status) out.status = 'EMITIDA';
	return out;
}

export async function prepare_violation_update(
	store: ImperiumStore,
	patch: ImperiumDoc,
): Promise<ImperiumDoc> {
	if (!('broken_laws' in patch)) return patch;
	return { ...patch, broken_laws: price_broken_laws(patch.broken_laws, await read_uma_value(store)) };
}
