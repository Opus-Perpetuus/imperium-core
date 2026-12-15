export const COLUMNAS_OPCIONALES_PRODUCTO = [
	'familia',
	'atributos_json',
	'gtin',
	'marca',
	'peso_g',
	'dimensiones_cm',
	'minimo',
	'maximo',
] as const;

const COLUMNAS_PRODUCTO = ['codigo', 'name', 'descripcion', 'unidad'] as const;
const COLUMNAS_ALMACEN = ['codigo', 'name', 'tipo', 'sucursal', 'permite_almacenaje'] as const;
const COLUMNAS_EXISTENCIA = ['producto_codigo', 'ubicacion_codigo', 'cantidad'] as const;
const COLUMNAS_NIVEL = ['producto_codigo', 'almacen_codigo', 'minimo', 'maximo'] as const;

const BOOLEANOS = new Set(['permite_almacenaje']);
const NUMERICOS = new Set(['cantidad', 'minimo', 'maximo', 'peso_g']);

export interface HojaCarga {
	nombre: string;
	recurso: string;
	columnas: string[];
	filas: Array<Record<string, unknown>>;
}

export interface ColumnasCargaInicial {
	products?: ReadonlySet<string>;
}

const RECURSOS: Record<string, string> = {
	productos: 'products',
	almacenes: 'inventory-internal-location',
	existencias: 'inventory-stock-quant',
	minimos: 'inventory-stock-level',
};

export function hojas_carga_inicial(presentes: ColumnasCargaInicial = {}): HojaCarga[] {
	const productos = presentes.products ?? new Set<string>();
	const extra = COLUMNAS_OPCIONALES_PRODUCTO.filter((columna) => productos.has(columna));
	const columnas_producto = [...COLUMNAS_PRODUCTO, ...extra];
	const camisa: Record<string, unknown> = {
		codigo: 'DEMO-F1-CAM',
		name: 'Camisa demo',
		descripcion: 'Camisa de muestra talla M',
		unidad: 'PZA',
	};
	const pantalon: Record<string, unknown> = {
		codigo: 'DEMO-F1-PAN',
		name: 'Pantalon demo',
		descripcion: 'Pantalon de muestra',
		unidad: 'PZA',
	};
	if (productos.has('familia')) {
		camisa.familia = 'Demo';
		pantalon.familia = 'Demo';
	}
	if (productos.has('atributos_json')) {
		camisa.atributos_json = 'talla=M';
		pantalon.atributos_json = 'talla=32';
	}
	if (productos.has('gtin')) {
		camisa.gtin = '0000000000017';
		pantalon.gtin = '0000000000024';
	}
	if (productos.has('marca')) {
		camisa.marca = 'Marca demo';
		pantalon.marca = 'Marca demo';
	}
	if (productos.has('peso_g')) {
		camisa.peso_g = 180;
		pantalon.peso_g = 320;
	}
	if (productos.has('dimensiones_cm')) {
		camisa.dimensiones_cm = '30x20x2';
		pantalon.dimensiones_cm = '40x30x3';
	}
	if (productos.has('minimo')) {
		camisa.minimo = 1;
		pantalon.minimo = 1;
	}
	if (productos.has('maximo')) {
		camisa.maximo = 40;
		pantalon.maximo = 40;
	}

	return [
		{
			nombre: 'productos',
			recurso: 'products',
			columnas: columnas_producto,
			filas: [camisa, pantalon],
		},
		{
			nombre: 'almacenes',
			recurso: 'inventory-internal-location',
			columnas: [...COLUMNAS_ALMACEN],
			filas: [
				{
					codigo: 'DEMO-BOD',
					name: 'Bodega demo',
					tipo: 'almacen',
					sucursal: 'Centro',
					permite_almacenaje: true,
				},
				{
					codigo: 'DEMO-PISO',
					name: 'Piso demo',
					tipo: 'almacen',
					sucursal: 'Norte',
					permite_almacenaje: true,
				},
			],
		},
		{
			nombre: 'existencias',
			recurso: 'inventory-stock-quant',
			columnas: [...COLUMNAS_EXISTENCIA],
			filas: [
				{ producto_codigo: 'DEMO-F1-CAM', ubicacion_codigo: 'DEMO-BOD', cantidad: 12 },
				{ producto_codigo: 'DEMO-F1-CAM', ubicacion_codigo: 'DEMO-PISO', cantidad: 4 },
				{ producto_codigo: 'DEMO-F1-PAN', ubicacion_codigo: 'DEMO-BOD', cantidad: 7 },
			],
		},
		{
			nombre: 'minimos',
			recurso: 'inventory-stock-level',
			columnas: [...COLUMNAS_NIVEL],
			filas: [
				{ producto_codigo: 'DEMO-F1-CAM', almacen_codigo: 'DEMO-BOD', minimo: 2, maximo: 20 },
				{ producto_codigo: 'DEMO-F1-CAM', almacen_codigo: 'DEMO-PISO', minimo: 1, maximo: 8 },
				{ producto_codigo: 'DEMO-F1-PAN', almacen_codigo: 'DEMO-BOD', minimo: 3, maximo: 15 },
			],
		},
	];
}

