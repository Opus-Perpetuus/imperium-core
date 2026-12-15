import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PERMISOS_CANALES, WIDGETS_CANALES } from '@opus-perpetuus/imperium-core-kit';
import { plan_subject_menus } from './subject-menu-seed.ts';
import { subject_info_from_catalog, type CatalogSubject } from './store.ts';

const MENU = [
	'Cuentas',
	'Publicaciones',
	'Pedidos externos',
	'Reglas de reparto',
	'Bandeja de eventos',
	'Trabajos de salida',
	'Bitácora',
];

function catalogo(relative: string): { count: number; subjects: CatalogSubject[] } {
	return JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8'));
}

describe('catálogo subject-canales', () => {
	const raiz = catalogo('../../../catalog.json');
	const nucleo = catalogo('../../catalog.json');
	const del_raiz = raiz.subjects.find((s) => s.slug === 'canales');
	const del_nucleo = nucleo.subjects.find((s) => s.slug === 'canales');

	test('los dos catálogos traen la misma entrada y el conteo cierra', () => {
		expect(raiz.count).toBe(raiz.subjects.length);
		expect(nucleo.count).toBe(nucleo.subjects.length);
		expect(del_raiz).toBeDefined();
		expect(del_nucleo).toEqual(del_raiz);
		expect(del_raiz).toMatchObject({
			name: 'Canales de venta',
			path: '/canales',
			kind: 'module',
			menu_ref: 'canales-menu-root',
			catalog_id: 'SUBJECT-canales',
			technical_id: 'subject-canales',
			depends_on: ['subject-almacen', 'subject-ventas', 'subject-facturacion-electronica'],
			image: 'ghcr.io/opus-perpetuus/subject-canales:0.1.0',
		});
		const extra = del_raiz as CatalogSubject & { depends_optional?: string[]; modules?: Array<{ resource: string }> };
		expect(extra.depends_optional).toEqual(['subject-logistica']);
		expect(extra.modules?.some((mod) => mod.resource.includes('credencial'))).toBe(false);
	});

	test('el menú siembra la raíz y las siete pantallas, con los permisos del hub', () => {
		const info = subject_info_from_catalog(del_raiz!);
		const planned = plan_subject_menus(info, []);
		expect(planned.map((row) => row.name)).toEqual(['Canales de venta', ...MENU]);
		expect(planned[0]?.icon).toBe('fa-shop');
		const sujeto = del_raiz as CatalogSubject & { permissions?: unknown; widgets?: unknown };
		expect(sujeto.permissions).toEqual(PERMISOS_CANALES);
		expect(sujeto.widgets).toEqual(WIDGETS_CANALES);
	});
});
