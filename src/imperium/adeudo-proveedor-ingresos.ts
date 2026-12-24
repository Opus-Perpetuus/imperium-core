/**
 * Adeudo de ingresos (licencia y conceptos). El saldo vive en el cargo de
 * cobranza; la fila solo trae el importe. El subject no puede registrarse
 * dentro de la imagen del núcleo.
 */
import { can_lookup_source } from './adeudo-access.ts';
import {
	abonos_del_cargo,
	aplicar_monto_en_caja,
	register_proveedor_adeudo,
	revertir_monto_en_caja,
	round_money,
	tope_de,
	type AdeudoListo,
	type CapturaAdeudo,
	type OrdenCobro,
} from './adeudo-port.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const ID = 'adeudo';

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function importe_de(doc: ImperiumDoc): number {
	const importe = Number(doc.importe);
	return Number.isFinite(importe) ? round_money(importe) : 0;
}

function clave_de(doc: ImperiumDoc): string {
	return text(doc.contribuyente_clave || doc.concepto_clave || doc._id);
}

async function charge_for(store: ImperiumStore, row: ImperiumDoc): Promise<ImperiumDoc> {
	const importe = importe_de(row);
	const existing = await store.find_where('cobranza', {
		source_module: ID,
		source_id: String(row._id),
	});
	const reference = clave_de(row);
	if (existing) return existing;
	return store.insert('cobranza', {
		name: `Cobro ingreso ${reference}`,
		source_module: ID,
		source_id: String(row._id),
		reference,
		concept: text(row.concepto_clave) ? `Ingreso ${text(row.concepto_clave)}` : `Ingreso ${reference}`,
		total_amount: importe,
		paid_amount: 0,
		balance: importe,
		status: importe <= 0 ? 'PAGADO' : 'PENDIENTE',
		estado: importe <= 0 ? 'pagado' : 'pendiente',
		currency: 'MXN',
		is_active: true,
	});
}

async function empaquetar(store: ImperiumStore, row: ImperiumDoc): Promise<AdeudoListo> {
	const charge = await charge_for(store, row);
	const payments = await abonos_del_cargo(store, String(charge._id));
	return {
		proveedor: ID,
		origen_id: String(row._id),
		folio: text(charge.reference),
		concepto: text(charge.concept) || 'Ingreso',
		monto: Number(charge.total_amount ?? 0),
		saldo: Number(charge.balance ?? 0),
		pagado: Number(charge.paid_amount ?? 0),
		ciudadano: text(row.contribuyente_clave),
		etiqueta: 'ciudadano',
		estado: text(charge.status),
		lineas: [
			{
				concepto: text(charge.concept) || 'Ingreso',
				cantidad: 1,
				monto: Number(charge.total_amount ?? 0),
			},
		],
		aviso: null,
		aviso_monto: null,
		mensaje: 'Cargo de ingreso obtenido correctamente.',
		legado: { charge, payments, source_module: ID },
	};
}

async function exacta(store: ImperiumStore, clave: string): Promise<ImperiumDoc | null> {
	if (!clave || !store.has(ID)) return null;
	const by_contribuyente = await store.find_where(ID, { contribuyente_clave: clave });
	if (by_contribuyente && by_contribuyente.is_active !== false && importe_de(by_contribuyente) > 0) {
		return by_contribuyente;
	}
	const by_concepto = await store.find_where(ID, { concepto_clave: clave });
	if (by_concepto && by_concepto.is_active !== false && importe_de(by_concepto) > 0) return by_concepto;
	return null;
}

register_proveedor_adeudo({
	servicio: {
		id: ID,
		titulo: 'Ingresos',
		descripcion: 'Clave de contribuyente o de concepto.',
		captura: [{ campo: 'numero', etiqueta: 'Clave' }],
	},
	disponible: (store, actor) => can_lookup_source(store, actor, 'adeudo', 'Adeudo'),
	async buscar(store, _actor, captura: CapturaAdeudo) {
		const clave = text(captura.numero || captura.texto);
		if (!clave) return [];
		const row = await exacta(store, clave);
		if (!row) return [];
		const listo = await empaquetar(store, row);
		if (listo.saldo <= 0 && listo.pagado <= 0 && importe_de(row) <= 0) return [];
		return [listo].slice(0, tope_de(captura));
	},
	async liquidar(store, _actor, orden: OrdenCobro) {
		const row = await store.find_id(ID, orden.origen_id);
		if (!row || importe_de(row) <= 0) throw new Error('No se encontró el adeudo.');
		const charge = await charge_for(store, row);
		await aplicar_monto_en_caja(store, charge, orden.monto);
		return empaquetar(store, row);
	},
	async revertir(store, origen_id, monto) {
		const charge = await store.find_where('cobranza', {
			source_module: ID,
			source_id: origen_id,
		});
		if (!charge?._id) return;
		await revertir_monto_en_caja(store, String(charge._id), monto);
	},
});
