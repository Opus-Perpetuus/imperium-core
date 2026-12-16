import { describe, expect, test } from 'bun:test';
import { coronium_icon_catalog, search_coronium_icons, to_coronium_icon } from './coronium-icons.ts';
import { default_state_icon, state_icon_or_default } from './state-icons.ts';
import { is_coronium_icon_name } from '@opus-perpetuus/imperium-core-kit';

describe('#501 núcleo en Coronium', () => {
	test('los datos viejos «fas fa-x» se resuelven por alias, sin migrar datos', () => {
		expect(to_coronium_icon('fas fa-circle-check')).toBe('check-circle');
		expect(to_coronium_icon('fa-solid fa-user')).toBe('person');
		expect(to_coronium_icon('fa-cog')).toBe(to_coronium_icon('fas fa-gear'));
		expect(to_coronium_icon('person')).toBe('person');
		expect(to_coronium_icon('')).toBe('');
		expect(to_coronium_icon(null)).toBe('');
		expect(to_coronium_icon('algo-desconocido')).toBe('algo-desconocido');
	});

	test('los íconos por defecto de estatus son nombres Coronium reales', () => {
		const probes: Array<[string, string?]> = [
			['borrador'], ['cancelado'], ['por_surtir'], ['surtiendo'], ['surtido'], ['enviado'], ['entregado'],
			['facturado'], ['pagado'], ['parcial'], ['confirmado'], ['pendiente'], ['en_proceso'], ['bloqueado'],
			['convertido'], ['xyz', 'success'], ['xyz', 'warning'], ['xyz', 'danger'], ['xyz', 'info'],
			['xyz', 'primary'], ['xyz', 'notice'], ['xyz', 'black'], ['xyz', 'secondary'], ['', ''],
		];
		for (const [value, type] of probes) {
			const icon = default_state_icon(value, type);
			expect(is_coronium_icon_name(icon)).toBe(true);
			expect(icon).not.toContain('fa-');
		}
	});

	test('un ícono configurado con clase FA vieja sale como Coronium; uno desconocido se respeta', () => {
		expect(state_icon_or_default('fas fa-star', 'cancelado')).toBe(to_coronium_icon('fas fa-star'));
		expect(state_icon_or_default('fas fa-star', 'cancelado')).not.toContain('fa-');
		expect(state_icon_or_default('', 'cancelado')).toBe('ban');
		expect(state_icon_or_default('mi-icono-propio', 'x')).toBe('mi-icono-propio');
	});
});

describe('catálogo Coronium con búsqueda en español', () => {
	test('cada entrada es un nombre Coronium válido y todo el set está', () => {
		const cat = coronium_icon_catalog();
		expect(cat.length).toBeGreaterThan(1000);
		expect(cat.every((e) => is_coronium_icon_name(e.icon) && e.icon === e.slug)).toBe(true);
	});

	test('se busca en español, con y sin acento', () => {
		const slugs = (q: string) => search_coronium_icons(q, 200).map((e) => e.slug);
		expect(slugs('casa').some((s) => s.startsWith('house'))).toBe(true);
		expect(slugs('configuración').some((s) => s.startsWith('gear'))).toBe(true);
		expect(slugs('configuracion')).toEqual(slugs('configuración'));
		expect(slugs('camión').length + slugs('camion').length).toBeGreaterThan(0);
		expect(slugs('calendario').some((s) => s.includes('calendar'))).toBe(true);
	});

	test('también por el nombre FA que ya conocen (carrito de compras) y por el nombre inglés; el exacto va primero', () => {
		expect(search_coronium_icons('cart', 5)[0]?.slug).toBe('cart');
		expect(search_coronium_icons('fa-user').length + search_coronium_icons('user').length).toBeGreaterThan(0);
		expect(search_coronium_icons('zzzzqqq')).toEqual([]);
		expect(search_coronium_icons('', 7).length).toBe(7);
	});
});
