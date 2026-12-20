import type { Metadata, Viewport } from "next";
import { i18n } from "@/lib/i18n";
import { localePath, SITE } from "@/lib/layout.shared";

/*
 * The metadata shared by every page: the root layout's fields and the links that place a page
 * (canonical, language alternates and og:url). Kept apart from the root layout's component so a
 * page can use it without importing the layout's styles.
 */

const DESCRIPTION: Record<string, string> = {
  en: "Switch accounts. Keep everything else. The same session continues on your other account, with all its context, its MCP servers already signed in and its browser still logged in.",
  es: "Cambia de cuenta. Conserva todo lo demás. La misma sesión continúa en tu otra cuenta, con todo su contexto, sus servidores MCP ya con sesión iniciada y su navegador todavía con la sesión abierta.",
};

/** The Open Graph fields of the whole site, which a page without its own card shows. */
function siteOpenGraph(lang: string): NonNullable<Metadata["openGraph"]> {
  const description = DESCRIPTION[lang] ?? DESCRIPTION.en!;
  return { siteName: "turno", type: "website", description, images: ["/social-preview.png"] };
}

export function rootMetadata(lang: string): Metadata {
  return {
    metadataBase: new URL(SITE),
    title: { default: "turno", template: "%s · turno" },
    description: DESCRIPTION[lang] ?? DESCRIPTION.en!,
    icons: {
      icon: [{ url: "/icon.svg", type: "image/svg+xml" }],
      apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
    },
    manifest: "/manifest.webmanifest",
    openGraph: siteOpenGraph(lang),
    twitter: { card: "summary_large_image" },
  };
}

/** The browser's own chrome takes the page color of each theme (app/global.css: --page). */
export const rootViewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0b0b12" },
  ],
};

/**
 * Where a page lives: the address search engines and social cards should use for its content,
 * and, only when the page has a real version in more than one language, the address of each one.
 * Paths are relative; metadataBase makes them absolute on the site's host.
 */
export type PageLinks = { canonical: string; languages?: Record<string, string> };

/**
 * A page's metadata with its canonical link, its language alternates and og:url, which is always
 * the canonical address. Next replaces alternates and openGraph whole when a page sets them, so
 * the page's own fields (its Markdown and feed links, a post's card) are kept. The Open Graph
 * fields start from the site's card and the page's own win, so a page that sets only a title and
 * a description still has the site's name, type and image (which Next also copies to Twitter).
 */
export function withLinks(metadata: Metadata, lang: string, links: PageLinks): Metadata {
  return {
    ...metadata,
    alternates: { ...(metadata.alternates ?? {}), canonical: links.canonical, ...(links.languages ? { languages: links.languages } : {}) },
    openGraph: { ...siteOpenGraph(lang), ...(metadata.openGraph ?? {}), url: links.canonical },
  };
}

/**
 * The metadata of a landing page (the home page, the turno-browser page): each one is written in
 * every language at the same path, so it links its own address and the other languages, with
 * English as the default for readers of any other language.
 */
export function landingMetadata(lang: string, path: string, metadata: Metadata = {}): Metadata {
  const languages: Record<string, string> = Object.fromEntries(i18n.languages.map((code) => [code, localePath(code, path)]));
  languages["x-default"] = localePath(i18n.defaultLanguage, path);
  return withLinks(metadata, lang, { canonical: localePath(lang, path), languages });
}
