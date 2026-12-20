import { uiTranslations } from "fumadocs-ui/i18n";
import { i18n } from "@/lib/i18n";

export const REPO = "https://github.com/wimo-dev/turno";
export const SITE = "https://turno.wimo.dev";
export const SITE_NAME = "turno browser";
/** The site of turno, the sibling tool. */
export const CLI_SITE = "https://turno-cli.wimo.dev";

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

/** The home page of turno's site in one language. */
export function cliSiteHome(lang: string): string {
  return lang === i18n.defaultLanguage ? CLI_SITE : `${CLI_SITE}/${lang}`;
}

export type SiteLinkKey = "docs" | "reference" | "troubleshooting" | "releases" | "blog";

const NAV: Record<string, Record<SiteLinkKey, string>> = {
  en: { docs: "Docs", reference: "Reference", troubleshooting: "Troubleshooting", releases: "Releases", blog: "Blog" },
  es: { docs: "Documentación", reference: "Referencia", troubleshooting: "Solución de problemas", releases: "Versiones", blog: "Blog" },
};

/** turno browser's sections. Its doctor findings are a section of the troubleshooting page. */
const PATHS: Record<SiteLinkKey, string> = {
  docs: "/docs/browser",
  reference: "/docs/browser/reference/cli",
  troubleshooting: "/docs/troubleshooting#turno-browser-doctor",
  releases: "/releases/browser",
  blog: "/blog",
};

export interface SiteLink {
  key: SiteLinkKey;
  text: string;
  url: string;
}

/** The sections of the site, in the order of the header and the footer. */
export function siteLinks(lang: string): SiteLink[] {
  const t = NAV[lang] ?? NAV.en!;
  return (Object.keys(PATHS) as SiteLinkKey[]).map((key) => ({ key, text: t[key], url: localePath(lang, PATHS[key]) }));
}
