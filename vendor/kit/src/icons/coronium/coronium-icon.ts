/**
 * Coronium — componente de ícono (set general de interfaz). Ticket #501.
 *
 *   <coronium-icon name="cart" size="md" label="Carrito"></coronium-icon>
 *
 * - `name`: nombre Coronium (`cart`), con prefijo `ci-`, nombre NOX del kit
 *   (`close`, `edit`, … ver NOX_ICON_NAMES) o clase vieja de Font Awesome
 *   guardada en datos (`fas fa-cart-shopping`, `fa-solid fa-user`,
 *   `fa-check-circle`): se resuelve con la tabla de equivalencias, sin migrar datos.
 * - `size`: `xs` 12 · `sm` 16 · `md` 20 · `lg` 24 · `xl` 32 · número (px) ·
 *   cualquier longitud CSS. Sin `size` mide `1em` (hereda el tamaño del texto,
 *   como la clase `fa`).
 * - `label`: con texto es `role="img"` + `<title>`; sin texto es decorativo
 *   (`aria-hidden`).
 * - Color: `fill="currentColor"` (hereda el color del texto).
 * - Dibujo: `<use href="#ci-NAME">` contra el sprite Coronium montado una vez en
 *   el documento (`mount_coronium_sprite` / `load_coronium_sprite`), o contra un
 *   sprite externo (`set_coronium_sprite_url`).
 *
 * Sin DOM a nivel de módulo: las funciones puras sirven en SSR/bun; el custom
 * element solo se define al llamar a `define_coronium_icon_element()`.
 */

import fa_map from './generated/fa-map.json';
import icons_json from './generated/coronium-icons.json';
import {
	CORONIUM_FALLBACK_ICON,
	CORONIUM_ICON_NAMES,
	type CoroniumIconName,
} from './generated/coronium-icon-names.js';
import { NOX_ICON_NAMES, type NoxIconName } from '../icon-names.js';

export {
	CORONIUM_CORE_ICON_NAMES,
	CORONIUM_FALLBACK_ICON,
	CORONIUM_ICON_NAMES,
	type CoroniumIconName,
} from './generated/coronium-icon-names.js';

const NAMES: ReadonlySet<string> = new Set(CORONIUM_ICON_NAMES);
const FA = fa_map as { e: Record<string, string>; a: Record<string, string> };

/** Nombres NOX del kit (sin `brand:`) → nombre Coronium. Compatibilidad con NOX_ICON_NAMES. */
export const NOX_TO_CORONIUM = (icons_json as { nox: Record<string, string> }).nox as Readonly<
	Record<Exclude<NoxIconName, `brand:${string}`>, CoroniumIconName>
>;

/** Términos de búsqueda (EN/ES) por ícono Coronium, para catálogos y selectores. */
export const CORONIUM_ICON_INFO = (icons_json as { iconos: Record<string, { en: string[]; es: string[] }> }).iconos;

/** Nombre Coronium → nombres Font Awesome canónicos que resuelven a él (para sumar sus términos de búsqueda). */
export function coronium_fa_names(): Readonly<Record<string, readonly string[]>> {
	const out: Record<string, string[]> = {};
	for (const [fa, target] of Object.entries(FA.e)) (out[target] ??= []).push(fa);
	return out;
}

export const CORONIUM_SIZES = { xs: 12, sm: 16, md: 20, lg: 24, xl: 32 } as const;
export type CoroniumIconSize = keyof typeof CORONIUM_SIZES | number | string;

export function is_coronium_icon_name(name: string): name is CoroniumIconName {
	return NAMES.has(name);
}

const FA_STYLE = /^(fa|fas|far|fal|fat|fad|fab|fass|fasr|fa-(solid|regular|light|thin|duotone|brands|sharp|sharp-duotone|classic))$/;
const FA_MODIFIER =
	/^fa-(fw|spin|spin-pulse|spin-reverse|pulse|beat|beat-fade|bounce|fade|flip|shake|border|inverse|li|ul|stack|stack-1x|stack-2x|pull-left|pull-right|pull-start|pull-end|rotate-90|rotate-180|rotate-270|rotate-by|flip-horizontal|flip-vertical|flip-both|width-auto|xs|sm|lg|xl|2xs|2xl|[1-9]x|10x)$/;

