/**
 * Aviso de «producto tocado» (F0.4): cursor consultable sobre
 * `inventory_movement` para que otra app (el hub de canales) se entere, en
 * su pasada de 15–30 s, de qué productos cambiaron de existencia o de
 * apartado. Todo cambio de `cantidad_apartada` del núcleo deja su movimiento
 * (el servicio de reservas y el POS escriben `apartado_logistica` /
 * `liberacion_logistica` por porción), así que el cursor sobre movimientos
 * cubre también lo apartado.
 *
 * El cursor es la llave compuesta `(fecha, id)` del último movimiento
 * entregado, serializada como `<fechaISO>|<id>`: la siguiente lectura trae
 * solo lo posterior a esa llave.
 */
import type { ImperiumDoc } from './envelope.ts';
import type { ImperiumStore } from './store.ts';

export type ProductoTocado = {
	producto_id: string;
	movimiento_id: string;
	fecha: string;
	tipo_movimiento: string;
	cantidad: number;
};

export type LecturaProductosTocados = {
	/** Cursor para la siguiente lectura (el mismo si no hubo movimientos nuevos). */
	cursor: string;
	/** Productos tocados en esta página, en el orden de su último toque. */
	productos: string[];
	tocados: ProductoTocado[];
	movimientos: number;
};

function text(value: unknown): string {
	return value == null ? '' : String(value).trim();
}

function ref_id(value: unknown): string {
	if (value == null || value === '') return '';
	if (typeof value === 'object') return String((value as { _id?: unknown })._id ?? '').trim();
	return String(value).trim();
}

function fecha_de(row: ImperiumDoc): string {
	return text(row.fecha_movimiento) || text(row.created_at) || text(row.createdAt);
}

/** Llave compuesta del movimiento para el cursor. */
export function cursor_de_movimiento(row: ImperiumDoc): string {
	return `${fecha_de(row)}|${text(row._id)}`;
}

function partir_cursor(cursor: string): { fecha: string; id: string } {
	const at = cursor.indexOf('|');
	if (at < 0) return { fecha: cursor, id: '' };
	return { fecha: cursor.slice(0, at), id: cursor.slice(at + 1) };
}

/**
 * Lee los productos tocados después del cursor (página ascendente). Sin
 * cursor arranca desde el principio del historial de movimientos.
 */
export async function leer_productos_tocados(
	store: ImperiumStore,
	cursor = '',
	opts: { limite?: number } = {},
): Promise<LecturaProductosTocados> {
	const limite = Math.min(Math.max(Math.trunc(opts.limite ?? 500) || 500, 1), 5000);
	const previo = partir_cursor(text(cursor));
	if (!store.has('inventory-movement')) {
		return { cursor: text(cursor), productos: [], tocados: [], movimientos: 0 };
	}
	const where = previo.fecha ? { fecha_movimiento: { gte: previo.fecha } } : undefined;
	type Candidato = { row: ImperiumDoc; fecha: string; id: string; producto_id: string };
	const candidatos: Candidato[] = [];
	for await (const page of store.scan('inventory-movement', { where, include_inactive: true })) {
		for (const row of page) {
			const producto_id = ref_id(row.producto) || text(row.producto_id);
			if (!producto_id) continue;
			const fecha = fecha_de(row);
			const id = text(row._id);
			const despues =
				fecha > previo.fecha || (fecha === previo.fecha && (previo.id === '' || id > previo.id));
			if (!despues) continue;
			candidatos.push({ row, fecha, id, producto_id });
		}
	}
	candidatos.sort((a, b) =>
		a.fecha === b.fecha ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.fecha < b.fecha ? -1 : 1,
	);
	const pagina = candidatos.slice(0, limite);
	if (!pagina.length) return { cursor: text(cursor), productos: [], tocados: [], movimientos: 0 };
	const ultimo = pagina[pagina.length - 1]!;
	const cursor_nuevo = `${ultimo.fecha}|${ultimo.id}`;
	const ultimo_por_producto = new Map<string, Candidato>();
	for (const c of pagina) ultimo_por_producto.set(c.producto_id, c);
	const ordenados = [...ultimo_por_producto.values()].sort((a, b) => {
		const ia = pagina.indexOf(a);
		const ib = pagina.indexOf(b);
		return ia - ib;
	});
	return {
		cursor: cursor_nuevo,
		productos: ordenados.map((c) => c.producto_id),
		tocados: ordenados.map((c) => ({
			producto_id: c.producto_id,
			movimiento_id: c.id,
			fecha: c.fecha,
			tipo_movimiento: text(c.row.tipo_movimiento),
			cantidad: Number(c.row.cantidad ?? 0),
		})),
		movimientos: pagina.length,
	};
}
