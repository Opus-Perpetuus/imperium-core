/**
 * Coronium — componente de logo (logos de apps). Ticket #501.
 *
 *   <coronium-logo app="almacen" contenedor size="lg" label="Almacén"></coronium-logo>
 *   <coronium-logo app="almacen" variant="sin-contenedor"></coronium-logo>
 *   <coronium-logo app="imperium" contenedor></coronium-logo>   (corona de Imperium)
 *   <coronium-logo app="codice-progressio" contenedor></coronium-logo>   (logo de Codice Progressio)
 *
 * Contrato: `app` es el slug de la app (o `subject:<slug>`); variante
 * `con-contenedor` (atributo `contenedor` o `variant="con-contenedor"`, área viva
 * 10–54) o `sin-contenedor` (por omisión, 6–58). Los dibujos viven en
 * coronium-logo-glyphs.json (los hace el trabajo de logos v4); aquí solo el
 * contrato. Degradado de 3 paradas con tokens de tema, como la corona.
 */

import glyphs_json from '../coronium-logo-glyphs.json';
import { SUBJECT_SLUGS } from '../subject-logos.js';
import { CORONIUM_SIZES, type CoroniumIconSize, type HTMLElementLike } from './coronium-icon.js';

export type CoroniumLogoVariant = 'con-contenedor' | 'sin-contenedor';

const GLYPHS = glyphs_json as { con_contenedor: Record<string, string>; sin_contenedor: Record<string, string> };

export const CORONIUM_LOGO_APPS = SUBJECT_SLUGS;

/**
 * Marcas que no son apps del catálogo pero usan el mismo componente:
 * `imperium` es la corona azul oficial (la de instaladores y apps), ajustada a la
 * retícula sin cambiar su silueta. También existe como `<coronium-icon name="imperium">`.
 * La genera scripts/icons/coronium-build.ts desde frontend/src/assets/images/IMPERIUMsic_crown_logo.svg.
 * `codice-progressio` es el logo oficial de Codice Progressio (ICON_PATH del
 * componente codice-progressio-logo), igual: misma silueta, solo escala y encuadre;
 * también `<coronium-icon name="codice-progressio">`.
 */
export const CORONIUM_LOGO_MARCAS = ['imperium', 'codice-progressio'] as const;

export function coronium_logo_slug(ref: string): string | null {
	const slug = ref.startsWith('subject:') ? ref.slice('subject:'.length) : ref;
	return /^[a-z][a-z0-9-]*$/.test(slug) ? slug : null;
}

export function has_coronium_logo(ref: string, variant: CoroniumLogoVariant = 'sin-contenedor'): boolean {
	const slug = coronium_logo_slug(ref);
	if (!slug) return false;
	return Boolean((variant === 'con-contenedor' ? GLYPHS.con_contenedor : GLYPHS.sin_contenedor)[slug]);
}

let instance = 0;

function dim(size: CoroniumIconSize | null | undefined): string {
	if (size === null || size === undefined || size === '') return '1em';
	if (typeof size === 'number') return `${size}px`;
	if (size in CORONIUM_SIZES) return `${CORONIUM_SIZES[size as keyof typeof CORONIUM_SIZES]}px`;
	if (/^\d+(\.\d+)?$/.test(size)) return `${size}px`;
	if (/^\d+(\.\d+)?(px|em|rem|%)$/.test(size)) return size;
	return '1em';
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface CoroniumLogoOptions {
	variant?: CoroniumLogoVariant;
	size?: CoroniumIconSize | null;
	label?: string | null;
}

/** SVG del logo; app sin dibujo → inicial sobre la misma retícula (marca `data-coronium-missing`). */
export function coronium_logo_svg(ref: string, opts: CoroniumLogoOptions = {}): string {
	const variant = opts.variant ?? 'sin-contenedor';
	const slug = coronium_logo_slug(ref) ?? 'x';
	const table = variant === 'con-contenedor' ? GLYPHS.con_contenedor : GLYPHS.sin_contenedor;
	const glyph = table[slug];
	const inner =
		glyph ??
		`<text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-size="28" font-weight="700">${esc((slug[0] ?? '?').toUpperCase())}</text>`;
	const id = `coronium-logo-grad-${slug}-${++instance}`;
	const d = dim(opts.size);
	const label = opts.label?.trim();
	const a11y = label ? `role="img" aria-label="${esc(label)}"` : 'aria-hidden="true" focusable="false"';
	const missing = glyph ? '' : ` data-coronium-missing="${esc(slug)}"`;
	return (
		`<svg xmlns="http://www.w3.org/2000/svg" class="coronium-logo" viewBox="0 0 64 64" width="${d}" height="${d}" ${a11y} data-app="${esc(slug)}" data-variant="${variant}"${missing}>` +
		(label ? `<title>${esc(label)}</title>` : '') +
		`<defs><linearGradient id="${id}" x1="32" y1="4" x2="32" y2="60" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="var(--imperium-primary)"/><stop offset="0.45" stop-color="color-mix(in srgb, var(--imperium-primary) 55%, var(--imperium-primary-alt))"/><stop offset="1" stop-color="var(--imperium-primary-alt)"/></linearGradient></defs>` +
		`<g fill="url(#${id})" fill-rule="evenodd">${inner}</g></svg>`
	);
}

/** Registra `<coronium-logo>` (idempotente). */
export function define_coronium_logo_element(tag = 'coronium-logo'): boolean {
	const g = globalThis as {
		customElements?: { get(n: string): unknown; define(n: string, c: unknown): void };
		HTMLElement?: new () => object;
	};
	if (!g.customElements || !g.HTMLElement) return false;
	if (g.customElements.get(tag)) return true;
	const Base = g.HTMLElement as unknown as { new (): HTMLElementLike };
	class CoroniumLogoElement extends Base {
		static get observedAttributes() {
			return ['app', 'variant', 'contenedor', 'size', 'label'];
		}
		connectedCallback() {
			this.render();
		}
		attributeChangedCallback() {
			if (this.isConnected) this.render();
		}
		render() {
			const v = this.getAttribute('variant');
			const variant: CoroniumLogoVariant =
				v === 'con-contenedor' || (v === null && this.hasAttribute('contenedor')) ? 'con-contenedor' : 'sin-contenedor';
			this.innerHTML = coronium_logo_svg(this.getAttribute('app') ?? '', {
				variant,
				size: this.getAttribute('size'),
				label: this.getAttribute('label'),
			});
		}
	}
	g.customElements.define(tag, CoroniumLogoElement);
	return true;
}