/** Nombre FA canónico (7.x) desde una clase o nombre FA; null si no es FA conocido. */
export function fa_canonical_name(ref: string): string | null {
	const tokens = ref.trim().split(/\s+/).filter(Boolean);
	for (const t of tokens) {
		if (FA_STYLE.test(t) || FA_MODIFIER.test(t)) continue;
		const n = t.startsWith('fa-') ? t.slice(3) : t;
		if (FA.e[n] !== undefined) return n;
		const alias = FA.a[n];
		if (alias) return alias;
	}
	return null;
}

/**
 * Cualquier referencia → nombre Coronium, o null si no se conoce.
 * Orden: `ci-x`/nombre Coronium → nombre NOX → clase/nombre Font Awesome (alias incluidos).
 */
export function resolve_coronium_icon(ref: string | null | undefined): CoroniumIconName | null {
	if (!ref) return null;
	const raw = ref.trim();
	if (!raw) return null;
	const plain = raw.startsWith('ci-') ? raw.slice(3) : raw;
	const looks_fa = /(^|\s)fa-/.test(raw) || /\s/.test(raw);
	if (!looks_fa) {
		if (NAMES.has(plain)) return plain as CoroniumIconName;
		const nox = (NOX_TO_CORONIUM as Record<string, string>)[plain];
		if (nox) return nox as CoroniumIconName;
	}
	const fa = fa_canonical_name(raw);
	if (fa) {
		const target = FA.e[fa];
		if (target && NAMES.has(target)) return target as CoroniumIconName;
	}
	return null;
}

let sprite_url = '';

/** Sprite externo (p. ej. `/assets/coronium/coronium-sprite-core.svg`); vacío = sprite montado en el documento. */
export function set_coronium_sprite_url(url: string): void {
	sprite_url = url;
}

export function coronium_icon_href(name: CoroniumIconName): string {
	return `${sprite_url}#ci-${name}`;
}

