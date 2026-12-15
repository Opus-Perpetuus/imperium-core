import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PERMISOS_TIENDA_PROPIA, WIDGETS_TIENDA_PROPIA } from '@opus-perpetuus/imperium-core-kit';
import { plan_subject_menus } from './subject-menu-seed.ts';
import { subject_info_from_catalog, type CatalogSubject } from './store.ts';

const MENU = ['Cuentas', 'Publicaciones', 'Reservas', 'Entregas'];

function catalogo(relative: string): { count: number; subjects: CatalogSubject[] } {
	return JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8'));
}

describe('catálogo subject-canal-tienda-propia', () => {
	const raiz = catalogo('../../../catalog.json');
	const nucleo = catalogo('../../catalog.json');
	const del_raiz = raiz.subjects.find((s) => s.slug === 'canal-tienda-propia');
	const del_nucleo = nucleo.subjects.find((s) => s.slug === 'canal-tienda-propia');

	test('los dos catálogos traen la misma entrada y el conteo cierra', () => {
		expect(raiz.count).toBe(raiz.subjects.length);
		expect(nucleo.count).toBe(nucleo.subjects.length);
		expect(del_raiz).toBeDefined();
		expect(del_nucleo).toEqual(del_raiz);
		expect(del_raiz).toMatchObject({
			name: 'Tienda propia',
			path: '/canal-tienda-propia',
			kind: 'module',
			menu_ref: 'canal-tienda-propia-menu-root',
			catalog_id: 'SUBJECT-canal-tienda-propia',
			technical_id: 'subject-canal-tienda-propia',
			depends_on: ['subject-canales', 'subject-tienda'],
			image: 'ghcr.io/opus-perpetuus/subject-canal-tienda-propia:0.1.0',
		});
		const extra = del_raiz as CatalogSubject & { modules?: Array<{ resource: string; columns?: Array<{ name: string }> }> };
		const recursos = extra.modules?.map((mod) => mod.resource) ?? [];
		expect(recursos.some((resource) => resource.includes('credencial'))).toBe(false);
		const columnas = (extra.modules ?? []).flatMap((mod) => mod.columns?.map((col) => col.name) ?? []);
		expect(columnas.some((name) => /token|secret|direccion_enc/i.test(name))).toBe(false);
	});

	test('el menú siembra la raíz y las pantallas, con los permisos del conector', () => {
		const info = subject_info_from_catalog(del_raiz!);
		const planned = plan_subject_menus(info, []);
		expect(planned.map((row) => row.name)).toEqual(['Tienda propia', ...MENU]);
		expect(planned[0]?.icon).toBe('fa-bag-shopping');
		const sujeto = del_raiz as CatalogSubject & { permissions?: unknown; widgets?: unknown };
		expect(sujeto.permissions).toEqual(PERMISOS_TIENDA_PROPIA);
		expect(sujeto.widgets).toEqual(WIDGETS_TIENDA_PROPIA);
	});
});
