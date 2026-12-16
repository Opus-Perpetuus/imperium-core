import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	CORONIUM_CORE_ICON_NAMES,
	CORONIUM_FALLBACK_ICON,
	CORONIUM_ICON_NAMES,
	NOX_TO_CORONIUM,
	coronium_icon_svg,
	define_coronium_icon_element,
	fa_canonical_name,
	is_coronium_icon_name,
	mount_coronium_sprite,
	nox_icon_to_coronium,
	resolve_coronium_icon,
	set_coronium_sprite_url,
} from './coronium-icon.js';
import { coronium_logo_svg, define_coronium_logo_element, has_coronium_logo, CORONIUM_LOGO_APPS, CORONIUM_LOGO_MARCAS } from './coronium-logo.js';
import logo_glyphs from '../coronium-logo-glyphs.json';
import { NOX_ICON_NAMES } from '../icon-names.js';
import * as kit from '../../index.js';
import * as kit_browser from '../../index.browser.js';

const GEN = join(import.meta.dir, 'generated');
const read = (f: string) => readFileSync(join(GEN, f), 'utf8');
const eq = JSON.parse(read('fa-equivalences.json')) as {
	total: number;
	usados: string[];
	usados_pendientes: string[];
	equivalencias: Record<string, string | null>;
	alias: Record<string, string>;
};

describe('coronium-icon: resolución', () => {
	test('nombres Coronium y prefijo ci-', () => {
		expect(resolve_coronium_icon('cart')).toBe('cart');
		expect(resolve_coronium_icon('ci-cart')).toBe('cart');
		expect(is_coronium_icon_name('cart')).toBe(true);
		expect(is_coronium_icon_name('fa-cart')).toBe(false);
	});

	test('compatibilidad NOX_ICON_NAMES: todo nombre NOX (sin brand:) tiene ícono', () => {
		for (const n of NOX_ICON_NAMES) {
			if (n.startsWith('brand:')) continue;
			const c = nox_icon_to_coronium(n);
			expect(c, n).not.toBeNull();
			expect(is_coronium_icon_name(c!)).toBe(true);
			expect(resolve_coronium_icon(n)).toBe(c);
		}
		expect(NOX_TO_CORONIUM.close).toBe('x');
		expect(NOX_TO_CORONIUM.edit).toBe('pencil');
	});

	test('clases FA guardadas en datos siguen resolviendo (alias v4/v5 incluidos)', () => {
		expect(resolve_coronium_icon('fas fa-check-circle')).toBe('check-circle');
		expect(resolve_coronium_icon('fa-solid fa-xmark fa-2x')).toBe('x');
		expect(resolve_coronium_icon('fa fa-home')).toBe('house');
		expect(resolve_coronium_icon('fas fa-shopping-cart')).toBe('cart');
		expect(resolve_coronium_icon('far fa-trash-can')).toBe('trash3');
		expect(resolve_coronium_icon('fa-magnifying-glass')).toBe('search');
		expect(resolve_coronium_icon('fas fa-spinner fa-spin')).toBe('arrow-repeat');
		expect(resolve_coronium_icon('fa-circle-check')).toBe('check-circle');
		expect(fa_canonical_name('fas fa-times')).toBe('xmark');
	});

	test('los 356 nombres FA usados en Imperium tienen equivalencia completa', () => {
		expect(eq.usados.length).toBeGreaterThanOrEqual(350);
		expect(eq.usados_pendientes).toEqual([]);
		for (const n of eq.usados) {
			const c = resolve_coronium_icon(`fas fa-${n}`);
			expect(c, n).not.toBeNull();
		}
	});

	test('tabla de los 4 349 nombres FA 7.3.1: cada destino existe en el set', () => {
		expect(eq.total).toBe(4349);
		expect(Object.keys(eq.equivalencias).length).toBe(4349);
		for (const [fa, t] of Object.entries(eq.equivalencias)) if (t) expect(is_coronium_icon_name(t), fa).toBe(true);
	});

	test('desconocido → null y respaldo marcado', () => {
		expect(resolve_coronium_icon('fas fa-no-existe-jamas')).toBeNull();
		expect(resolve_coronium_icon('')).toBeNull();
		expect(resolve_coronium_icon(null)).toBeNull();
		const svg = coronium_icon_svg('no-existe');
		expect(svg).toContain(`#ci-${CORONIUM_FALLBACK_ICON}`);
		expect(svg).toContain('data-coronium-missing="no-existe"');
	});
});

