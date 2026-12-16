import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { build_report_qr_payload, qr_payload_to_data_url, render_qr_img_tag } from './report-qr.ts';
import { close_shared_pdf_browser, html_to_pdf_bytes, report_qr_max_mm, wrap_html_for_pdf } from './reports-pdf.ts';

/*
 * #519 (FALLA de Lupo en 04b2d7ba8): `{{qr}}` era un img fijo de 32×32 mm. En
 * una etiqueta 2×1 in (50.8×25.4 mm) con la plantilla
 * `<div style="width:14mm">{{qr}}</div>` salía estirado (14×32 mm), partido
 * en 3 hojas y zbarimg no lo leía. Ahora se escala al contenedor y al área útil.
 */
setDefaultTimeout(90_000);
afterAll(close_shared_pdf_browser);

const ETIQUETA_2X1 = {
	pageSize: 'custom',
	widthMm: 50.8,
	heightMm: 25.4,
	marginTopMm: 0,
	marginRightMm: 0,
	marginBottomMm: 0,
	marginLeftMm: 0,
};

describe('QR de plantilla en etiquetas pequeñas (#519)', () => {
	test('el img no fija 32 mm de alto: es cuadrado y se encoge al contenedor y a la hoja', () => {
		const tag = render_qr_img_tag('data:image/png;base64,AAAA');
		expect(tag).not.toContain('height:32mm');
		expect(tag).toContain('max-width:100%');
		expect(tag).toContain('height:auto');
		expect(tag).toContain('aspect-ratio:1/1');
		expect(tag).toContain('object-fit:contain');
		expect(tag).toContain('var(--report-qr-max,32mm)');
	});

	test('área útil: 32 mm en carta, 25.4 mm en la etiqueta 2×1 sin márgenes, 23.4 con 1 mm', () => {
		expect(report_qr_max_mm({ pageSize: 'letter' })).toBe(32);
		expect(report_qr_max_mm(ETIQUETA_2X1)).toBe(25.4);
		expect(report_qr_max_mm({ ...ETIQUETA_2X1, marginTopMm: 1, marginBottomMm: 1 })).toBe(23.4);
		expect(wrap_html_for_pdf('<p>x</p>', ETIQUETA_2X1)).toContain('--report-qr-max: 25.4mm');
	});

	test('plantilla QA de Lupo (div de 14 mm + código + nombre) sale en UNA hoja 2×1 in', async () => {
		const payload = build_report_qr_payload({ _id: '665f1c0ab1e2d3c4f5a6b7c8', codigo: 'CLI-0042' }, 'Contacto');
		const qr = render_qr_img_tag(await qr_payload_to_data_url(payload));
		const html = `<div style="width:14mm;margin:0 auto">${qr}</div><div>CLI-0042</div><div>PRUEBA ALBA proveedor</div>`;
		const bytes = await html_to_pdf_bytes(html, ETIQUETA_2X1);
		const pages = Buffer.from(bytes).toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? [];
		expect(pages.length).toBe(1);
	});

	test('QR sin contenedor en la etiqueta 2×1 in: cabe en el alto útil (una hoja)', async () => {
		const payload = build_report_qr_payload({ _id: '665f1c0ab1e2d3c4f5a6b7c8', codigo: 'CLI-0042' }, 'Contacto');
		const qr = render_qr_img_tag(await qr_payload_to_data_url(payload));
		const bytes = await html_to_pdf_bytes(qr, ETIQUETA_2X1);
		const pages = Buffer.from(bytes).toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? [];
		expect(pages.length).toBe(1);
	});
});
