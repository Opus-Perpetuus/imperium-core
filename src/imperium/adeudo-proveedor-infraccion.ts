/**
 * Módulo de infracciones. Calcula renglones y pronto pago y liquida el folio.
 * El POS no importa este archivo.
 */
import { can_lookup_source } from './adeudo-access.ts';
import {
	abonos_del_cargo,
	aplicar_monto_en_caja,
	estado_de_saldo,
	register_proveedor_adeudo,
	revertir_monto_en_caja,
	suma_abonos,
	tope_de,
	type AdeudoListo,
	type CapturaAdeudo,
	type OrdenCobro,
} from './adeudo-port.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';
import { normalize_plates, price_broken_laws, read_uma_value } from './violation-write.ts';

const ID = 'violation';
const TERMINAL = new Set(['CANCELADA', 'CONDONADA', 'IMPUGNADA', 'ARCHIVADO']);

export function infraccion_no_admite_cobro(doc: ImperiumDoc | null | undefined): boolean {
	return TERMINAL.has(text(doc?.status ?? doc?.estado).toUpperCase());
}

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function fold(value: unknown): string {
	return text(value)
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase();
}

function is_id(value: string): boolean {
	return /^[a-f0-9]{24}$/i.test(value);
}

/** Misma lectura que `comparable_text_eq_sql`: texto exacto o el mismo número. */
export function folio_reference_matches(stored: unknown, reference: string): boolean {
	const left = String(stored ?? '').trim();
	const right = String(reference ?? '').trim();
	if (!right) return false;
	if (left === right) return true;
	if (/^[0-9]+(?:\.[0-9]+)?$/.test(left) && /^[0-9]+(?:\.[0-9]+)?$/.test(right)) {
		return Number(left) === Number(right);
	}
	return false;
}

function round_money(value: number): number {
	return Math.round(value * 100) / 100;
}

export function build_violation_service_lines(
	broken_laws: Array<Record<string, unknown>> = [],
): Array<{
	description: string;
	quantity: number;
	unit_price: number;
	total: number;
	recidivist: boolean;
}> {
	return broken_laws.map((law) => {
		const article = text(law.article);
		const fraction = text(law.fraction);
		const detail = text(law.fraction_description);
		const head = [article && `Art. ${article}`, fraction && `fracc. ${fraction}`]
			.filter(Boolean)
			.join(' ');
		const quantity = Number(law.uma_qty) || 0;
		const unit_price = Number(law.uma_price) || 0;
		const total = Number(law.uma_total);
		return {
			description: [head, detail].filter(Boolean).join(' — ') || 'Infracción',
			quantity,
			unit_price,
			total: Number.isFinite(total) ? total : quantity * unit_price,
			recidivist: Boolean(law.is_recidivist),
		};
	});
}

export function pronto_pago_hint(
	created_at: Date | string | null | undefined,
	subtotal: number,
	now = new Date(),
): { rate: number; label: string; amount: number } | null {
	if (!created_at || !(subtotal > 0)) return null;
	const created = created_at instanceof Date ? created_at : new Date(created_at);
	if (Number.isNaN(created.getTime())) return null;
	const days = (now.getTime() - created.getTime()) / 86_400_000;
	if (days <= 10) {
		return {
			rate: 0.5,
			label: 'Pronto pago (primeros 10 días): 50 %',
			amount: round_money(subtotal * 0.5),
		};
	}
	if (days <= 25) {
		return {
			rate: 0.75,
			label: 'Pronto pago (días 11 a 25): 75 %',
			amount: round_money(subtotal * 0.75),
		};
	}
	return null;
}

/** Renglones con monto del núcleo: infracciones sin uma_price/uma_total toman la UMA vigente (#485). */
async function priced_lines(store: ImperiumStore, violation: ImperiumDoc) {
	const laws = price_broken_laws(violation.broken_laws, await read_uma_value(store));
	return build_violation_service_lines(laws);
}

