export type ExtraVenta = {
	_id?: string;
	extra_id?: string;
	name?: string;
	nombre?: string;
	tipo?: string;
	precio_modo?: string;
	precio_valor?: number | string;
	duracion_meses?: number | string | null;
	alcance?: string;
	productos?: unknown;
	categorias?: unknown;
	is_active?: unknown;
};

export type ExtraVentaLinea = {
	extra_id: string;
	nombre: string;
	tipo: string;
	precio_modo: string;
	precio_valor: number;
	duracion_meses: number | null;
	precio_unitario: number;
	cantidad: number;
	importe: number;
};

type ProductoRef = { _id?: unknown; id?: unknown; categoria?: unknown; category_ids?: unknown };

function text(v: unknown): string {
	return v == null ? '' : String(v).trim();
}

function money(n: number): number {
	return Math.round((n + Number.EPSILON) * 100) / 100;
}

function ref_id(v: unknown): string {
	return v && typeof v === 'object' ? text((v as { _id?: unknown })._id) : text(v);
}

export function ids_de(raw: unknown): string[] {
	let value = raw;
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed) return [];
		try {
			value = JSON.parse(trimmed);
		} catch {
			value = trimmed.split(',');
		}
	}
	const list = Array.isArray(value) ? value : value == null ? [] : [value];
	return [...new Set(list.map(ref_id).filter(Boolean))];
}

export function extra_activo(extra: ExtraVenta): boolean {
	return extra.is_active !== false && extra.is_active !== 'false';
}

export function extra_aplica(extra: ExtraVenta, producto: ProductoRef): boolean {
	if (!extra_activo(extra)) return false;
	if (text(extra.alcance) !== 'seleccion') return true;
	const id = ref_id(producto._id ?? producto.id);
	if (id && ids_de(extra.productos).includes(id)) return true;
	const categorias = ids_de(extra.categorias);
	return [ref_id(producto.categoria), ...ids_de(producto.category_ids)].some((c) => Boolean(c) && categorias.includes(c));
}

export function extras_aplicables_a<T extends ExtraVenta>(extras: T[], producto: ProductoRef): T[] {
	return extras.filter((extra) => extra_aplica(extra, producto));
}

export function precio_unitario_extra(extra: ExtraVenta, precio_producto: number): number {
	const valor = Number(extra.precio_valor) || 0;
	if (text(extra.precio_modo) === 'porcentaje') return money(((Number(precio_producto) || 0) * valor) / 100);
	return money(valor);
}

export function linea_extra(extra: ExtraVenta, precio_producto: number, cantidad: number): ExtraVentaLinea {
	const precio_unitario = precio_unitario_extra(extra, precio_producto);
	const meses = extra.duracion_meses;
	const unidades = Number(cantidad) || 0;
	return {
		extra_id: text(extra._id ?? extra.extra_id),
		nombre: text(extra.name ?? extra.nombre),
		tipo: text(extra.tipo),
		precio_modo: text(extra.precio_modo) || 'fijo',
		precio_valor: Number(extra.precio_valor) || 0,
		duracion_meses: meses == null || meses === '' ? null : Number(meses),
		precio_unitario,
		cantidad: unidades,
		importe: money(precio_unitario * unidades),
	};
}

function lista_de_extras(raw: unknown): ExtraVenta[] {
	let value = raw;
	if (typeof raw === 'string') {
		try {
			value = JSON.parse(raw);
		} catch {
			value = [];
		}
	}
	if (!Array.isArray(value)) return [];
	return value.filter(
		(e): e is ExtraVenta => Boolean(e) && typeof e === 'object' && Boolean(text((e as ExtraVenta).extra_id ?? (e as ExtraVenta)._id)),
	);
}

function no_negativo(v: unknown): boolean {
	const n = Number(v);
	return Number.isFinite(n) && n >= 0;
}

function precio_valido(extra: ExtraVenta): boolean {
	const valor = Number(extra.precio_valor ?? 0);
	if (!no_negativo(valor)) return false;
	return text(extra.precio_modo) !== 'porcentaje' || valor <= 100;
}

/**
 * Con `catalogo`, el precio sale del extra vigente; si ya no existe se conserva lo guardado.
 * Lo que manda el cliente no puede restar al total: un extra con precio inválido se descarta.
 */
export function recalcular_extras(
	raw: unknown,
	precio_producto: number,
	cantidad: number,
	catalogo?: ReadonlyMap<string, ExtraVenta>,
): ExtraVentaLinea[] {
	if (!no_negativo(precio_producto) || !no_negativo(cantidad)) return [];
	return lista_de_extras(raw)
		.map((e) => catalogo?.get(text(e.extra_id ?? e._id)) ?? e)
		.filter(precio_valido)
		.map((e) => linea_extra(e, precio_producto, cantidad));
}

/** Forma que guarda el carrito (sesión, espera, cotización): acepta extra de catálogo o línea guardada. */
export function extras_de_carrito(raw: unknown): ExtraVenta[] {
	return lista_de_extras(raw).map((e) => {
		const meses = e.duracion_meses;
		return {
			_id: text(e._id ?? e.extra_id),
			name: text(e.name ?? e.nombre),
			tipo: text(e.tipo),
			precio_modo: text(e.precio_modo) || 'fijo',
			precio_valor: Number(e.precio_valor) || 0,
			duracion_meses: meses == null || meses === '' ? null : Number(meses),
		};
	});
}

export function importe_extras(extras: ExtraVentaLinea[] | undefined): number {
	return money((extras ?? []).reduce((sum, e) => sum + (Number(e.importe) || 0), 0));
}
