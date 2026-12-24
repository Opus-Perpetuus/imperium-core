/**
 * Cálculo de importe de lecturas — mismo contrato que
 * backend/src/plugins/agua/agua-importe.service.ts
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const ESTADO_LECTURA_MENOR = 'LECTURA_MENOR_A_ANTERIOR';

export type ImporteCalculo = {
	consumo_mts3: number;
	importe: number;
};

type Bracket = {
	consumo_minimo?: number;
	consumo_maximo?: number;
	cuota_minima?: number;
	costo_mt3_excedente?: number;
};

function round_money(value: number): number {
	return Math.round(value * 100) / 100;
}

export function importe_from_bracket(consumo_mts3: number, bracket: Bracket): number {
	const consumo_minimo = Number(bracket.consumo_minimo ?? 0);
	const cuota_minima = Number(bracket.cuota_minima ?? 0);
	const costo_excedente = Number(bracket.costo_mt3_excedente ?? 0);
	if (consumo_mts3 <= consumo_minimo) return cuota_minima;
	const excedente = consumo_mts3 - consumo_minimo;
	return Math.round((cuota_minima + excedente * costo_excedente) * 100) / 100;
}

export function pick_bracket(brackets: Bracket[], consumo: number): Bracket {
	for (const bracket of brackets) {
		const min = Number(bracket.consumo_minimo ?? 0);
		const max = Number(bracket.consumo_maximo ?? 0);
		const upper = max > 0 ? max : Number.POSITIVE_INFINITY;
		if (consumo >= min && consumo <= upper) return bracket;
	}
	return consumo < Number(brackets[0]?.consumo_minimo ?? 0)
		? brackets[0]!
		: brackets[brackets.length - 1]!;
}

export async function calcular_importe(
	store: ImperiumStore,
	lectura_actual: number,
	lectura_anterior: number,
	id_tarifa?: string,
): Promise<ImporteCalculo> {
	const consumo_raw = Number(lectura_actual ?? 0) - Number(lectura_anterior ?? 0);
	const consumo_mts3 = consumo_raw > 0 ? consumo_raw : 0;
	if (!id_tarifa) return { consumo_mts3, importe: 0 };
	const rows: Bracket[] = [];
	for await (const page of store.scan('tarifa', {
		where: { id_tarifa },
	})) {
		for (const row of page) rows.push(row);
	}
	if (!rows.length) return { consumo_mts3, importe: 0 };
	rows.sort((a, b) => Number(a.consumo_minimo ?? 0) - Number(b.consumo_minimo ?? 0));
	return {
		consumo_mts3,
		importe: importe_from_bracket(consumo_mts3, pick_bracket(rows, consumo_mts3)),
	};
}

function lectura_actual_capturada(value: unknown): boolean {
	return value !== null && value !== undefined && value !== '';
}

export async function prepare_lectura_write(
	store: ImperiumStore,
	doc: ImperiumDoc,
): Promise<ImperiumDoc> {
	const { consumo_mts3, importe } = await calcular_importe(
		store,
		Number(doc.lectura_actual ?? 0),
		Number(doc.lectura_anterior ?? 0),
		doc.id_tarifa ? String(doc.id_tarifa) : undefined,
	);
	const next: ImperiumDoc = { ...doc, consumo_mts3, mts3_cobrados: consumo_mts3, importe };
	if (!lectura_actual_capturada(doc.lectura_actual)) return next;
	const actual = Number(doc.lectura_actual);
	const anterior = Number(doc.lectura_anterior ?? 0);
	if (actual < anterior) {
		next.estado = ESTADO_LECTURA_MENOR;
		return next;
	}
	if (String(doc.estado ?? '') === ESTADO_LECTURA_MENOR) next.estado = '';
	return next;
}

export async function after_lectura_create(
	store: ImperiumStore,
	created: ImperiumDoc,
): Promise<void> {
	const numero = String(created.contrato ?? '').trim();
	if (!numero || !store.has('contrato')) return;
	const contrato =
		(await store.find_where('contrato', { contrato: numero })) ??
		(await store.find_where('contrato', { name: numero }));
	if (!contrato?._id) return;
	const importe = Number(created.importe ?? 0);
	await store.update('contrato', String(contrato._id), {
		tomada: true,
		sincronizada: true,
		adeudo: Number(contrato.adeudo ?? 0) + importe,
	});
}

async function contrato_por_numero(store: ImperiumStore, numero: string): Promise<ImperiumDoc | null> {
	if (!numero || !store.has('contrato')) return null;
	return (
		(await store.find_where('contrato', { contrato: numero })) ??
		(await store.find_where('contrato', { name: numero }))
	);
}

/** Al corregir el importe de una lectura, el adeudo del contrato sigue la diferencia. */
export async function after_lectura_update(
	store: ImperiumStore,
	previous: ImperiumDoc | null | undefined,
	updated: ImperiumDoc,
): Promise<void> {
	const before = Number(previous?.importe ?? 0);
	const after = Number(updated.importe ?? 0);
	const delta = round_money(after - before);
	if (!delta) return;
	const numero = String(updated.contrato ?? previous?.contrato ?? '').trim();
	const contrato = await contrato_por_numero(store, numero);
	if (!contrato?._id) return;
	await store.update('contrato', String(contrato._id), {
		adeudo: round_money(Number(contrato.adeudo ?? 0) + delta),
	});
}

/** La pestaña «Por sincronizar» lee la bandera del contrato, no la de la lectura. */
export async function marcar_contrato_sincronizado(
	store: ImperiumStore,
	numero: string,
): Promise<void> {
	const contrato = await contrato_por_numero(store, numero);
	if (!contrato?._id) return;
	await store.update('contrato', String(contrato._id), { sincronizado_simapa: true });
}
