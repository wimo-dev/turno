import { localePath } from "@/lib/layout.shared";
import { movedHref } from "@/lib/other-site";
import contributors from "@/lib/release-contributors.json";
import { compareVersions, PRODUCTS, type Product, parseTag, parseVersion, type ReleaseFrontmatter } from "@/lib/release-frontmatter";
import { type SourcePage, source } from "@/lib/source";

/*
 * The release pages of content/releases, read from their frontmatter: the lists, the feeds and
 * the facts at the top of each page all come from here, so a new release is one new file.
 */

export type ReleasePage = SourcePage & { data: SourcePage["data"] & ReleaseFrontmatter };

export function isReleasePage(page: SourcePage): page is ReleasePage {
  return page.data.product !== undefined && page.data.version !== undefined && page.data.date !== undefined;
}

/** Newest first by date; on the same day, by product (turno before turno-browser), then by version. */
function newestFirst(a: ReleasePage, b: ReleasePage): number {
  return (
    b.data.date.localeCompare(a.data.date) ||
    Object.keys(PRODUCTS).indexOf(a.data.product) - Object.keys(PRODUCTS).indexOf(b.data.product) ||
    compareVersions(b.data.version, a.data.version)
  );
}

/** Every release page of one language, of one product or of both, newest first. */
export function releasePages(lang: string, product?: Product): ReleasePage[] {
  return source
    .getPages(lang)
    .filter(isReleasePage)
    .filter((page) => !product || page.data.product === product)
    .sort(newestFirst);
}

/** The release just before and just after a page in its own product, by semver. */
export function releaseNeighbors(page: ReleasePage, lang: string): { older?: ReleasePage; newer?: ReleasePage } {
  const versions = releasePages(lang, page.data.product).sort((a, b) => compareVersions(a.data.version, b.data.version));
  const at = versions.findIndex((other) => other.data.version === page.data.version);
  return { older: versions[at - 1], newer: versions[at + 1] };
}

/** The release page of a package written as its git tag (`turno-cli@0.6.1`), when it has one. */
export function releasePageOf(tag: string, lang: string): ReleasePage | undefined {
  const parsed = parseTag(tag);
  const product = (Object.keys(PRODUCTS) as Product[]).find((p) => PRODUCTS[p].package === parsed?.name);
  if (!parsed || !product) return undefined;
  return releasePages(lang, product).find((page) => page.data.version === parsed.version);
}

/**
 * Where the release notes of a package written as its git tag are: its page on this site; for a
 * version of turno, its page on turno's site; otherwise undefined, and the caller links the
 * GitHub release.
 */
export function releaseLinkOf(tag: string, lang: string): string | undefined {
  const local = releasePageOf(tag, lang);
  if (local) return local.url;
  const parsed = parseTag(tag);
  if (parsed?.name !== PRODUCTS.cli.package) return undefined;
  return movedHref(localePath(lang, `/releases/cli/${parsed.version.replaceAll(".", "-")}`));
}

/** The newest release of each product in one language, for the version chip of the header. */
export function latestReleases(lang: string): Partial<Record<Product, { version: string; url: string }>> {
  const latest: Partial<Record<Product, { version: string; url: string }>> = {};
  for (const product of Object.keys(PRODUCTS) as Product[]) {
    const page = releasePages(lang, product)[0];
    if (page) latest[product] = { version: page.data.version, url: page.url };
  }
  return latest;
}

/** A minor version (x.y.0) or a patch (x.y.z with z above 0): the dots and the filter of the lists. */
type ReleaseKind = "minor" | "patch";

export function releaseKind(version: string): ReleaseKind {
  return parseVersion(version)?.[2] === 0 ? "minor" : "patch";
}

export interface Contributor {
  /** The GitHub login: the name shown, linked to the profile, and the letter on an orb with no picture. */
  login: string;
  /** Commits in the range that touch the package's folder. */
  commits: number;
  /** No commit of theirs is in the repository before the previous release of the package. */
  first: boolean;
}

export interface ReleaseContributors {
  pullRequests: number;
  people: Contributor[];
}

/**
 * Who made a version, from lib/release-contributors.json (written by scripts/contributors.mjs
 * from git, since the site builds without the history). A version with no entry has no block.
 */
export function releaseContributors(page: ReleasePage): ReleaseContributors | undefined {
  const tag = `${PRODUCTS[page.data.product].package}@${page.data.version}`;
  return (contributors.releases as Record<string, ReleaseContributors | undefined>)[tag];
}

/** A person's picture: the site's own copies of it, by the pixels of each. */
interface ContributorPictures {
  small: string;
  large: string;
}

/** The orb, in px, up to which the small copy is enough on a dense screen. */
const SMALL_PICTURE_UP_TO = 32;

/**
 * The address of a person's GitHub picture for an orb of `size` px: a copy kept in
 * public/contributors by scripts/contributors.mjs, so the page asks GitHub for nothing.
 * Undefined for a person with no copy, who is drawn with the login's first letter.
 */
export function contributorPicture(login: string, size: number): string | undefined {
  const pictures = (contributors.avatars as Record<string, ContributorPictures | undefined>)[login];
  return size <= SMALL_PICTURE_UP_TO ? pictures?.small : pictures?.large;
}
