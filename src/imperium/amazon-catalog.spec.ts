import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PERMISOS_AMAZON, WIDGETS_AMAZON } from '@opus-perpetuus/imperium-core-kit';
import { plan_subject_menus } from './subject-menu-seed.ts';
import { subject_info_from_catalog, type CatalogSubject } from './store.ts';

function catalogo(relative: string): { count: number; subjects: CatalogSubject[] } {
	return JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8'));
}

describe('catálogo subject-canal-amazon', () => {
	const raiz = catalogo('../../../catalog.json');
	const nucleo = catalogo('../../catalog.json');
	const del_raiz = raiz.subjects.find((s) => s.slug === 'canal-amazon');
	const del_nucleo = nucleo.subjects.find((s) => s.slug === 'canal-amazon');

	test('los dos catálogos traen la misma entrada y el conteo cierra', () => {
		expect(raiz.count).toBe(raiz.subjects.length);
		expect(nucleo.count).toBe(nucleo.subjects.length);
		expect(del_raiz).toBeDefined();
		expect(del_nucleo).toEqual(del_raiz);
		expect(del_raiz).toMatchObject({
			name: 'Amazon MX',
			path: '/canal-amazon',
			kind: 'module',
			menu_ref: 'canal-amazon-menu-root',
			catalog_id: 'SUBJECT-canal-amazon',
			technical_id: 'subject-canal-amazon',
			depends_on: ['subject-canales'],
			image: 'ghcr.io/opus-perpetuus/subject-canal-amazon:0.1.0',
			repo: 'Opus-Perpetuus/imperium-subject-canal-amazon',
		});
		const extra = del_raiz as CatalogSubject & { modules?: Array<{ resource: string }> };
		expect(extra.modules?.some((mod) => mod.resource.includes('credencial'))).toBe(false);
		const columnas = (extra.modules ?? []).flatMap((mod) => (mod as { columns?: Array<{ name: string }> }).columns ?? []);
		expect(columnas.some((col) => /token|secret|_enc(?:_|$)/i.test(col.name))).toBe(false);
		const pedido = (raiz.subjects.find((s) => s.slug === 'canales') as CatalogSubject & {
			modules?: Array<{ resource: string; columns?: Array<{ name: string }> }>;
		}).modules?.find((mod) => mod.resource === 'pedido-externo');
		const nombres = pedido?.columns?.map((col) => col.name) ?? [];
		expect(nombres).toContain('facturacion');
		expect(nombres).toContain('cerrado_en');
		expect(nombres).not.toContain('direccion_enc');
	});

	test('el menú siembra cuentas y liquidaciones, con los permisos del conector', () => {
		const info = subject_info_from_catalog(del_raiz!);
		const planned = plan_subject_menus(info, []);
		expect(planned.map((row) => row.name)).toEqual(['Amazon MX', 'Cuentas Amazon', 'Liquidaciones']);
		expect(planned[0]?.icon).toBe('fa-box');
		const sujeto = del_raiz as CatalogSubject & { permissions?: unknown; widgets?: unknown };
		expect(sujeto.permissions).toEqual(PERMISOS_AMAZON);
		expect(sujeto.widgets).toEqual(WIDGETS_AMAZON);
	});
});
