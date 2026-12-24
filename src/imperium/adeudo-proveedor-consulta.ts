/**
 * Consulta pública con precio. No es el GET de agua ni la cita clínica.
 * El precio lo guarda este módulo; el POS solo recibe el monto ya calculado.
 * Vive en el núcleo: la imagen no carga un registrador del subject.
 */
import { can_lookup_source } from './adeudo-access.ts';
import {
	register_proveedor_adeudo,
	round_money,
	tope_de,
	type AdeudoListo,
	type CapturaAdeudo,
} from './adeudo-port.ts';
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

const ID = 'consulta-publica';

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function fold(value: unknown): string {
	return text(value)
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase();
}

function precio_de(doc: ImperiumDoc): number {
	const precio = Number(doc.precio);
	return Number.isFinite(precio) ? round_money(precio) : 0;
}

function saldo_de(doc: ImperiumDoc): number {
	if (doc.saldo == null || doc.saldo === '') return precio_de(doc);
	const saldo = Number(doc.saldo);
	return Number.isFinite(saldo) ? round_money(saldo) : 0;
}

function empaquetar(doc: ImperiumDoc): AdeudoListo {
	const precio = precio_de(doc);
	const saldo = saldo_de(doc);
	return {
		proveedor: ID,
		origen_id: String(doc._id),
		folio: text(doc.folio || doc.name),
		concepto: text(doc.concepto || doc.name) || 'Consulta',
		monto: precio,
		saldo,
		pagado: round_money(precio - saldo),
		ciudadano: text(doc.ciudadano),
		etiqueta: 'ciudadano',
		estado: saldo <= 0 ? 'PAGADO' : text(doc.estado) || 'PENDIENTE',
		lineas: [{ concepto: text(doc.concepto || doc.name) || 'Consulta', cantidad: 1, monto: precio }],
		aviso: null,
		aviso_monto: null,
	};
}

async function exacta(store: ImperiumStore, folio: string): Promise<ImperiumDoc | null> {
	if (!folio || !store.has(ID)) return null;
	const by_folio = await store.find_where(ID, { folio });
	if (by_folio && by_folio.is_active !== false && precio_de(by_folio) > 0) return by_folio;
	const by_name = await store.find_where(ID, { name: folio });
	if (by_name && by_name.is_active !== false && precio_de(by_name) > 0) return by_name;
	return null;
}

async function por_nombre(store: ImperiumStore, nombre: string, tope: number): Promise<ImperiumDoc[]> {
	const wanted = fold(nombre);
	if (wanted.length < 2 || !store.has(ID)) return [];
	const hits: ImperiumDoc[] = [];
	for await (const page of store.scan(ID, {})) {
		for (const row of page) {
			if (row.is_active === false) continue;
			if (precio_de(row) <= 0 || saldo_de(row) <= 0) continue;
			if (!fold(row.ciudadano).includes(wanted)) continue;
			hits.push(row);
			if (hits.length >= tope) return hits;
		}
	}
	return hits;
}

register_proveedor_adeudo({
	servicio: {
		id: ID,
		titulo: 'Consulta pública',
		descripcion: 'Consulta con precio.',
		mostrador: false,
		captura: [
			{ campo: 'numero', etiqueta: 'Folio' },
			{ campo: 'ciudadano', etiqueta: 'Nombre' },
		],
	},
	disponible: (store, actor) =>
		can_lookup_source(store, actor, 'consulta-publica', 'ConsultaPublica'),
	async buscar(store, _actor, captura: CapturaAdeudo) {
		const tope = tope_de(captura);
		const numero = text(captura.numero);
		const ciudadano = text(captura.ciudadano);
		const texto = text(captura.texto || numero || ciudadano);
		const hits: AdeudoListo[] = [];
		const seen = new Set<string>();
		const push = (row: ImperiumDoc) => {
			const id = String(row._id ?? '');
			if (!id || seen.has(id) || precio_de(row) <= 0) return;
			seen.add(id);
			hits.push(empaquetar(row));
		};
		if (numero || texto) {
			const row = await exacta(store, numero || texto);
			if (row) push(row);
		}
		const nombre = ciudadano || (texto && !/^\d+$/.test(texto) ? texto : '');
		if (nombre && hits.length < tope) {
			for (const row of await por_nombre(store, nombre, tope - hits.length)) {
				push(row);
				if (hits.length >= tope) break;
			}
		}
		return hits.slice(0, tope);
	},
	async liquidar(store, _actor, orden) {
		const doc = await store.find_id(ID, orden.origen_id);
		if (!doc || precio_de(doc) <= 0) throw new Error('No se encontró el adeudo.');
		const saldo = saldo_de(doc);
		if (saldo <= 0) throw new Error('Este folio ya está cobrado.');
		if (orden.monto > saldo + 0.009) {
			throw new Error(`El monto excede el saldo pendiente (${saldo.toFixed(2)}).`);
		}
		const next = round_money(saldo - orden.monto);
		const estado = next <= 0 ? 'PAGADO' : 'PARCIAL';
		const updated = await store.update(ID, orden.origen_id, { saldo: next, estado });
		return empaquetar(updated ?? { ...doc, saldo: next, estado });
	},
	async revertir(store, origen_id, monto) {
		const doc = await store.find_id(ID, origen_id);
		if (!doc) return;
		const next = Math.min(precio_de(doc), round_money(saldo_de(doc) + monto));
		const estado = next <= 0 ? 'PAGADO' : next < precio_de(doc) ? 'PARCIAL' : 'PENDIENTE';
		await store.update(ID, origen_id, { saldo: next, estado });
	},
});