async function charge_for(store: ImperiumStore, violation: ImperiumDoc): Promise<ImperiumDoc> {
	const existing = await store.find_where('cobranza', {
		source_module: ID,
		source_id: String(violation._id),
	});
	const lines = await priced_lines(store, violation);
	const total_amount = round_money(lines.reduce((sum, line) => sum + Number(line.total || 0), 0));
	if (existing) {
		// Corregir la infracción recalcula su cargo mientras siga abierto (#485).
		const status = text(existing.status ?? existing.estado).toUpperCase();
		const closed = ['PAGADO', 'PAID', 'CANCELADO', 'CANCELED'].includes(status);
		const stale =
			!closed &&
			!existing.pronto_pago_applied &&
			total_amount > 0 &&
			Math.abs(Number(existing.total_amount ?? 0) - total_amount) > 0.009;
		if (!stale) return existing;
		const abonos = await suma_abonos(store, String(existing._id));
		const en_caja = Number(existing.liquidado_en_caja ?? 0);
		const next = estado_de_saldo(total_amount, abonos + en_caja);
		await store.update('cobranza', String(existing._id), {
			total_amount,
			paid_amount: next.paid_amount,
			balance: next.balance,
			status: next.status,
			estado: next.status.toLowerCase(),
		});
		return (await store.find_id('cobranza', String(existing._id))) ?? existing;
	}
	const reference =
		violation.folio != null && text(violation.folio)
			? String(violation.folio)
			: violation.has_plates && text(violation.plates)
				? text(violation.plates)
				: String(violation._id);
	return store.insert('cobranza', {
		name: `Cobro infracción ${reference}`,
		source_module: ID,
		source_id: String(violation._id),
		reference,
		concept: `Infracción${text(violation.name) ? ` - ${text(violation.name)}` : ''}`,
		total_amount,
		paid_amount: 0,
		balance: total_amount,
		status: 'PENDIENTE',
		estado: 'pendiente',
		currency: 'MXN',
		is_active: true,
	});
}

async function empaquetar(store: ImperiumStore, violation: ImperiumDoc): Promise<AdeudoListo> {
	const charge = await charge_for(store, violation);
	const payments = await abonos_del_cargo(store, String(charge._id));
	const lines = await priced_lines(store, violation);
	const subtotal = lines.reduce((sum, line) => sum + Number(line.total), 0);
	const hint = pronto_pago_hint(
		(violation.createdAt ?? violation.created_at) as string | undefined,
		subtotal,
	);
	const folio = text(charge.reference || violation.folio);
	const ciudadano = text(violation.infractor_name || violation.name);
	const listo: AdeudoListo = {
		proveedor: ID,
		origen_id: String(violation._id),
		folio,
		concepto: text(charge.concept) || 'Infracción',
		monto: Number(charge.total_amount ?? 0),
		saldo: Number(charge.balance ?? 0),
		pagado: Number(charge.paid_amount ?? 0),
		ciudadano,
		etiqueta: 'ciudadano',
		estado: text(charge.status),
		lineas: lines.map((line) => ({
			concepto: line.description,
			cantidad: line.quantity,
			monto: line.total,
		})),
		aviso: hint?.label ?? null,
		aviso_monto: hint?.amount ?? null,
		mensaje: 'Cargo de infracción obtenido correctamente.',
		legado: {
			charge,
			payments,
			source_module: ID,
			source_label: 'Servicio de infracción',
			source: {
				folio: violation.folio ?? null,
				code: violation.code ?? null,
				plates: violation.plates ?? null,
				status: violation.status ?? null,
				holder: ciudadano,
			},
			lines,
			pronto_pago: hint,
		},
	};
	return listo;
}

async function exacta(store: ImperiumStore, reference: string): Promise<ImperiumDoc | null> {
	if (!store.has('violation')) return null;
	if (/^\d{6}$/.test(reference)) {
		const by_code = await store.find_where('violation', { code: reference });
		if (by_code) return infraccion_no_admite_cobro(by_code) ? null : by_code;
	}
	if (/^\d+$/.test(reference)) {
		const by_folio = await store.find_where('violation', { folio: { text_eq: reference } });
		if (by_folio) return infraccion_no_admite_cobro(by_folio) ? null : by_folio;
	}
	if (is_id(reference)) {
		const by_id = await store.find_id('violation', reference);
		if (by_id) return infraccion_no_admite_cobro(by_id) ? null : by_id;
	}
	return por_placas(store, reference);
}

async function por_placas(store: ImperiumStore, reference: string): Promise<ImperiumDoc | null> {
	const wanted = normalize_plates(reference);
	if (wanted.length < 2 || !store.has('violation')) return null;
	const hits: ImperiumDoc[] = [];
	for await (const page of store.scan('violation', {})) {
		for (const row of page) {
			if (row.is_active === false) continue;
			if (normalize_plates(row.plates) !== wanted) continue;
			hits.push(row);
		}
	}
	const abierta = hits.filter((row) => {
		const status = text(row.status ?? row.estado).toUpperCase();
		return !TERMINAL.has(status) && status !== 'PAGADA';
	});
	if (abierta.length) return abierta[0] ?? null;
	return hits.find((row) => text(row.status ?? row.estado).toUpperCase() === 'PAGADA') ?? null;
}

async function por_nombre(
	store: ImperiumStore,
	nombre: string,
	tope: number,
): Promise<ImperiumDoc[]> {
	const wanted = fold(nombre);
	if (wanted.length < 2 || !store.has('violation')) return [];
	const hits: ImperiumDoc[] = [];
	for await (const page of store.scan('violation', {})) {
		for (const row of page) {
			if (row.is_active === false) continue;
			const status = text(row.status ?? row.estado).toUpperCase();
			if (TERMINAL.has(status)) continue;
			const holder = fold(row.infractor_name || row.name);
			if (!holder.includes(wanted)) continue;
			hits.push(row);
			if (hits.length >= tope) return hits;
		}
	}
	return hits;
}

