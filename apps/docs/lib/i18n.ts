import { defineI18n } from "fumadocs-core/i18n";

/**
 * English at the root (/docs/browser/...), Spanish under /es. The landing page and the site's
 * own words are translated; every page of the content folder falls back to English.
 */
export const i18n = defineI18n({
  defaultLanguage: "en",
  languages: ["en", "es"],
  hideLocale: "default-locale",
  parser: "dot",
});