describe('coronium-icon: marcado', () => {
	test('sprite, currentColor, tamaño y accesibilidad', () => {
		const deco = coronium_icon_svg('cart');
		expect(deco).toContain('viewBox="0 0 64 64"');
		expect(deco).toContain('fill="currentColor"');
		expect(deco).toContain('aria-hidden="true"');
		expect(deco).toContain('<use href="#ci-cart"/>');
		expect(deco).toContain('width="1em"');
		const lab = coronium_icon_svg('cart', { size: 'lg', label: 'Carrito <de> compras' });
		expect(lab).toContain('role="img"');
		expect(lab).toContain('width="24px"');
		expect(lab).toContain('<title>Carrito &#60;de&#62; compras</title>');
		expect(coronium_icon_svg('cart', { size: 32 })).toContain('width="32px"');
		expect(coronium_icon_svg('cart', { size: '2x' })).toContain('width="2em"');
		expect(coronium_icon_svg('cart', { spin: true })).toContain('ci-spin');
	});

	test('sprite externo', () => {
		set_coronium_sprite_url('/assets/coronium/coronium-sprite-core.svg');
		expect(coronium_icon_svg('cart')).toContain('href="/assets/coronium/coronium-sprite-core.svg#ci-cart"');
		set_coronium_sprite_url('');
	});

	test('mount_coronium_sprite monta una sola vez', () => {
		const nodes: Record<string, unknown> = {};
		const doc = {
			getElementById: (id: string) => nodes[id] ?? null,
			createElement: () => {
				const el = {
					id: '',
					innerHTML: '',
					setAttribute() {},
				};
				return el;
			},
			body: { prepend: (n: { id: string }) => (nodes[n.id] = n) },
			head: { append: (n: { id: string }) => (nodes[n.id] = n) },
		};
		expect(mount_coronium_sprite('<svg></svg>', doc)).toBe(true);
		expect(mount_coronium_sprite('<svg></svg>', doc)).toBe(false);
		expect(nodes['coronium-sprite-css']).toBeTruthy();
	});

	test('custom elements: sin DOM no hace nada; con registro, renderiza', () => {
		expect(define_coronium_icon_element()).toBe(false);
		expect(define_coronium_logo_element()).toBe(false);
		const reg = new Map<string, new () => any>();
		const g = globalThis as any;
		g.customElements = { get: (n: string) => reg.get(n), define: (n: string, c: any) => reg.set(n, c) };
		g.HTMLElement = class {
			attrs = new Map<string, string>();
			innerHTML = '';
			isConnected = true;
			getAttribute(n: string) {
				return this.attrs.get(n) ?? null;
			}
			hasAttribute(n: string) {
				return this.attrs.has(n);
			}
			removeAttribute(n: string) {
				this.attrs.delete(n);
			}
		};
		try {
			expect(define_coronium_icon_element()).toBe(true);
			expect(define_coronium_logo_element()).toBe(true);
			const Icon = reg.get('coronium-icon')!;
			const el = new Icon();
			el.attrs.set('name', 'fas fa-user');
			el.attrs.set('size', 'sm');
			el.connectedCallback();
			expect(el.innerHTML).toContain('#ci-person');
			expect(el.innerHTML).toContain('width="16px"');
			const Logo = reg.get('coronium-logo')!;
			const lo = new Logo();
			lo.attrs.set('app', 'almacen');
			lo.attrs.set('contenedor', '');
			lo.connectedCallback();
			expect(lo.innerHTML).toContain('data-variant="con-contenedor"');
		} finally {
			delete g.customElements;
			delete g.HTMLElement;
		}
	});
});

describe('coronium-logo: contrato con/sin contenedor', () => {
	test('cada app del catálogo tiene las dos variantes', () => {
		for (const app of CORONIUM_LOGO_APPS) {
			expect(has_coronium_logo(app, 'con-contenedor'), app).toBe(true);
			expect(has_coronium_logo(`subject:${app}`, 'sin-contenedor'), app).toBe(true);
		}
		const con = coronium_logo_svg('almacen', { variant: 'con-contenedor', label: 'Almacén' });
		const sin = coronium_logo_svg('almacen');
		expect(con).not.toBe(sin);
		expect(con).toContain('role="img"');
		expect(sin).toContain('data-variant="sin-contenedor"');
		expect(sin).toContain('var(--imperium-primary)');
		expect(coronium_logo_svg('no-existe')).toContain('data-coronium-missing="no-existe"');
	});
});

