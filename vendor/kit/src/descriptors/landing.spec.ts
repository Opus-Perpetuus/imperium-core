import { describe, expect, test } from "bun:test";
import DOMPurify from "isomorphic-dompurify";
import {
  apply_landing_code,
  default_home_document,
  home_document_v1,
  is_legacy_placeholder_home,
  is_untouched_default_home,
  legacy_placeholder_home_document,
  plan_landing_document,
  sanitize_page_document_html,
} from "./landing.js";
import { validate_page_descriptor } from "./ui-descriptor.js";
import {
  is_allowed_ui_component,
  plan_ui_node,
  validate_page_descriptor,
} from "./ui-descriptor.js";
import {
  sanitize_nox_html,
  type NoxHtmlPurifier,
} from "../html/sanitize-html.js";

const purifier = DOMPurify as unknown as NoxHtmlPurifier;
const clean_html = (html: string) => sanitize_nox_html(html, purifier);

function sample_document(children: unknown[]) {
  return {
    id: "portal.home",
    owner: "portal",
    title: "Inicio",
    page: {
      component: "nox.page",
      children,
    },
  };
}

describe("default_home_document", () => {
  test("is a valid page descriptor with at least one child", () => {
    const doc = default_home_document();
    const check = validate_page_descriptor(doc);
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(typeof doc["id"]).toBe("string");
    expect(String(doc["id"]).length).toBeGreaterThan(0);
    expect(typeof doc["title"]).toBe("string");
    expect(check.page.page.component).toBe("nox.page");
    expect((check.page.page.children ?? []).length).toBeGreaterThan(0);
  });
});

