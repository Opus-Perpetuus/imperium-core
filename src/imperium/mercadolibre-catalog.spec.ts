import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PERMISOS_MERCADOLIBRE, WIDGETS_MERCADOLIBRE } from '@opus-perpetuus/imperium-core-kit';
import { plan_subject_menus } from './subject-menu-seed.ts';
import { subject_info_from_catalog, type CatalogSubject } from './store.ts';

function catalogo(relative: string): { count: number; subjects: CatalogSubject[] } {
	return JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8'));
}

describe('catálogo subject-canal-mercadolibre', () => {
	const raiz = catalogo('../../../catalog.json');
	const nucleo = catalogo('../../catalog.json');
	const del_raiz = raiz.subjects.find((s) => s.slug === 'canal-mercadolibre');
	const del_nucleo = nucleo.subjects.find((s) => s.slug === 'canal-mercadolibre');

	test('los dos catálogos traen la misma app y el conteo cierra', () => {
		expect(raiz.count).toBe(raiz.subjects.length);
		expect(nucleo.count).toBe(nucleo.subjects.length);
		expect(del_raiz).toBeDefined();
		expect(del_nucleo).toEqual(del_raiz);
		expect(del_raiz).toMatchObject({
			name: 'Mercado Libre',
			path: '/canal-mercadolibre',
			kind: 'module',
			menu_ref: 'canal-mercadolibre-menu-root',
			catalog_id: 'SUBJECT-canal-mercadolibre',
			technical_id: 'subject-canal-mercadolibre',
			depends_on: ['subject-canales'],
			image: 'ghcr.io/opus-perpetuus/subject-canal-mercadolibre:0.1.0',
		});
		const crudo = JSON.stringify(del_raiz);
		expect(crudo.includes('client_secret')).toBe(false);
		expect(crudo.includes('access_token')).toBe(false);
		expect(crudo.includes('refresh_token')).toBe(false);
		const extra = del_raiz as CatalogSubject & { modules?: Array<{ resource: string }> };
		expect(extra.modules?.some((mod) => mod.resource.includes('credencial'))).toBe(false);
	});

	test('el menú siembra la raíz y las pantallas del conector', () => {
		const info = subject_info_from_catalog(del_raiz!);
		const planned = plan_subject_menus(info, []);
		expect(planned.map((row) => row.name)).toEqual([
			'Mercado Libre',
			'Cuentas',
			'Publicaciones',
			'Preguntas y mensajes',
			'Reclamos y devoluciones',
		]);
		expect(planned[0]?.icon).toBe('bag');
		const sujeto = del_raiz as CatalogSubject & { permissions?: unknown; widgets?: unknown };
		expect(sujeto.permissions).toEqual(PERMISOS_MERCADOLIBRE);
		expect(sujeto.widgets).toEqual(WIDGETS_MERCADOLIBRE);
	});
});
