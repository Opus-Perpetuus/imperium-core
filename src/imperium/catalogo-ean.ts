// Sin imports: el frontend lo importa tal cual (alta de productos y POS).

export type ProductoCatalogo = {
	ean: string;
	nombre: string;
	presentacion: string;
	unidad_sat: string;
	vertical: string;
	marca: string;
	precio_sugerido: number | null;
	precio_fuente: string | null;
	precio_fecha: string | null;
	url_imagen: string | null;
	aviso_marketplace?: string | null;
};

export type EanNormalizado = { ok: true; ean: string } | { ok: false; motivo: string };

// GS1: pesos 3,1,3,1… desde el dígito más a la derecha del cuerpo.
function digito_verificador(cuerpo: string): number {
	let suma = 0;
	for (let i = 0; i < cuerpo.length; i++) {
		suma += Number(cuerpo[cuerpo.length - 1 - i]) * (i % 2 === 0 ? 3 : 1);
	}
	return (10 - (suma % 10)) % 10;
}

const verificador_valido = (codigo: string) =>
	digito_verificador(codigo.slice(0, -1)) === Number(codigo.at(-1));

// Como `modular/catalogo/src/ean.ts` (UPC-A pasa a EAN-13 con 0 al frente), pero sin
// quitar no-dígitos: en el POS un SKU alfanumérico no debe confundirse con un EAN.
export function normalizar_ean(entrada: string): EanNormalizado {
	const codigo = String(entrada ?? '').trim();
	if (codigo === '') return { ok: false, motivo: 'vacio' };
	if (!/^\d+$/.test(codigo)) return { ok: false, motivo: 'no_numerico' };
	if (codigo.length !== 8 && codigo.length !== 12 && codigo.length !== 13) {
		return { ok: false, motivo: 'longitud_invalida' };
	}
	if (!verificador_valido(codigo)) return { ok: false, motivo: 'digito_verificador_invalido' };
	return { ok: true, ean: codigo.length === 12 ? `0${codigo}` : codigo };
}