function css_size(size: CoroniumIconSize | null | undefined): string {
	if (size === null || size === undefined || size === '') return '1em';
	if (typeof size === 'number') return `${size}px`;
	if (size in CORONIUM_SIZES) return `${CORONIUM_SIZES[size as keyof typeof CORONIUM_SIZES]}px`;
	if (/^\d+(\.\d+)?$/.test(size)) return `${size}px`;
	if (/^\d+(\.\d+)?(px|em|rem|%|vh|vw|ch|ex)$/.test(size)) return size;
	if (/^[1-9]x$/.test(size)) return `${parseInt(size, 10)}em`;
	return '1em';
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface CoroniumIconOptions {
	size?: CoroniumIconSize | null;
	label?: string | null;
	/** clase extra para el `<svg>` */
	class_name?: string;
	spin?: boolean;
}

/**
 * Marcado del ícono (`<svg><use/></svg>`). Una referencia desconocida dibuja
 * el ícono de respaldo y marca `data-coronium-missing` para encontrarla.
 */
export function coronium_icon_svg(ref: string, opts: CoroniumIconOptions = {}): string {
	const name = resolve_coronium_icon(ref);
	const use = name ?? CORONIUM_FALLBACK_ICON;
	const dim = css_size(opts.size);
	const label = opts.label?.trim();
	const cls = ['coronium-icon', opts.spin ? 'ci-spin' : '', opts.class_name ?? ''].filter(Boolean).join(' ');
	const a11y = label ? `role="img" aria-label="${esc(label)}"` : 'aria-hidden="true" focusable="false"';
	const missing = name ? '' : ` data-coronium-missing="${esc(ref)}"`;
	const title = label ? `<title>${esc(label)}</title>` : '';
	return `<svg xmlns="http://www.w3.org/2000/svg" class="${esc(cls)}" viewBox="0 0 64 64" width="${dim}" height="${dim}" fill="currentColor" ${a11y} data-ci="${use}"${missing}>${title}<use href="${coronium_icon_href(use)}"/></svg>`;
}

/** CSS mínimo del componente (alineado al texto como `fa`, giro para `spin`). */
export const CORONIUM_ICON_CSS =
	'coronium-icon{display:inline-flex;line-height:1;vertical-align:-0.125em}' +
	'coronium-icon>svg,.coronium-icon{display:inline-block;flex:none;overflow:visible}' +
	'.ci-spin{animation:ci-spin 1s linear infinite}' +
	'@keyframes ci-spin{to{transform:rotate(360deg)}}' +
	'@media (prefers-reduced-motion:reduce){.ci-spin{animation-duration:3s}}';

const SPRITE_ID = 'coronium-sprite';

interface DocLike {
	getElementById(id: string): unknown;
	createElement(tag: string): { id: string; innerHTML: string; setAttribute(k: string, v: string): void; style?: unknown };
	body: { prepend(node: unknown): void } | null;
	head?: { append(node: unknown): void } | null;
}

/** Monta el sprite (texto de coronium-sprite*.svg) una sola vez en el documento. */
export function mount_coronium_sprite(svg_text: string, doc: DocLike | undefined = (globalThis as { document?: DocLike }).document): boolean {
	if (!doc?.body || doc.getElementById(SPRITE_ID)) return false;
	const host = doc.createElement('div');
	host.id = SPRITE_ID;
	host.setAttribute('aria-hidden', 'true');
	host.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden');
	host.innerHTML = svg_text;
	doc.body.prepend(host);
	if (doc.head && !doc.getElementById(`${SPRITE_ID}-css`)) {
		const style = doc.createElement('style');
		style.id = `${SPRITE_ID}-css`;
		style.innerHTML = CORONIUM_ICON_CSS;
		doc.head.append(style);
	}
	return true;
}

/** Descarga y monta el sprite (`fetch`). Devuelve false si ya estaba o no hay documento. */
export async function load_coronium_sprite(url: string): Promise<boolean> {
	const doc = (globalThis as { document?: DocLike }).document;
	if (!doc?.body || doc.getElementById(SPRITE_ID)) return false;
	const f = (globalThis as { fetch?: (u: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }> }).fetch;
	if (!f) return false;
	const res = await f(url);
	if (!res.ok) throw new Error(`coronium: no se pudo cargar el sprite (${res.status})`);
	return mount_coronium_sprite(await res.text(), doc);
}

/** Registra `<coronium-icon>` (idempotente). Sin `customElements` (SSR) no hace nada. */
export function define_coronium_icon_element(tag = 'coronium-icon'): boolean {
	const g = globalThis as {
		customElements?: { get(n: string): unknown; define(n: string, c: unknown): void };
		HTMLElement?: new () => object;
	};
	if (!g.customElements || !g.HTMLElement) return false;
	if (g.customElements.get(tag)) return true;
	const Base = g.HTMLElement as unknown as { new (): HTMLElementLike };
	class CoroniumIconElement extends Base {
		static get observedAttributes() {
			return ['name', 'size', 'label', 'spin'];
		}
		connectedCallback() {
			this.render();
		}
		attributeChangedCallback() {
			if (this.isConnected) this.render();
		}
		render() {
			const label = this.getAttribute('label');
			this.innerHTML = coronium_icon_svg(this.getAttribute('name') ?? '', {
				size: this.getAttribute('size'),
				label,
				spin: this.hasAttribute('spin'),
			});
			if (label) this.removeAttribute('aria-hidden');
		}
	}
	g.customElements.define(tag, CoroniumIconElement);
	return true;
}

/** Subconjunto de HTMLElement que usan los elementos (el kit compila sin lib DOM). */
export interface HTMLElementLike {
	innerHTML: string;
	isConnected: boolean;
	getAttribute(name: string): string | null;
	hasAttribute(name: string): boolean;
	removeAttribute(name: string): void;
}

/** Compatibilidad: cada nombre NOX (sin `brand:`) tiene su ícono Coronium. */
export function nox_icon_to_coronium(name: string): CoroniumIconName | null {
	if (!(NOX_ICON_NAMES as readonly string[]).includes(name)) return null;
	return ((NOX_TO_CORONIUM as Record<string, string>)[name] as CoroniumIconName | undefined) ?? null;
}
