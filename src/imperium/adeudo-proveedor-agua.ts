/**
 * Módulo de agua. El número de contrato lo interpreta este proveedor, no el POS.
 * Un nombre devuelve cada contrato con adeudo, hasta 20.
 */
import { can_lookup_source } from './adeudo-access.ts';
import {
	abonos_del_cargo,
	aplicar_monto_en_caja,
	estado_de_saldo,
	register_proveedor_adeudo,
	revertir_monto_en_caja,
	round_money,
	suma_abonos,
	tope_de,
	type AdeudoListo,
	type CapturaAdeudo,
} from './adeudo-port.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const ID = 'agua';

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

async function outstanding(
	store: ImperiumStore,
	contrato: ImperiumDoc,
	settled: boolean,
): Promise<number> {
	const adeudo = Number(contrato.adeudo ?? 0);
	if (adeudo > 0) return round_money(adeudo);
	if (settled || !store.has('lectura')) return 0;
	const number = text(contrato.contrato);
	const { rows } = await store.find_many('lectura', {
		where: number ? { contrato: number } : undefined,
		take: 1,
		sort: 'fecha_lectura:desc',
		include_inactive: false,
		populate: false,
	});
	const last = rows
		.filter((row) => text(row.contrato) === number)
		.sort((a, b) => String(b.fecha_lectura ?? '').localeCompare(String(a.fecha_lectura ?? '')))[0];
	return round_money(Number(last?.importe ?? 0));
}

function charge_status(charge: ImperiumDoc): string {
	return text(charge.status ?? charge.estado).toUpperCase();
}

function is_closed_charge(charge: ImperiumDoc): boolean {
	return ['PAGADO', 'PAID', 'CANCELADO', 'CANCELED'].includes(charge_status(charge));
}

async function charges_of_source(store: ImperiumStore, source_id: string): Promise<ImperiumDoc[]> {
	const { rows } = await store.find_many('cobranza', {
		where: { source_module: ID, source_id },
		take: 200,
		sort: 'created_at:desc',
		include_inactive: true,
		populate: false,
		skip_total: true,
	});
	return rows
		.filter((row) => text(row.source_module) === ID && text(row.source_id) === source_id)
		.sort((a, b) =>
			String(b.createdAt ?? b.created_at ?? '').localeCompare(String(a.createdAt ?? a.created_at ?? '')),
		);
}

async function cargo_de_contrato(store: ImperiumStore, source_id: string): Promise<ImperiumDoc | null> {
	const charges = await charges_of_source(store, source_id);
	return charges.find((row) => !is_closed_charge(row)) ?? charges[0] ?? null;
}

/**
 * Un cargo por periodo: si el último ya está PAGADO y llega una lectura nueva
 * (adeudo > 0), se abre un cargo nuevo en vez de reabrir el pagado (#485).
 */
async function charge_for(store: ImperiumStore, contrato: ImperiumDoc): Promise<ImperiumDoc> {
	const charges = await charges_of_source(store, String(contrato._id));
	const open = charges.find((row) => !is_closed_charge(row));
	const latest = charges[0];
	const reference = text(contrato.contrato ?? contrato.name ?? contrato._id);
	const concept = text(contrato.contribuyente)
		? `Servicio de agua - ${text(contrato.contribuyente)}`
		: `Servicio de agua ${reference}`;
	if (open) {
		const amount = await outstanding(store, contrato, Number(open.paid_amount ?? 0) > 0);
		const total_amount = round_money(Number(open.paid_amount ?? 0) + amount);
		const abonos = await suma_abonos(store, String(open._id));
		const en_caja = Number(open.liquidado_en_caja ?? 0);
		const next = estado_de_saldo(total_amount, abonos + en_caja);
		await store.update('cobranza', String(open._id), {
			total_amount,
			reference,
			concept,
			name: `Cobro agua ${reference}`,
			paid_amount: next.paid_amount,
			balance: next.balance,
			status: next.status,
			estado: next.status.toLowerCase(),
		});
		const refreshed = await store.find_id('cobranza', String(open._id));
		return refreshed ?? open;
	}
	const amount = await outstanding(store, contrato, Boolean(latest));
	if (latest && amount <= 0) return latest;
	return store.insert('cobranza', {
		name: `Cobro agua ${reference}`,
		source_module: ID,
		source_id: String(contrato._id),
		reference,
		concept,
		total_amount: amount,
		paid_amount: 0,
		balance: amount,
		status: amount <= 0 ? 'PAGADO' : 'PENDIENTE',
		estado: amount <= 0 ? 'pagado' : 'pendiente',
		currency: 'MXN',
		is_active: true,
	});
}

async function find_contrato(store: ImperiumStore, reference: string): Promise<ImperiumDoc | null> {
	if (!store.has('contrato') || !reference) return null;
	const by_number = await store.find_where('contrato', { contrato: reference });
	if (by_number && by_number.is_active !== false) return by_number;
	if (is_id(reference)) return store.find_id('contrato', reference);
	return null;
}

