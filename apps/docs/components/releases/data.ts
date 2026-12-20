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

const LONG_DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

/** "2026-11-17" to "November 17, 2026", the same on every machine that builds the site. */
export function releaseDate(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`release pages: date "${iso}" is not YYYY-MM-DD`);
  return LONG_DATE.format(new Date(`${iso}T00:00:00Z`));
}

const SHORT_DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** "2026-11-16" to "Nov 16", for the ticks of the rhythm strip, in the same format as releaseDate. */
export function shortDate(iso: string): string {
  return SHORT_DATE.format(new Date(`${iso}T00:00:00Z`));
}

/** A package written as a git tag, by the name a reader knows: "turno-cli@0.13.3" to "turno 0.13.3". */
export function packageLabel(tag: string): string {
  const { name, version } = releasedPackage(tag);
  const product = Object.values(PRODUCTS).find((p) => p.package === name);
  return `${product ? product.name : name} ${version}`;
}
