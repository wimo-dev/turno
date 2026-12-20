import type { Metadata, Viewport } from "next";
import { landingCopy } from "@/components/browser-landing/copy";
import { i18n } from "@/lib/i18n";
import { localePath, SITE, SITE_NAME } from "@/lib/layout.shared";
import { productOf } from "@/lib/products";

/*
 * The metadata shared by every page: the root layout's fields and the links that place a page
 * (canonical, language alternates and og:url). Kept apart from the root layout's component so a
 * page can use it without importing the layout's styles.
 */

/** The site's description: the home page's, turno browser's landing. */
function description(lang: string): string {
  return landingCopy(lang).meta.description;
}

/** The Open Graph fields of the whole site, which a page without its own card shows. */
function siteOpenGraph(lang: string): NonNullable<Metadata["openGraph"]> {
  return { siteName: SITE_NAME, type: "website", description: description(lang), images: ["/social-preview.png"] };
}

export function rootMetadata(lang: string): Metadata {
  return {
    metadataBase: new URL(SITE),
    title: { default: SITE_NAME, template: `%s · ${SITE_NAME}` },
    description: description(lang),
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
 * The title Next prints for a content page, given its path without the language prefix. A title
 * that names turno browser stands alone. A page of turno, the CLI, outside troubleshooting and the
 * blog, ends in "· turno" instead of the site's name, unless its title already says turno. Any
 * other page takes the site's template.
 */
export function pageTitle(title: string, path: string): string | { absolute: string } {
  if (/turno[- ]browser/i.test(title)) return { absolute: title };
  const ofCli = productOf(path) === "turno" && !/^\/(docs\/troubleshooting|blog)(\/|$)/.test(path);
  if (!ofCli) return title;
  return { absolute: /\bturno\b/i.test(title) ? title : `${title} · turno` };
}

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
 * The metadata of a landing page (the home page): it is written in every language at the same
 * path, so it links its own address and the other languages, with English as the default for
 * readers of any other language.
 */
export function landingMetadata(lang: string, path: string, metadata: Metadata = {}): Metadata {
  const languages: Record<string, string> = Object.fromEntries(i18n.languages.map((code) => [code, localePath(code, path)]));
  languages["x-default"] = localePath(i18n.defaultLanguage, path);
  return withLinks(metadata, lang, { canonical: localePath(lang, path), languages });
}