async function por_nombre(store: ImperiumStore, nombre: string, tope: number): Promise<ImperiumDoc[]> {
	const wanted = fold(nombre);
	if (wanted.length < 2 || !store.has('contrato')) return [];
	const hits: ImperiumDoc[] = [];
	for await (const page of store.scan('contrato', {})) {
		for (const row of page) {
			if (row.is_active === false) continue;
			if (Number(row.adeudo ?? 0) <= 0) continue;
			if (!fold(row.contribuyente).includes(wanted)) continue;
			hits.push(row);
			if (hits.length >= tope) return hits;
		}
	}
	return hits;
}

async function empaquetar(
	store: ImperiumStore,
	contrato: ImperiumDoc,
	mensaje: string,
	refrescar = true,
): Promise<AdeudoListo> {
	const charge = refrescar
		? await charge_for(store, contrato)
		: ((await cargo_de_contrato(store, String(contrato._id))) ?? (await charge_for(store, contrato)));
	const payments = await abonos_del_cargo(store, String(charge._id));
	const ciudadano = text(contrato.contribuyente);
	return {
		proveedor: ID,
		origen_id: String(contrato._id),
		folio: text(charge.reference),
		concepto: text(charge.concept),
		monto: Number(charge.total_amount ?? 0),
		saldo: Number(charge.balance ?? 0),
		pagado: Number(charge.paid_amount ?? 0),
		ciudadano,
		etiqueta: 'ciudadano',
		estado: text(charge.status),
		lineas: [
			{
				concepto: text(charge.concept),
				cantidad: 1,
				monto: Number(charge.total_amount ?? 0),
			},
		],
		aviso: null,
		aviso_monto: null,
		mensaje,
		legado: {
			charge,
			payments,
			source_module: ID,
			source_label: 'Servicio de agua',
			lines: [
				{
					description: charge.concept,
					quantity: 1,
					unit_price: charge.total_amount,
					total: charge.total_amount,
					recidivist: false,
				},
			],
			pronto_pago: null,
		},
	};
}

async function sincronizar(store: ImperiumStore, charge: ImperiumDoc): Promise<void> {
	if (!store.has('contrato')) return;
	const source_id = text(charge.source_id);
	if (!source_id) return;
	await store.update('contrato', source_id, { adeudo: Number(charge.balance ?? 0) });
}

register_proveedor_adeudo({
	servicio: {
		id: ID,
		titulo: 'Agua',
		descripcion: 'Número de contrato o nombre.',
		captura: [
			{ campo: 'numero', etiqueta: 'Número de contrato' },
			{ campo: 'ciudadano', etiqueta: 'Nombre' },
		],
		reclama_referencia: (texto) => /^\d{8}$/.test(texto),
		pago_publico: {
			slug: 'agua',
			title: 'Agua potable',
			description: 'Consulta el contrato y paga el saldo pendiente.',
			kind: 'one_time',
			required_model_id: 'Agua',
			lookup_label: 'Número de contrato',
			billable: true,
		},
	},
	disponible: (store, actor) => can_lookup_source(store, actor, 'agua', 'Contrato'),
	async buscar(store, _actor, captura: CapturaAdeudo) {
		const tope = tope_de(captura);
		const numero = text(captura.numero);
		const ciudadano = text(captura.ciudadano);
		const texto = text(captura.texto || numero || ciudadano);
		const hits: AdeudoListo[] = [];
		const seen = new Set<string>();
		const push = async (row: ImperiumDoc, mensaje: string) => {
			const id = String(row._id ?? '');
			if (!id || seen.has(id)) return;
			seen.add(id);
			hits.push(await empaquetar(store, row, mensaje));
		};
		const referencia = numero || texto;
		if (referencia) {
			const row = await find_contrato(store, referencia);
			if (row) await push(row, 'Cargo de agua obtenido correctamente.');
		}
		const nombre =
			ciudadano || (hits.length === 0 && texto && !/^\d+$/.test(texto) ? texto : '');
		if (nombre && hits.length < tope) {
			for (const row of await por_nombre(store, nombre, tope - hits.length)) {
				await push(row, 'Cargo obtenido correctamente.');
				if (hits.length >= tope) break;
			}
		}
		return hits.slice(0, tope);
	},
	async liquidar(store, _actor, orden) {
		const contrato = await store.find_id('contrato', orden.origen_id);
		if (!contrato) throw new Error('No se encontró el adeudo.');
		const charge = await charge_for(store, contrato);
		const updated = await aplicar_monto_en_caja(store, charge, orden.monto);
		await sincronizar(store, updated);
		return empaquetar(store, contrato, 'Cargo de agua obtenido correctamente.', false);
	},
	async revertir(store, origen_id, monto) {
		const charge = await cargo_de_contrato(store, origen_id);
		if (!charge?._id) return;
		await revertir_monto_en_caja(store, String(charge._id), monto);
	},
	sincronizar,
});
