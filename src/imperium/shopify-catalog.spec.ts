import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PERMISOS_SHOPIFY, WIDGETS_SHOPIFY } from '@opus-perpetuus/imperium-core-kit';
import { plan_subject_menus } from './subject-menu-seed.ts';
import { subject_info_from_catalog, type CatalogSubject } from './store.ts';

const MENU = ['Credenciales', 'Ubicaciones', 'Variantes', 'Bandeja de eventos', 'Importaciones'];
const SECRETOS = ['access_token', 'access_token_enc', 'refresh_token', 'refresh_token_enc', 'client_secret', 'client_id', 'code_verifier', 'code_verifier_enc'];

function catalogo(relative: string): { count: number; subjects: CatalogSubject[] } {
	return JSON.parse(readFileSync(join(import.meta.dir, relative), 'utf8'));
}

describe('catálogo subject-canal-shopify', () => {
	const raiz = catalogo('../../../catalog.json');
	const nucleo = catalogo('../../catalog.json');
	const del_raiz = raiz.subjects.find((s) => s.slug === 'canal-shopify');
	const del_nucleo = nucleo.subjects.find((s) => s.slug === 'canal-shopify');

	test('los dos catálogos traen la misma entrada y el conteo cierra', () => {
		expect(raiz.count).toBe(raiz.subjects.length);
		expect(nucleo.count).toBe(nucleo.subjects.length);
		expect(del_raiz).toBeDefined();
		expect(del_nucleo).toEqual(del_raiz);
		expect(del_raiz).toMatchObject({
			name: 'Shopify',
			path: '/canal-shopify',
			kind: 'module',
			menu_ref: 'canal-shopify-menu-root',
			catalog_id: 'SUBJECT-canal-shopify',
			technical_id: 'subject-canal-shopify',
			depends_on: ['subject-canales'],
			image: 'ghcr.io/opus-perpetuus/subject-canal-shopify:0.1.0',
		});
		const extra = del_raiz as CatalogSubject & { modules?: Array<{ resource: string; columns?: Array<{ name: string }> }> };
		const columnas = (extra.modules ?? []).flatMap((mod) => (mod.columns ?? []).map((col) => col.name));
		for (const secreto of SECRETOS) expect(columnas).not.toContain(secreto);
		expect(extra.modules?.map((mod) => mod.resource)).toEqual([
			'shopify-credencial',
			'shopify-ubicacion',
			'shopify-variante',
			'shopify-evento',
			'shopify-masivo',
		]);
	});

	test('el menú siembra la raíz y las pantallas, con los permisos del conector', () => {
		const info = subject_info_from_catalog(del_raiz!);
		const planned = plan_subject_menus(info, []);
		expect(planned.map((row) => row.name)).toEqual(['Shopify', ...MENU]);
		expect(planned[0]?.icon).toBe('bag');
		const sujeto = del_raiz as CatalogSubject & { permissions?: unknown; widgets?: unknown };
		expect(sujeto.permissions).toEqual(PERMISOS_SHOPIFY);
		expect(sujeto.widgets).toEqual(WIDGETS_SHOPIFY);
	});
});
