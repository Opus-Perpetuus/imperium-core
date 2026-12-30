import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

/**
 * #528: agrega al leer el consecutivo propio de cada vendedor (1, 2, 3…),
 * incluidos los pedidos anteriores. El folio interno general no cambia.
 */
export async function con_consecutivo_vendedor(
	store: ImperiumStore,
	rows: ImperiumDoc[],
): Promise<ImperiumDoc[]> {
	if (!rows.length) return rows;
	// Los almacenes simulados de algunas pruebas no implementan esta consulta.
	if (typeof (store as Partial<ImperiumStore>).consecutivos_vendedor_pedidos !== 'function') return rows;
	const ids = [...new Set(rows.map((row) => (row._id == null ? '' : String(row._id))).filter(Boolean))];
	if (!ids.length) return rows;
	const numeros = await store.consecutivos_vendedor_pedidos(ids);
	return rows.map((row) => {
		const n = row._id == null ? undefined : numeros.get(String(row._id));
		return n == null ? row : { ...row, consecutivo_vendedor: n };
	});
}