export function serializar_carga_inicial(hojas: HojaCarga[]): string {
	return hojas
		.map((hoja) => {
			const cuerpo = hoja.filas.map((fila) =>
				hoja.columnas.map((columna) => csv_celda(fila[columna])).join(','),
			);
			return [`# ${hoja.nombre}`, hoja.columnas.join(','), ...cuerpo].join('\n');
		})
		.join('\n\n');
}

export function parsear_carga_inicial(texto: string): HojaCarga[] {
	const hojas: HojaCarga[] = [];
	let actual: HojaCarga | null = null;
	let encabezado = false;
	for (const cruda of texto.split(/\r?\n/)) {
		const linea = cruda.trim();
		if (!linea) continue;
		if (linea.startsWith('#')) {
			const nombre = linea.replace(/^#+\s*/, '').trim();
			const recurso = RECURSOS[nombre];
			if (!recurso) throw new Error(`Hoja de carga inicial desconocida: ${nombre}`);
			actual = { nombre, recurso, columnas: [], filas: [] };
			hojas.push(actual);
			encabezado = true;
			continue;
		}
		if (!actual) throw new Error('El archivo no empieza con una hoja (# productos, # almacenes, …).');
		const celdas = partir_csv(linea);
		if (encabezado) {
			actual.columnas = celdas;
			encabezado = false;
			continue;
		}
		const fila: Record<string, unknown> = {};
		actual.columnas.forEach((columna, index) => {
			const valor = interpretar_celda(columna, celdas[index] ?? '');
			if (valor !== undefined) fila[columna] = valor;
		});
		if (Object.keys(fila).length) actual.filas.push(fila);
	}
	if (!hojas.length) throw new Error('El archivo de carga inicial no trae hojas.');
	return hojas;
}

function csv_celda(valor: unknown): string {
	if (valor === true) return 'SI';
	if (valor === false) return 'NO';
	if (valor === undefined || valor === null) return '';
	const texto = String(valor);
	if (/[",\n]/.test(texto)) return `"${texto.replace(/"/g, '""')}"`;
	return texto;
}

function interpretar_celda(columna: string, crudo: string): unknown {
	const texto = crudo.trim();
	if (!texto) return undefined;
	if (BOOLEANOS.has(columna)) {
		const parsed = parse_booleano(texto);
		if (parsed === null) return texto;
		return parsed;
	}
	if (NUMERICOS.has(columna) && /^-?\d+(\.\d+)?$/.test(texto)) return Number(texto);
	return texto;
}

function parse_booleano(valor: string): boolean | null {
	const raw = valor.trim().toLowerCase();
	if (['true', 'verdadero', 'si', 'sí', '1'].includes(raw)) return true;
	if (['false', 'falso', 'no', '0'].includes(raw)) return false;
	return null;
}

function partir_csv(linea: string): string[] {
	const celdas: string[] = [];
	let actual = '';
	let entre = false;
	for (let i = 0; i < linea.length; i++) {
		const char = linea[i];
		if (entre) {
			if (char === '"') {
				if (linea[i + 1] === '"') {
					actual += '"';
					i++;
				} else {
					entre = false;
				}
			} else {
				actual += char;
			}
			continue;
		}
		if (char === '"') {
			entre = true;
			continue;
		}
		if (char === ',') {
			celdas.push(actual);
			actual = '';
			continue;
		}
		actual += char;
	}
	celdas.push(actual);
	return celdas;
}
