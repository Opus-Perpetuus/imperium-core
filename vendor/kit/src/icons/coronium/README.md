# Coronium en el kit (#501)

Coronium es la única librería de íconos de Imperium. Dos componentes:

| Componente | Para qué | Archivo |
| --- | --- | --- |
| `<coronium-icon>` | set general de interfaz | `coronium-icon.ts` |
| `<coronium-logo>` | logos de apps, con o sin contenedor | `coronium-logo.ts` |

## Usar el ícono

```ts
import {
	define_coronium_icon_element,
	load_coronium_sprite,
	coronium_icon_svg,
	resolve_coronium_icon,
} from '@opus-perpetuus/imperium-core-kit/browser';

define_coronium_icon_element();                       // registra <coronium-icon>
await load_coronium_sprite('/assets/coronium/coronium-sprite-core.svg'); // o mount_coronium_sprite(texto)
```

```html
<coronium-icon name="cart"></coronium-icon>                 <!-- 1em, color del texto, decorativo -->
<coronium-icon name="trash3" size="sm" label="Borrar"></coronium-icon>
<coronium-icon [attr.name]="fila.icono"></coronium-icon>     <!-- 'fas fa-user' guardado también sirve -->
<coronium-icon name="arrow-repeat" spin></coronium-icon>
```

- `name`: nombre Coronium, `ci-…`, nombre NOX (`close`, `edit`, …) o clase FA
  vieja (`fas fa-user`, `fa-check-circle`). Desconocido → `question-square` con
  `data-coronium-missing`.
- `size`: `xs` 12 · `sm` 16 · `md` 20 · `lg` 24 · `xl` 32 · número · longitud CSS · `2x`.
- Sin DOM: `coronium_icon_svg(name, { size, label })` da el `<svg>`.
- Angular: `CUSTOM_ELEMENTS_SCHEMA` en el componente que use la etiqueta.

## Corona de Imperium (`imperium`)

La corona azul oficial (la de instaladores y apps,
`frontend/src/assets/images/IMPERIUMsic_crown_logo.svg`) existe en los dos
componentes:

```html
<coronium-logo app="imperium" contenedor></coronium-logo>                 <!-- con contenedor -->
<coronium-logo app="imperium" variant="sin-contenedor"></coronium-logo>   <!-- sin contenedor (por omisión) -->
<coronium-icon name="imperium" label="Imperium"></coronium-icon>          <!-- sprite, currentColor -->
```

- Misma silueta que el SVG oficial: solo escala uniforme y traslación a la
  retícula (alto 52 u en 6–58 para el ícono y sin contenedor; 44 u en 10–54 con
  contenedor), centrada en x = 32; contraformas con `fill-rule="evenodd"`.
- La genera `coronium-build.ts` con `scripts/icons/coronium/imperium-crown.ts`
  (no la normalización del set): `ci-imperium` en `coronium-sprite.svg` y en el
  núcleo, `imperium` en `../coronium-logo-glyphs.json` y la lámina
  `docs/subject-logos/diagramas/imperium-corona-reticula.svg`. `--check` falla si
  la corona oficial cambió y no se regeneró (también sin fuentes libres).
- `CORONIUM_LOGO_MARCAS = ['imperium']`: no es app del catálogo (`SUBJECT_SLUGS`).
- Pruebas: «corona de Imperium (#501)» en `coronium.spec.ts` y en
  `scripts/tests/coronium-icons.test.mjs` (silueta = oficial con una sola escala).

## Logo de Codice Progressio (`codice-progressio`)

Igual que la corona: el logo oficial de Codice Progressio (el ICON_PATH 743 × 795
del componente `frontend/src/app/components/ux/codice-progressio-logo/`) existe en
los dos componentes:

```html
<coronium-logo app="codice-progressio" contenedor></coronium-logo>                 <!-- con contenedor -->
<coronium-logo app="codice-progressio" variant="sin-contenedor"></coronium-logo>   <!-- sin contenedor (por omisión) -->
<coronium-icon name="codice-progressio" label="Codice Progressio"></coronium-icon> <!-- sprite, currentColor -->
```

- Se toma el contorno exacto de la unión de rectángulos del ICON_PATH (misma
  área, mismos vértices, 6 subtrazos) y solo se escala y traslada a la retícula:
  alto 52 u en 6–58 (ícono y sin contenedor), 44 u en 10–54 (con contenedor),
  centrado en x = 32; contraformas con `fill-rule="evenodd"`.
- Lo genera `coronium-build.ts` con `scripts/icons/coronium/codice-progressio-mark.ts`:
  `ci-codice-progressio` en el sprite y en el núcleo, `codice-progressio` en
  `../coronium-logo-glyphs.json` y la lámina
  `docs/subject-logos/diagramas/codice-progressio-reticula.svg`. `--check` falla si
  el logo oficial cambió y no se regeneró.
- En `CORONIUM_LOGO_MARCAS` (no es app del catálogo). Pruebas: «logo de Codice
  Progressio (#501)» en `coronium.spec.ts` y en `scripts/tests/coronium-icons.test.mjs`.

## Generado (no editar a mano)

`generated/` sale de `node scripts/icons/coronium-build.ts` (fuentes libres
fijadas por versión; `--check` en CI):

- `coronium-sprite.svg` (todo el set) y `coronium-sprite-core.svg` (usados hoy + NOX).
- `coronium-icon-names.ts`: `CORONIUM_ICON_NAMES`, `CoroniumIconName`.
- `coronium-icons.json`: fuente, licencia, keyline y términos ES/EN por ícono.
- `fa-equivalences.json`: los 4 349 nombres FA 7.3.1 → Coronium (vía, alias v4/v5);
  `fa-map.json` es la versión compacta que usa el componente.
- `NOTICE`: licencia de cada fuente y lista de íconos por fuente.
- `coronium-report.json`: verificación de retícula (caja, grosor, huecos, radios).

## Reglas

- Ningún dibujo de Font Awesome (Pro ni Free): solo nombres y conceptos.
- Todo ícono de Bootstrap u otra libre se normaliza a la retícula Coronium
  (lienzo 64, keylines, área viva 6–58, retícula 1 u, un solo radio 3 u / 2 u,
  `currentColor`); nunca se usa tal cual.
- ¿Falta un ícono? Se agrega al generador (`scripts/icons/coronium-overrides.json`
  o una fuente nueva) y se regenera; nunca SVG suelto, emoji ni otra librería.
- Migrar: `node scripts/icons/fa-to-coronium.ts [--write] [--literals] <rutas>`.
- Guardia: `node scripts/icons/fa-guard.ts` (CI); tras migrar, `--update`.
