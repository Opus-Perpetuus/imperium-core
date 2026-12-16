import { describe, expect, test } from 'bun:test';
import { PNG } from 'pngjs';
import { create } from 'qrcode';
import {
	REPORT_QR_QUIET_ZONE_MODULES,
	build_report_qr_payload,
	clear_qr_cache,
	qr_data_url_cached,
	qr_payload_to_data_url,
} from './report-qr.ts';

/** PNG del data URL → ¿es oscuro el pixel (x, y)? */
function decode(data_url: string) {
	const png = PNG.sync.read(Buffer.from(data_url.split('base64,')[1]!, 'base64'));
	const dark = (x: number, y: number) => {
		const i = (y * png.width + x) * 4;
		return png.data[i]! < 128;
	};
	return { png, dark };
}

/** Primer pixel oscuro desde cada borde (en la diagonal y en los ejes). */
function first_dark_offset(dark: (x: number, y: number) => boolean, size: number): number {
	for (let d = 0; d < size; d++) {
		for (let k = 0; k < size; k++) {
			if (dark(d, k) || dark(k, d) || dark(size - 1 - d, k) || dark(k, size - 1 - d)) return d;
		}
	}
	return size;
}

describe('QR de plantillas: zona blanca de 4 módulos (TSC «Etiqueta QR contacto»)', () => {
	const payload = build_report_qr_payload({ _id: '665f1c0ab1e2d3c4f5a6b7c8', codigo: 'CLI-0042' }, 'Contacto');

	test('el PNG deja 4 módulos blancos por lado antes del primer módulo negro', async () => {
		const { png, dark } = decode(await qr_payload_to_data_url(payload));
		expect(png.width).toBe(png.height);
		const modules = create(payload, { errorCorrectionLevel: 'M' }).modules.size;
		const total = modules + 2 * REPORT_QR_QUIET_ZONE_MODULES;
		const px_per_module = png.width / total;
		const blank = first_dark_offset(dark, png.width);
		// Sin margen (margin: 0) el primer negro está en el pixel 0.
		expect(blank).toBeGreaterThanOrEqual(Math.floor(REPORT_QR_QUIET_ZONE_MODULES * px_per_module) - 1);
		expect(REPORT_QR_QUIET_ZONE_MODULES).toBe(4);
	});

	test('la caché / hilos dan el mismo PNG con margen', async () => {
		clear_qr_cache();
		expect(await qr_data_url_cached(payload)).toBe(await qr_payload_to_data_url(payload));
	});
});