describe('corona de Imperium (#501): coronium-logo y coronium-icon', () => {
	const official = readFileSync(join(import.meta.dir, '../../../../../frontend/src/assets/images/IMPERIUMsic_crown_logo.svg'), 'utf8');
	const official_d = /<path\b[^>]*\sd="([^"]+)"/.exec(official)![1]!;
	const pts = (d: string) => [...d.matchAll(/(-?\d*\.?\d+)[ ,](-?\d*\.?\d+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
	const box = (p: ReadonlyArray<readonly [number, number]>) => [
		Math.min(...p.map((q) => q[0])),
		Math.min(...p.map((q) => q[1])),
		Math.max(...p.map((q) => q[0])),
		Math.max(...p.map((q) => q[1])),
	];
	const glyph_d = (inner: string) => /d="([^"]+)"/.exec(inner)![1]!;
	const sprite = read('coronium-sprite.svg');
	const symbol = /<symbol id="ci-imperium" viewBox="0 0 64 64">(.*?)<\/symbol>/.exec(sprite)?.[1] ?? '';

	/** Misma silueta: cada punto es el oficial con una sola escala uniforme y traslación (tolerancia de redondeo 0.01 u). */
	const same_silhouette = (d: string, lo: number, hi: number) => {
		const src = pts(official_d);
		const out = pts(d);
		expect(out.length).toBe(src.length);
		expect((d.match(/M/g) ?? []).length).toBe((official_d.match(/M/g) ?? []).length);
		const [x0, y0, x1, y1] = box(src);
		const s = (hi - lo) / Math.max(x1! - x0!, y1! - y0!);
		const cx = (x0! + x1!) / 2, cy = (y0! + y1!) / 2;
		for (let i = 0; i < src.length; i++) {
			expect(Math.abs(out[i]![0] - (32 + (src[i]![0] - cx) * s))).toBeLessThanOrEqual(0.006);
			expect(Math.abs(out[i]![1] - (32 + (src[i]![1] - cy) * s))).toBeLessThanOrEqual(0.006);
		}
		const [a, b, c, e] = box(out);
		expect([b, e]).toEqual([lo, hi]); // lado mayor (alto) justo en el área viva, en múltiplos de 2 u
		expect(Math.abs((a! + c!) / 2 - 32)).toBeLessThanOrEqual(0.01); // centrada
		expect(a!).toBeGreaterThanOrEqual(lo);
		expect(c!).toBeLessThanOrEqual(hi);
	};

	test('coronium-logo app="imperium": las dos variantes, con la silueta oficial', () => {
		expect(CORONIUM_LOGO_MARCAS).toContain('imperium');
		expect((CORONIUM_LOGO_APPS as readonly string[]).includes('imperium')).toBe(false); // no es app del catálogo
		expect(has_coronium_logo('imperium', 'con-contenedor')).toBe(true);
		expect(has_coronium_logo('imperium', 'sin-contenedor')).toBe(true);
		same_silhouette(glyph_d(logo_glyphs.sin_contenedor.imperium), 6, 58);
		same_silhouette(glyph_d(logo_glyphs.con_contenedor.imperium), 10, 54);
		const con = coronium_logo_svg('imperium', { variant: 'con-contenedor', label: 'Imperium' });
		const sin = coronium_logo_svg('imperium');
		expect(con).toContain('data-app="imperium"');
		expect(con).toContain('data-variant="con-contenedor"');
		expect(con).toContain('<title>Imperium</title>');
		expect(sin).toContain('data-variant="sin-contenedor"');
		expect(sin).toContain('fill-rule="evenodd"'); // contraformas como en el SVG oficial
		expect(sin).not.toContain('data-coronium-missing');
		expect(sin).toContain('var(--imperium-primary)');
	});

	test('coronium-icon name="imperium": en el sprite (y en el núcleo), color del texto', () => {
		expect(is_coronium_icon_name('imperium')).toBe(true);
		expect(resolve_coronium_icon('imperium')).toBe('imperium');
		expect(resolve_coronium_icon('ci-imperium')).toBe('imperium');
		expect(CORONIUM_CORE_ICON_NAMES).toContain('imperium');
		expect(read('coronium-sprite-core.svg')).toContain('<symbol id="ci-imperium"');
		expect(symbol).toContain('fill-rule="evenodd"');
		expect(symbol).not.toMatch(/fill="|stroke|transform=|#[0-9a-fA-F]{3,6}\b/);
		same_silhouette(glyph_d(symbol), 6, 58);
		const svg = coronium_icon_svg('imperium', { size: 'lg', label: 'Imperium' });
		expect(svg).toContain('fill="currentColor"');
		expect(svg).toContain('<use href="#ci-imperium"/>');
		expect(svg).not.toContain('data-coronium-missing');
		const meta = JSON.parse(read('coronium-icons.json')).iconos.imperium;
		expect(meta.fuente).toBe('imperium:frontend/src/assets/images/IMPERIUMsic_crown_logo.svg');
		expect(read('NOTICE')).toContain('imperium ← frontend/src/assets/images/IMPERIUMsic_crown_logo.svg');
	});

	test('custom elements: <coronium-logo app="imperium"> y <coronium-icon name="imperium">', () => {
		const reg = new Map<string, new () => any>();
		const g = globalThis as any;
		g.customElements = { get: (n: string) => reg.get(n), define: (n: string, c: any) => reg.set(n, c) };
		g.HTMLElement = class {
			attrs = new Map<string, string>();
			innerHTML = '';
			isConnected = true;
			getAttribute(n: string) {
				return this.attrs.get(n) ?? null;
			}
			hasAttribute(n: string) {
				return this.attrs.has(n);
			}
			removeAttribute(n: string) {
				this.attrs.delete(n);
			}
		};
		try {
			define_coronium_icon_element();
			define_coronium_logo_element();
			const icon = new (reg.get('coronium-icon')!)();
			icon.attrs.set('name', 'imperium');
			icon.connectedCallback();
			expect(icon.innerHTML).toContain('#ci-imperium');
			for (const [attr, variant] of [['contenedor', 'con-contenedor'], ['', 'sin-contenedor']] as const) {
				const logo = new (reg.get('coronium-logo')!)();
				logo.attrs.set('app', 'imperium');
				if (attr) logo.attrs.set(attr, '');
				logo.connectedCallback();
				expect(logo.innerHTML).toContain(`data-variant="${variant}"`);
				expect(logo.innerHTML).toContain(variant === 'con-contenedor' ? logo_glyphs.con_contenedor.imperium.slice(9, 60) : logo_glyphs.sin_contenedor.imperium.slice(9, 60));
			}
			const v = new (reg.get('coronium-logo')!)();
			v.attrs.set('app', 'subject:imperium');
			v.attrs.set('variant', 'sin-contenedor');
			v.connectedCallback();
			expect(v.innerHTML).toContain('data-app="imperium"');
		} finally {
			delete g.customElements;
			delete g.HTMLElement;
		}
	});
});

