import type { MetadataRoute } from "next";
import { i18n } from "@/lib/i18n";
import { localePath, SITE } from "@/lib/layout.shared";
import { source } from "@/lib/source";

export const revalidate = false;

/**
 * Every page of this site at its canonical address: the home of each language, then each page of
 * the content folder in English and in each language that has its own text. A page of another
 * language that is the English page standing in for a missing translation points search engines
 * to the English address, so it is left out.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const english = new Set(source.getPages(i18n.defaultLanguage).map((page) => page.data));
  const paths = i18n.languages.flatMap((lang) => [
    localePath(lang, "/"),
    ...source
      .getPages(lang)
      .filter((page) => lang === i18n.defaultLanguage || !english.has(page.data))
      .map((page) => page.url),
  ]);
  return [...new Set(paths)].map((path) => ({ url: `${SITE}${path}` }));
}
