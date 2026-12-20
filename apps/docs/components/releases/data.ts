import { REPO } from "@/lib/layout.shared";
import { PACKAGE_DIRS, PRODUCTS, parseTag } from "@/lib/release-frontmatter";

export interface ReleasedPackage {
  name: string;
  version: string;
  /** The GitHub release of the `name@version` tag that the release workflow creates. */
  release: string;
  /** The section of the package's CHANGELOG.md for this version. */
  changelog: string;
}

/**
 * A package as the release pages write it: its git tag, `turno-cli@0.2.0`. A typo would link to a
 * page that does not exist, so anything unexpected fails the build instead.
 */
export function releasedPackage(tag: string): ReleasedPackage {
  const parsed = parseTag(tag);
  if (!parsed) {
    throw new Error(`release pages: "${tag}" is not <package>@<version> for a published package (${Object.keys(PACKAGE_DIRS).join(", ")})`);
  }
  const { name, version } = parsed;
  return {
    name,
    version,
    release: `${REPO}/releases/tag/${encodeURIComponent(tag)}`,
    // GitHub's anchor for the heading "## 0.2.0" drops the dots.
    changelog: `${REPO}/blob/main/packages/${PACKAGE_DIRS[name]}/CHANGELOG.md#${version.replaceAll(".", "")}`,
  };
}

/** The locale of each language's dates: the root layout writes Spanish pages as es-MX. */
const DATE_LOCALES: Record<string, string> = { en: "en-US", es: "es-MX" };
const formats = new Map<string, Intl.DateTimeFormat>();

/** A date formatter for one language, made once; dates are UTC so every machine prints the same. */
function dateFormat(lang: string, options: Intl.DateTimeFormatOptions, kind: string): Intl.DateTimeFormat {
  const locale = DATE_LOCALES[lang] ?? DATE_LOCALES.en!;
  const key = `${locale} ${kind}`;
  let format = formats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
    formats.set(key, format);
  }
  return format;
}

/** "2026-11-17" to "November 17, 2026" ("17 de noviembre de 2026" in Spanish), the same on every machine. */
export function releaseDate(iso: string, lang = "en"): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`release pages: date "${iso}" is not YYYY-MM-DD`);
  return dateFormat(lang, { dateStyle: "long" }, "long").format(new Date(`${iso}T00:00:00Z`));
}

/** "2026-11-16" to "Nov 16" ("16 nov" in Spanish), for the ticks of the rhythm strip and the post list. */
export function shortDate(iso: string, lang = "en"): string {
  return dateFormat(lang, { month: "short", day: "numeric" }, "short").format(new Date(`${iso}T00:00:00Z`));
}

/** "2026-11-16" to "November 2026" ("noviembre de 2026" in Spanish), for the month heads of the post list. */
export function monthDate(iso: string, lang = "en"): string {
  return dateFormat(lang, { month: "long", year: "numeric" }, "month").format(new Date(`${iso}T00:00:00Z`));
}

/** A package written as a git tag, by the name a reader knows: "turno-cli@0.13.3" to "turno 0.13.3". */
export function packageLabel(tag: string): string {
  const { name, version } = releasedPackage(tag);
  const product = Object.values(PRODUCTS).find((p) => p.package === name);
  return `${product ? product.name : name} ${version}`;
}