async function sincronizar(store: ImperiumStore, charge: ImperiumDoc): Promise<void> {
	if (!store.has('violation')) return;
	const source_id = text(charge.source_id);
	if (!source_id) return;
	const violation = await store.find_id('violation', source_id);
	if (!violation) return;
	const status = text(violation.status ?? violation.estado).toUpperCase();
	if (TERMINAL.has(status)) return;
	const charge_status = text(charge.status ?? charge.estado).toUpperCase();
	if (charge_status === 'PAGADO' || charge_status === 'PAID') {
		await store.update('violation', source_id, {
			status: 'PAGADA',
			estado: 'PAGADA',
			paid_at: violation.paid_at ?? new Date().toISOString(),
		});
		return;
	}
	if (status === 'PAGADA') {
		await store.update('violation', source_id, {
			status: 'EMITIDA',
			estado: 'EMITIDA',
			paid_at: null,
		});
	}
}

async function buscar(
	store: ImperiumStore,
	_actor: ImperiumDoc | null,
	captura: CapturaAdeudo,
): Promise<AdeudoListo[]> {
	const tope = tope_de(captura);
	const numero = text(captura.numero);
	const ciudadano = text(captura.ciudadano);
	const texto = text(captura.texto || numero || ciudadano);
	const hits: AdeudoListo[] = [];
	const seen = new Set<string>();
	const push = async (row: ImperiumDoc) => {
		const id = String(row._id ?? '');
		if (!id || seen.has(id)) return;
		seen.add(id);
		hits.push(await empaquetar(store, row));
	};
	if (numero || texto) {
		const row = await exacta(store, numero || texto);
		if (row) await push(row);
	}
	const nombre = ciudadano || (texto && !/^\d+$/.test(texto) ? texto : '');
	if (nombre && hits.length < tope) {
		for (const row of await por_nombre(store, nombre, tope - hits.length)) {
			await push(row);
			if (hits.length >= tope) break;
		}
	}
	return hits.slice(0, tope);
}

/** El POS cobra el monto con descuento y el cargo queda liquidado, igual que el mostrador. */
async function cargo_con_pronto_pago(
	store: ImperiumStore,
	violation: ImperiumDoc,
	charge: ImperiumDoc,
	monto: number,
): Promise<ImperiumDoc> {
	if (charge.pronto_pago_applied) return charge;
	const original = Number(charge.total_amount ?? 0);
	const hint = pronto_pago_hint(
		(violation.createdAt ?? violation.created_at) as string | undefined,
		original,
	);
	if (!hint) return charge;
	const paid = Number(charge.paid_amount ?? 0);
	if (Math.abs(paid + monto - hint.amount) > 0.009) return charge;
	const balance = round_money(hint.amount - paid);
	const updated = await store.update('cobranza', String(charge._id), {
		total_amount: hint.amount,
		balance,
		original_amount: charge.original_amount ?? original,
		discount_amount: round_money(original - hint.amount),
		pronto_pago_applied: true,
		pronto_pago_label: hint.label,
	});
	return updated ?? { ...charge, total_amount: hint.amount, balance };
}

register_proveedor_adeudo({
	servicio: {
		id: ID,
		titulo: 'Infracciones',
		descripcion: 'Folio, clave, placas o nombre.',
		captura: [
			{ campo: 'numero', etiqueta: 'Folio, clave o placas' },
			{ campo: 'ciudadano', etiqueta: 'Nombre' },
		],
		pago_publico: {
			slug: 'infracciones',
			title: 'Infracciones',
			description: 'Paga un cargo de infracción con su folio o placas.',
			kind: 'one_time',
			required_model_id: 'Cobranza',
			lookup_label: 'Folio o placas',
			billable: true,
		},
	},
	disponible: (store, actor) => can_lookup_source(store, actor, 'violation', 'Violation'),
	buscar,
	async liquidar(store, _actor, orden: OrdenCobro) {
		const violation = await store.find_id('violation', orden.origen_id);
		if (!violation) throw new Error('No se encontró el adeudo.');
		if (infraccion_no_admite_cobro(violation)) {
			throw new Error('La infracción no admite cobro.');
		}
		const charge = await cargo_con_pronto_pago(store, violation, await charge_for(store, violation), orden.monto);
		const updated = await aplicar_monto_en_caja(store, charge, orden.monto);
		await sincronizar(store, updated);
		return empaquetar(store, violation);
	},
	async revertir(store, origen_id, monto) {
		const charge = await store.find_where('cobranza', {
			source_module: ID,
			source_id: origen_id,
		});
		if (!charge?._id) return;
		await revertir_monto_en_caja(store, String(charge._id), monto);
	},
	sincronizar,
});
