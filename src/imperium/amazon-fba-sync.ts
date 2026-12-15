/**
 * Existencia FBA como almacén virtual `canal_externo`. El valor de Amazon
 * es absoluto: el movimiento es la diferencia y un usuario no lo escribe.
 */
import { quant_total_for_pair } from './delivery-return-flow.ts';
import type { ImperiumDoc } from './envelope.ts';
import { MANUAL_ENTRY, MANUAL_EXIT, register_manual_movement } from './inventory-manual-movement.ts';
import type { ImperiumStore } from './store.ts';

export type ResumenFbaSync = { sku: string; fulfillable: number };

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function round_qty(value: number): number {
	return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

export async function asegurar_almacen_fba(
	store: ImperiumStore,
	cuenta_id: string,
	alias: string,
): Promise<ImperiumDoc> {
	const codigo = `AMZ-FBA-${text(cuenta_id)}`;
	if (store.has('inventory-internal-location')) {
		const { rows } = await store.find_many('inventory-internal-location', { take: 500, include_inactive: true });
		const previa = rows.find((row) => text(row.codigo) === codigo);
		if (previa) return previa;
	}
	return store.insert('inventory-internal-location', {
		codigo,
		name: `Amazon FBA · ${text(alias) || text(cuenta_id)}`,
		tipo: 'canal_externo',
		nivel: 1,
		canal: 'amazon',
		cuenta_canal: text(cuenta_id),
	});
}

export async function sincronizar_existencia_fba(
	store: ImperiumStore,
	resumenes: ResumenFbaSync[],
	opts: { cuenta_id: string; alias: string },
): Promise<{ almacen_id: string; ajustados: number; iguales: number; desconocidos: string[] }> {
	const almacen = await asegurar_almacen_fba(store, opts.cuenta_id, opts.alias);
	const almacen_id = String(almacen._id);
	const skus = [...new Set(resumenes.map((resumen) => text(resumen.sku)).filter(Boolean))];
	const productos =
		skus.length && store.has('products')
			? (
					await store.find_many('products', {
						where: { codigo: { in: skus } },
						take: skus.length,
						include_inactive: true,
						skip_total: true,
					})
				).rows
			: [];
	let ajustados = 0;
	let iguales = 0;
	const desconocidos: string[] = [];
	for (const resumen of resumenes) {
		const sku = text(resumen.sku);
		const producto = productos.find((row) => text(row.codigo) === sku);
		if (!producto?._id) {
			desconocidos.push(sku);
			continue;
		}
		const producto_id = String(producto._id);
		const actual = store.has('inventory-stock-quant')
			? await quant_total_for_pair(store, producto_id, almacen_id, text(almacen.codigo))
			: 0;
		const objetivo = round_qty(Math.max(0, Number(resumen.fulfillable) || 0));
		const delta = round_qty(objetivo - actual);
		if (!delta) {
			iguales += 1;
			continue;
		}
		const mov = await register_manual_movement(store, {
			tipo: delta > 0 ? MANUAL_ENTRY : MANUAL_EXIT,
			producto: producto_id,
			ubicacion: almacen_id,
			cantidad: Math.abs(delta),
			motivo: `FBA ${sku}`,
			via_sincronizacion: true,
		});
		if (mov._id && store.has('inventory-movement')) {
			await store.update('inventory-movement', String(mov._id), {
				canal: 'amazon',
				cuenta_canal: text(opts.cuenta_id),
				documento_tipo: 'sync-fba',
			});
		}
		ajustados += 1;
	}
	return { almacen_id, ajustados, iguales, desconocidos };
}