describe('logo de Codice Progressio (#501): coronium-logo y coronium-icon', () => {
	const comp = readFileSync(
		join(import.meta.dir, '../../../../../frontend/src/app/components/ux/codice-progressio-logo/codice-progressio-logo.component.ts'),
		'utf8',
	);
	const rects = [...comp.matchAll(/'M(\d+) (\d+)H(\d+)V(\d+)H\d+Z'/g)].map((m) => m.slice(1, 5).map(Number) as [number, number, number, number]);
	const xs = new Set(rects.flatMap((r) => [r[0], r[2]]));
	const ys = new Set(rects.flatMap((r) => [r[1], r[3]]));
	const rect_area = rects.reduce((a, [x0, y0, x1, y1]) => a + (x1 - x0) * (y1 - y0), 0);
	const [W, H] = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
	const rings = (d: string) =>
		d
			.split('Z')
			.filter(Boolean)
			.map((r) => [...r.matchAll(/(-?\d*\.?\d+)[ ,](-?\d*\.?\d+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const));
	const glyph_d = (inner: string) => /d="([^"]+)"/.exec(inner)![1]!;
	const sprite = read('coronium-sprite.svg');
	const symbol = /<symbol id="ci-codice-progressio" viewBox="0 0 64 64">(.*?)<\/symbol>/.exec(sprite)?.[1] ?? '';

	/** Misma silueta: una sola escala uniforme + traslación lleva cada vértice a la retícula del ICON_PATH oficial, con la misma área. */
	const same_silhouette = (d: string, lo: number, hi: number) => {
		const rs = rings(d);
		expect(rs.length).toBe(6);
		const s = (hi - lo) / Math.max(W, H);
		const cx = Math.min(...xs) + W / 2;
		const cy = Math.min(...ys) + H / 2;
		let area = 0;
		for (const r of rs) {
			const src = r.map(([x, y]) => [(x - 32) / s + cx, (y - 32) / s + cy] as const);
			for (const [x, y] of src) {
				const ix = Math.round(x), iy = Math.round(y);
				expect(Math.abs(x - ix)).toBeLessThanOrEqual(0.006 / s);
				expect(Math.abs(y - iy)).toBeLessThanOrEqual(0.006 / s);
				expect(xs.has(ix)).toBe(true);
				expect(ys.has(iy)).toBe(true);
			}
			const q = src.map(([x, y]) => [Math.round(x), Math.round(y)] as const);
			for (let i = 0; i < q.length; i++) area += (q[i]![0] * q[(i + 1) % q.length]![1] - q[(i + 1) % q.length]![0] * q[i]![1]) / 2;
		}
		expect(area).toBe(rect_area);
		const all = rs.flat();
		const [a, b, c, e] = [Math.min(...all.map((p) => p[0])), Math.min(...all.map((p) => p[1])), Math.max(...all.map((p) => p[0])), Math.max(...all.map((p) => p[1]))];
		expect([b, e]).toEqual([lo, hi]);
		expect(Math.abs((a + c) / 2 - 32)).toBeLessThanOrEqual(0.01);
		expect(a).toBeGreaterThanOrEqual(lo);
		expect(c).toBeLessThanOrEqual(hi);
	};

	test('coronium-logo app="codice-progressio": las dos variantes, con la silueta oficial', () => {
		expect(rects.length).toBeGreaterThan(50);
		expect(CORONIUM_LOGO_MARCAS).toContain('codice-progressio');
		expect((CORONIUM_LOGO_APPS as readonly string[]).includes('codice-progressio')).toBe(false);
		expect(has_coronium_logo('codice-progressio', 'con-contenedor')).toBe(true);
		expect(has_coronium_logo('codice-progressio', 'sin-contenedor')).toBe(true);
		const G = logo_glyphs as { con_contenedor: Record<string, string>; sin_contenedor: Record<string, string> };
		same_silhouette(glyph_d(G.sin_contenedor['codice-progressio']!), 6, 58);
		same_silhouette(glyph_d(G.con_contenedor['codice-progressio']!), 10, 54);
		const con = coronium_logo_svg('codice-progressio', { variant: 'con-contenedor', label: 'Codice Progressio' });
		const sin = coronium_logo_svg('codice-progressio');
		expect(con).toContain('data-app="codice-progressio"');
		expect(con).toContain('data-variant="con-contenedor"');
		expect(con).toContain('<title>Codice Progressio</title>');
		expect(sin).toContain('data-variant="sin-contenedor"');
		expect(sin).toContain('fill-rule="evenodd"');
		expect(sin).not.toContain('data-coronium-missing');
	});

	test('coronium-icon name="codice-progressio": en el sprite (y en el núcleo), color del texto', () => {
		expect(is_coronium_icon_name('codice-progressio')).toBe(true);
		expect(resolve_coronium_icon('codice-progressio')).toBe('codice-progressio');
		expect(resolve_coronium_icon('ci-codice-progressio')).toBe('codice-progressio');
		expect(CORONIUM_CORE_ICON_NAMES).toContain('codice-progressio');
		expect(read('coronium-sprite-core.svg')).toContain('<symbol id="ci-codice-progressio"');
		expect(symbol).toContain('fill-rule="evenodd"');
		expect(symbol).not.toMatch(/fill="|stroke|transform=|#[0-9a-fA-F]{3,6}\b/);
		same_silhouette(glyph_d(symbol), 6, 58);
		const svg = coronium_icon_svg('codice-progressio', { size: 'lg', label: 'Codice Progressio' });
		expect(svg).toContain('fill="currentColor"');
		expect(svg).toContain('<use href="#ci-codice-progressio"/>');
		expect(svg).not.toContain('data-coronium-missing');
		const meta = JSON.parse(read('coronium-icons.json')).iconos['codice-progressio'];
		expect(meta.fuente).toBe('codice-progressio:frontend/src/app/components/ux/codice-progressio-logo/codice-progressio-logo.component.ts');
		expect(read('NOTICE')).toContain('codice-progressio ← frontend/src/app/components/ux/codice-progressio-logo/codice-progressio-logo.component.ts');
	});

	test('custom elements: <coronium-logo app="codice-progressio"> (con y sin contenedor) y <coronium-icon name="codice-progressio">', () => {
		const reg = new Map<string, new () => any>();
		const g = globalThis as any;
		g.customElements = { get: (n: string) => reg.get(n), define: (n: string, c: any) => reg.set(n, c) };
		g.HTMLElement = class {
			attrs = new Map<string, string>();
			innerHTML = '';
			isConnected = true;
			getAttribute(n: string) {
				return this.attrs.get(n) ?? null;
			}
			hasAttribute(n: string) {
				return this.attrs.has(n);
			}
			removeAttribute(n: string) {
				this.attrs.delete(n);
			}
		};
		try {
			define_coronium_icon_element();
			define_coronium_logo_element();
			const icon = new (reg.get('coronium-icon')!)();
			icon.attrs.set('name', 'codice-progressio');
			icon.connectedCallback();
			expect(icon.innerHTML).toContain('#ci-codice-progressio');
			const G = logo_glyphs as { con_contenedor: Record<string, string>; sin_contenedor: Record<string, string> };
			for (const [attr, variant] of [['contenedor', 'con-contenedor'], ['', 'sin-contenedor']] as const) {
				const logo = new (reg.get('coronium-logo')!)();
				logo.attrs.set('app', 'codice-progressio');
				if (attr) logo.attrs.set(attr, '');
				logo.connectedCallback();
				expect(logo.innerHTML).toContain(`data-variant="${variant}"`);
				const glyph = (variant === 'con-contenedor' ? G.con_contenedor : G.sin_contenedor)['codice-progressio']!;
				expect(logo.innerHTML).toContain(glyph.slice(9, 60));
			}
		} finally {
			delete g.customElements;
			delete g.HTMLElement;
		}
	});
});

describe('generado: retícula y licencias', () => {
	const sprite = read('coronium-sprite.svg');
	const core = read('coronium-sprite-core.svg');
	const symbols = [...sprite.matchAll(/<symbol id="ci-([a-z0-9-]+)" viewBox="0 0 64 64">(.*?)<\/symbol>/g)];

	test('un símbolo por nombre y núcleo completo', () => {
		expect(symbols.map((m) => m[1])).toEqual([...CORONIUM_ICON_NAMES]);
		for (const n of CORONIUM_CORE_ICON_NAMES) expect(core, n).toContain(`id="ci-${n}"`);
		expect(CORONIUM_ICON_NAMES.length).toBeGreaterThan(1000);
	});

	test('sin transform, trazos ni colores fijos; tinta dentro del límite duro 4–60', () => {
		expect(sprite).not.toMatch(/transform=|stroke|#[0-9a-fA-F]{3,6}\b|fill="(?!currentColor)/);
		const rep = JSON.parse(read('coronium-report.json')) as { iconos: Record<string, { caja: number[]; keyline: string }> };
		expect(Object.keys(rep.iconos).sort()).toEqual([...CORONIUM_ICON_NAMES].sort());
		for (const [name, r] of Object.entries(rep.iconos)) {
			expect(Math.min(r.caja[0]!, r.caja[1]!), name).toBeGreaterThanOrEqual(4);
			expect(Math.max(r.caja[2]!, r.caja[3]!), name).toBeLessThanOrEqual(60);
			expect(['cuadrado', 'circulo', 'horizontal', 'vertical']).toContain(r.keyline);
		}
	});

	test('NOTICE con la licencia de cada fuente', () => {
		const notice = read('NOTICE');
		for (const s of ['Bootstrap Icons', 'MIT', 'Tabler', 'Phosphor', 'Remix Icon License', 'Fluent', 'Carbon', 'Apache', 'Heroicons', 'Iconoir', 'Lucide']) expect(notice).toContain(s);
		expect(notice).toContain('Font Awesome no aporta');
	});

	test('el kit exporta los dos componentes (entrada normal y ./browser)', () => {
		for (const mod of [kit, kit_browser] as Array<Record<string, unknown>>) {
			expect(typeof mod.coronium_icon_svg).toBe('function');
			expect(typeof mod.coronium_logo_svg).toBe('function');
			expect(typeof mod.define_coronium_icon_element).toBe('function');
			expect(typeof mod.define_coronium_logo_element).toBe('function');
			expect(typeof mod.resolve_coronium_icon).toBe('function');
		}
	});
});
