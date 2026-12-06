import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { interpolate_report_list } from './reports-flow.ts';

// #394: la «Lista de registros» del diseñador con «Desplegar partidas»: cada
// pedido muestra todas sus partidas y el total de partidas cuadra con el suyo.
const BLOCKS = `${import.meta.dir}/../../../../frontend/src/app/components/reports/report-designer/report-designer-blocks.ts`;
const hay_front = existsSync(BLOCKS);
const { generate_list_template } = hay_front ? await import(BLOCKS) : { generate_list_template: null };

const f = (field_name: string, field_type = 'String', extra = {}) => ({
	field_name,
	field_type,
	is_reference: false,
	reference_model: null,
	is_array: false,
	related_fields: [],
	...extra,
});
const ARTICULOS = f('articulos', 'Array', {
	is_array: true,
	related_fields: [
		{ field_name: 'product', field_type: 'ObjectId' },
		{ field_name: 'cantidad', field_type: 'Number' },
		{ field_name: 'importe', field_type: 'Number' },
	],
});
const CAMPOS = [f('folio'), f('total', 'Number'), ARTICULOS];
const PEDIDOS = [
	{ folio: 'P-1', total: 350, articulos: [
		{ product: { name: 'Uno' }, cantidad: 2, importe: 200 },
		{ product: { name: 'Dos' }, cantidad: 1, importe: 150 },
	] },
	{ folio: 'P-2', total: 90, articulos: Array.from({ length: 30 }, (_, i) => ({ product: { name: `Art ${i + 1}` }, cantidad: 1, importe: 3 })) },
	{ folio: 'P-3', total: 0, articulos: [] },
];

describe('lista de pedidos con partidas desplegadas (#394)', () => {
	test.skipIf(!hay_front)('cada pedido lleva todas sus partidas y su total cuadra', async () => {
		const html: string = await interpolate_report_list(
			generate_list_template('Pedidos', CAMPOS, ARTICULOS),
			PEDIDOS,
			'Ana',
			new Date(2026, 11, 4),
			{},
		);
		const subtablas = html.split('report-partidas mb-1').slice(1);
		expect(subtablas).toHaveLength(2);
		expect(subtablas[0]).toContain('Uno');
		expect(subtablas[0]).toContain('Dos');
		expect(subtablas[0]).not.toContain('Art 1<');
		// Las 30 partidas del segundo pedido, completas.
		expect((subtablas[1]!.match(/Art \d+</g) ?? []).length).toBe(30);
		const montos = (s: string) => [...s.matchAll(/<th class="text-end">([^<]+)<\/th>/g)].map((m) => m[1]!.trim());
		const [suma1, total1] = montos(subtablas[0]!);
		expect(suma1).toBe(total1);
		const [suma2, total2] = montos(subtablas[1]!);
		expect(suma2).toBe(total2);
		expect(html).toContain('Sin articulos');
	});
});