describe("apply_landing_code", () => {
  test("accepts a tree with a non-MVP allowlisted id and an HTML node", () => {
    expect(is_allowed_ui_component("nox.wizard")).toBe(true);
    const r = apply_landing_code(
      JSON.stringify(
        sample_document([
          { component: "nox.wizard", props: { steps: [] } },
          { component: "nox.html", props: { html: "<p>hola</p>" } },
        ]),
      ),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.document["title"]).toBe("Inicio");
    const page = r.document["page"] as {
      children: Array<{ component: string }>;
    };
    expect(page.children.map((c) => c.component)).toEqual([
      "nox.wizard",
      "nox.html",
    ]);
  });

  test("invalid JSON returns not-ok and does not yield a document", () => {
    const r = apply_landing_code("{ not json");
    expect(r.ok).toBe(false);
    expect("document" in r).toBe(false);
  });

  test("unknown component id evil.widget is rejected", () => {
    const r = apply_landing_code(
      JSON.stringify(
        sample_document([{ component: "evil.widget" }]),
      ),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(
      r.issues.some((i) => i.message.includes("evil.widget")),
    ).toBe(true);
  });
});

describe("sanitize_page_document_html", () => {
  test("strips script and keeps safe markup via the shipped sanitizer", () => {
    const doc = sample_document([
      {
        component: "nox.stack",
        children: [
          {
            component: "nox.html",
            props: { html: "<script>alert(1)</script><p>ok</p>" },
          },
        ],
      },
    ]);
    const out = sanitize_page_document_html(doc, clean_html) as typeof doc;
    const html = (
      out.page.children[0] as {
        children: Array<{ props: { html: string } }>;
      }
    ).children[0]!.props.html;
    expect(html).not.toContain("script");
    expect(html).toContain("ok");
    expect(
      (
        doc.page.children[0] as {
          children: Array<{ props: { html: string } }>;
        }
      ).children[0]!.props.html,
    ).toContain("script");
  });
});

describe("plan_landing_document", () => {
  test("does not reject an allowlisted catalog id and sanitizes HTML", () => {
    const planned = plan_landing_document(
      sample_document([
        { component: "nox.wizard", props: { steps: [] } },
        {
          component: "nox.html",
          props: { html: "<script>alert(1)</script><p>ok</p>" },
        },
      ]),
      { sanitize: clean_html },
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const wizard = plan_ui_node({
      component: "nox.wizard",
      props: { steps: [] },
    });
    expect(wizard.kind).toBe("node");
    if (wizard.kind === "node") {
      expect(wizard.component).toBe("nox.wizard");
    }
    const html_child = planned.page.page.children?.find(
      (c) => c.component === "nox.html",
    );
    expect(html_child).toBeDefined();
    const html = String(html_child?.props?.["html"] ?? "");
    expect(html).not.toContain("script");
    expect(html).toContain("ok");
  });
});

describe("la landing que trae el producto", () => {
  test("una instalacion nueva abre con un sitio terminado, no con un cartel de obra", () => {
    // Antes eran dos bloques: "# Bienvenido / Configura esta landing desde el
    // administrador". La plantilla rica existia solo detras de un boton del
    // editor, asi que ningun tenant nuevo la veia jamas.
    const doc = default_home_document();
    const page = doc["page"] as { children: Array<Record<string, unknown>> };
    expect(page.children.length).toBeGreaterThanOrEqual(6);
    const ids = new Set(page.children.map((c) => String(c["component"])));
    expect(ids.has("nox.stack")).toBe(true);
    expect(ids.has("nox.stats")).toBe(true);
    expect(ids.has("nox.collapsible")).toBe(true);
    expect(JSON.stringify(doc)).not.toContain("Configura esta landing");
  });

  test("la valida el validador real, que es quien la rechazaria al sembrarla", () => {
    expect(validate_page_descriptor(default_home_document()).ok).toBe(true);
  });

  test("lleva portada con imagen de muestra y llamada a la sesion publica", () => {
    const json = JSON.stringify(default_home_document());
    expect(json).toContain("assets/images/landing/");
    expect(json).toContain("cuenta/entrar");
    expect(json).toContain("productos-destacados");
    expect(json).toContain("Playera marina");
  });
});

describe("cartel de obra de fabrica", () => {
  test("se reconoce exacto, y con las claves en otro orden tambien", () => {
    expect(is_legacy_placeholder_home(legacy_placeholder_home_document())).toBe(
      true,
    );
    const reordenado = JSON.parse(
      JSON.stringify({
        page: legacy_placeholder_home_document().page,
        title: "Inicio",
        owner: "portal",
        id: "portal.home",
      }),
    ) as unknown;
    expect(is_legacy_placeholder_home(reordenado)).toBe(true);
  });

  test("cualquier otra landing no lo es", () => {
    // Un texto parecido no basta: solo se reemplaza lo que nadie toco.
    expect(is_legacy_placeholder_home(default_home_document())).toBe(false);
    expect(is_legacy_placeholder_home(null)).toBe(false);
    const casi = JSON.parse(
      JSON.stringify(legacy_placeholder_home_document()),
    ) as { title: string };
    casi.title = "Portada";
    expect(is_legacy_placeholder_home(casi)).toBe(false);
  });

  test("la variante sembrada con el boton a /cuenta/entrar tambien se reconoce", () => {
    const sembrado = JSON.parse(
      '{"id":"portal.home","owner":"portal","title":"Inicio","page":{"component":"nox.page","children":[{"component":"nox.markdown-view","props":{"block":"hero","content":"# Bienvenido\\n\\nConfigura esta landing desde el administrador."}},{"component":"nox.stack","props":{"gap":1},"children":[{"component":"nox.button","text":"Entrar","props":{"href":"/cuenta/entrar"}}]}]}}',
    ) as unknown;
    expect(is_legacy_placeholder_home(sembrado)).toBe(true);
    expect(is_untouched_default_home(sembrado)).toBe(true);
    expect(is_untouched_default_home(legacy_placeholder_home_document("/login"))).toBe(
      true,
    );
  });

  test("la variante /cuenta/entrar editada no se reconoce", () => {
    const editada = legacy_placeholder_home_document("/cuenta/entrar") as {
      page: { children: Array<{ props: { content: string } }> };
    };
    editada.page.children[0]!.props.content = "# Bienvenido\n\nNuestra tienda.";
    expect(is_legacy_placeholder_home(editada)).toBe(false);
    expect(is_untouched_default_home(editada)).toBe(false);
    expect(
      is_untouched_default_home(legacy_placeholder_home_document("/otra")),
    ).toBe(false);
  });
});

describe("plantilla anterior intacta", () => {
  test("la landing anterior sin tocar se reconoce para subirla a la vigente", () => {
    expect(is_untouched_default_home(home_document_v1())).toBe(true);
    expect(is_untouched_default_home(legacy_placeholder_home_document())).toBe(true);
  });

  test("la vigente no se reescribe en cada arranque", () => {
    expect(is_untouched_default_home(default_home_document())).toBe(false);
  });

  test("una landing editada, aunque sea una coma, se respeta", () => {
    const editada = JSON.parse(JSON.stringify(home_document_v1()));
    editada.page.children[0].props.title = "Mi municipio";
    expect(is_untouched_default_home(editada)).toBe(false);
    expect(is_untouched_default_home(null)).toBe(false);
  });

  test("la vigente abre con portada de dos fotos y antetitulo", () => {
    const doc = default_home_document() as {
      page: { children: Array<{ component: string; props: Record<string, unknown> }> };
    };
    const portada = doc.page.children[0]!;
    expect(portada.props["block"]).toBe("portada");
    expect(portada.props["kicker"]).toBeTruthy();
    expect((portada.props["images"] as string[]).length).toBe(2);
    // `image` sigue presente para los renderers que solo leen una foto.
    expect(portada.props["image"]).toBe((portada.props["images"] as string[])[0]);
  });
});
