/**
 * Ventas y existencias por canal y cuenta. `publicado` y `en_full` quedan
 * vacíos hasta que el hub publique y Full sincronice.
 */
import type { ImperiumDoc } from './envelope.ts';
import { kardex_bounds, movement_delta } from './inventory-kardex.ts';
import type { ImperiumStore } from './store.ts';

const COVERAGE_DAYS = 30;
const EXIT_TYPES = new Set(['salida_entrega', 'salida_manual']);

export type ChannelSalesQuery = {
	desde?: string;
	hasta?: string;
	canal?: string;
	cuenta_canal?: string;
	/** Fin de la ventana de 30 días. Por defecto, ahora. */
	ahora?: string;
};

export type ChannelSalesRow = {
	canal: string;
	cuenta_canal: string;
	producto_id: string;
	codigo: string;
	nombre: string;
	vendido: number;
	apartado: number;
	existencia: number;
	venta_diaria: number;
	cobertura_dias: number | null;
	publicado: null;
	en_full: null;
};

export type ChannelSalesReport = {
	desde: string | null;
	hasta: string | null;
	canal: string | null;
	cuenta_canal: string | null;
	vendido: number;
	cuentas: number;
	filas: ChannelSalesRow[];
};

function text(value: unknown): string {
	return String(value ?? '').trim();
}

function qty(value: number): number {
	return Number((Number(value) || 0).toFixed(4));
}

function days(value: number): number {
	return Number((Number(value) || 0).toFixed(2));
}

function product_of(row: ImperiumDoc): string {
	const producto = row.producto;
	if (producto && typeof producto === 'object') return text((producto as { _id?: unknown })._id);
	return text(row.producto_id) || text(producto);
}

function movement_time(row: ImperiumDoc): number {
	const raw = row.fecha_movimiento ?? row.createdAt ?? row.created_at;
	const t = new Date(String(raw ?? '')).getTime();
	return Number.isNaN(t) ? 0 : t;
}

function es_venta_canal(row: ImperiumDoc): boolean {
	if (!EXIT_TYPES.has(text(row.tipo_movimiento))) return false;
	if (text(row.documento_tipo) === 'pedido-canal') return true;
	return Boolean(text(row.canal) || text(row.cuenta_canal));
}

function delta_apartado(row: ImperiumDoc): number {
	const tipo = text(row.tipo_movimiento);
	const cantidad = Math.abs(Number(row.cantidad) || 0);
	if (tipo === 'apartado_logistica') return cantidad;
	if (tipo === 'liberacion_logistica') return -cantidad;
	return 0;
}

function cobertura_fin(query: ChannelSalesQuery): number {
	const raw = text(query.ahora);
	if (raw) {
		const t = new Date(raw).getTime();
		if (!Number.isNaN(t)) return t;
	}
	if (text(query.hasta)) return kardex_bounds({ hasta: query.hasta }).to;
	return Date.now();
}

export function build_channel_report(
	movements: ImperiumDoc[],
	products: Map<string, ImperiumDoc>,
	query: ChannelSalesQuery = {},
): ChannelSalesReport {
	const filtro_canal = text(query.canal);
	const filtro_cuenta = text(query.cuenta_canal);
	const rango = text(query.desde) || text(query.hasta) ? kardex_bounds(query) : null;
	const fin = cobertura_fin(query);
	const inicio_30 = fin - COVERAGE_DAYS * 86_400_000;
	type Acc = {
		canal: string;
		cuenta_canal: string;
		producto_id: string;
		vendido: number;
		apartado: number;
		vendido_30: number;
	};
	const groups = new Map<string, Acc>();
	const tomar = (row: ImperiumDoc): Acc | null => {
		const canal = text(row.canal);
		const cuenta = text(row.cuenta_canal);
		if (filtro_canal && canal !== filtro_canal) return null;
		if (filtro_cuenta && cuenta !== filtro_cuenta) return null;
		const etiquetado = Boolean(canal || cuenta) || text(row.documento_tipo) === 'pedido-canal';
		if (!etiquetado) return null;
		const producto_id = product_of(row);
		if (!producto_id) return null;
		const key = `${canal}\0${cuenta}\0${producto_id}`;
		let acc = groups.get(key);
		if (!acc) {
			acc = { canal, cuenta_canal: cuenta, producto_id, vendido: 0, apartado: 0, vendido_30: 0 };
			groups.set(key, acc);
		}
		return acc;
	};
	for (const row of movements) {
		const acc = tomar(row);
		if (!acc) continue;
		const t = movement_time(row);
		if (es_venta_canal(row)) {
			const vendido = qty(Math.abs(movement_delta(row)) || Math.abs(Number(row.cantidad) || 0));
			if (!rango || (t >= rango.from && t <= rango.to)) acc.vendido = qty(acc.vendido + vendido);
			if (t >= inicio_30 && t <= fin) acc.vendido_30 = qty(acc.vendido_30 + vendido);
		}
		const apartado = delta_apartado(row);
		if (apartado) acc.apartado = qty(acc.apartado + apartado);
	}
	const filas: ChannelSalesRow[] = [];
	for (const acc of groups.values()) {
		const apartado = qty(Math.max(acc.apartado, 0));
		if (!acc.vendido && !apartado && !acc.vendido_30) continue;
		const product = products.get(acc.producto_id);
		const existencia = qty(Number(product?.existencia ?? 0));
		const venta_diaria = qty(acc.vendido_30 / COVERAGE_DAYS);
		const muestra = movements.find(
			(row) =>
				product_of(row) === acc.producto_id &&
				text(row.canal) === acc.canal &&
				text(row.cuenta_canal) === acc.cuenta_canal,
		);
		filas.push({
			canal: acc.canal,
			cuenta_canal: acc.cuenta_canal,
			producto_id: acc.producto_id,
			codigo: text(product?.codigo) || text(muestra?.producto_codigo),
			nombre: text(product?.name) || text(muestra?.producto_nombre),
			vendido: acc.vendido,
			apartado,
			existencia,
			venta_diaria,
			cobertura_dias: venta_diaria > 0 ? days(existencia / venta_diaria) : null,
			publicado: null,
			en_full: null,
		});
	}
	filas.sort((a, b) =>
		a.canal.localeCompare(b.canal) || a.cuenta_canal.localeCompare(b.cuenta_canal) || a.codigo.localeCompare(b.codigo),
	);
	const cuentas = new Set(filas.map((row) => `${row.canal}\0${row.cuenta_canal}`));
	return {
		desde: text(query.desde) || null,
		hasta: text(query.hasta) || null,
		canal: filtro_canal || null,
		cuenta_canal: filtro_cuenta || null,
		vendido: qty(filas.reduce((sum, row) => sum + row.vendido, 0)),
		cuentas: cuentas.size,
		filas,
	};
}

async function collect(store: ImperiumStore, resource: string): Promise<ImperiumDoc[]> {
	if (!store.has(resource)) return [];
	const out: ImperiumDoc[] = [];
	for await (const page of store.scan(resource, {})) out.push(...page);
	return out;
}

export async function channel_sales_report(
	store: ImperiumStore,
	query: ChannelSalesQuery = {},
): Promise<ChannelSalesReport> {
	const movements = await collect(store, 'inventory-movement');
	const products = new Map<string, ImperiumDoc>();
	for (const row of await collect(store, 'products')) {
		const id = text(row._id);
		if (id) products.set(id, row);
	}
	return build_channel_report(movements, products, query);
}
