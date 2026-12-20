import { uiTranslations } from "fumadocs-ui/i18n";
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import Link from "next/link";
import { NavTitle } from "@/components/nav-title";
import { i18n } from "@/lib/i18n";
import { OTHER_ORIGIN } from "@/lib/other-site";

export const REPO = "https://github.com/wimo-dev/turno";
export const SITE = "https://turno-cli.wimo.dev";

export const translations = i18n
  .translations()
  .extend(uiTranslations())
  .add({
    en: { displayName: "English" },
    es: {
      displayName: "Español",
      "Search(search trigger)": "Buscar",
      "Search(search dialog)": "Buscar",
      "No results found(search dialog)": "Sin resultados",
      "On this page(table of contents)": "En esta página",
      "Table of Contents(inline table of contents)": "Contenido",
      "Next Page(pagination)": "Siguiente",
      "Previous Page(pagination)": "Anterior",
      "Copy Markdown(page actions)": "Copiar como Markdown",
      "Copied Markdown(page actions)": "Copiado",
      "Choose a language(language switcher)": "Elige un idioma",
      "Page Not Found(404 page)": "No encontramos esa página",
      "Back to Home(404 page)": "Volver al inicio",
      "Last updated on(page footer)": "Última actualización:",
      "Edit on GitHub(edit page)": "Editar en GitHub",
    },
  });

/** A path with the locale prefix: none for English, /es for Spanish. */
export function localePath(lang: string, path: string): string {
  return lang === i18n.defaultLanguage ? path : `/${lang}${path === "/" ? "" : path}`;
}

const NAV: Record<string, { docs: string; reference: string; troubleshooting: string; releases: string; blog: string }> = {
  en: { docs: "Docs", reference: "Reference", troubleshooting: "Troubleshooting", releases: "Releases", blog: "Blog" },
  es: { docs: "Documentación", reference: "Referencia", troubleshooting: "Solución de problemas", releases: "Versiones", blog: "Blog" },
};

const LABEL: Record<string, string> = { en: "Tools", es: "Herramientas" };

export function baseOptions(lang: string): BaseLayoutProps {
  const t = NAV[lang] ?? NAV.en!;
  return {
    nav: {
      title: NavTitle,
      url: localePath(lang, "/"),
      // The two tools, next to the logo: turno is this site, so its link is marked as current and
      // is not prefetched; turno browser has its own site, so it is a plain link to it.
      children: (
        <nav aria-label={LABEL[lang] ?? LABEL.en} className="d-products">
          <Link href={localePath(lang, "/")} prefetch={false} className="d-product" aria-current="true">
            turno
          </Link>
          <a href={`${OTHER_ORIGIN}${localePath(lang, "/")}`} className="d-product">
            turno browser
          </a>
        </nav>
      ),
    },
    githubUrl: REPO,
    links: [
      { text: t.docs, url: localePath(lang, "/docs"), active: "nested-url" },
      { text: t.reference, url: localePath(lang, "/docs/reference"), active: "nested-url" },
      { text: t.troubleshooting, url: localePath(lang, "/docs/troubleshooting"), active: "nested-url" },
      { text: t.releases, url: localePath(lang, "/releases/cli"), active: "nested-url" },
      { text: t.blog, url: localePath(lang, "/blog"), active: "nested-url" },
    ],
  };
}
