/*
 * turno browser has its own site; this one is turno's. A link written as a path of the other
 * site (in a page, in the release facts, in a post's method) leads to the same path on the other
 * host. lib/source.ts evaluates this module at build time outside Next, so it imports relative
 * files only, never `@/`. next.config.mjs reads the same JSON for its redirects.
 */
import other from "./other-site.json" with { type: "json" };

/** The other site's origin, without a trailing slash. */
export const OTHER_ORIGIN: string = other.origin;

/** The posts about turno browser, which live on its blog. */
const OTHER_POSTS = new Set<string>(other.posts);

/** Pages that changed their path when they moved to the other site, by their path here. */
const MOVED: Record<string, string> = {
  // turno browser's landing page is the other site's home.
  "/browser": "/",
  "/docs/concepts/browser-identities": "/docs/browser/identities",
  "/docs/browser-alternatives": "/docs/browser/alternatives",
  "/docs/reference/turno-browser": "/docs/browser/reference/cli",
};

/** turno's own doctor findings whose id starts with browser-; every other browser- finding is turno browser's. */
const OWN_BROWSER_FINDINGS = new Set(["browser-without-display"]);

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`);

/** Whether the other site owns a path, given without the language prefix, the .md suffix, the query or the fragment. */
export function ownedByOther(path: string): boolean {
  if (path in MOVED) return true;
  if (under(path, "/browser") || under(path, "/docs/browser") || under(path, "/releases/browser")) return true;
  // The images of turno browser's pages and README: /browser-side-panel.png and the like.
  if (/^\/browser-[\w.-]+$/.test(path)) return true;
  const finding = /^\/docs\/troubleshooting\/(browser-[a-z0-9-]+)$/.exec(path);
  if (finding) return !OWN_BROWSER_FINDINGS.has(finding[1]!);
  const post = /^(?:\/og)?\/blog\/([^/]+)/.exec(path);
  return post ? OTHER_POSTS.has(post[1]!) : false;
}

/**
 * The absolute URL of a link on the other site, keeping the language prefix, the .md suffix, the
 * query and the fragment; undefined when the link is not a path the other site owns.
 */
export function otherSiteUrl(href: string): string | undefined {
  if (!href.startsWith("/") || href.startsWith("//")) return undefined;
  const [, pathname = "", rest = ""] = /^([^?#]*)(.*)$/.exec(href) ?? [];
  const lang = under(pathname, "/es") ? "/es" : "";
  const path = pathname.slice(lang.length) || "/";
  const md = path.endsWith(".md") ? ".md" : "";
  const bare = md ? path.slice(0, -md.length) : path;
  if (!ownedByOther(bare)) return undefined;
  const finding = /^\/docs\/troubleshooting\/(browser-([a-z0-9-]+))$/.exec(bare);
  const target = finding && !OWN_BROWSER_FINDINGS.has(finding[1]) ? `/docs/browser/troubleshooting/${finding[2]}` : (MOVED[bare] ?? bare);
  // The home has no Markdown copy, and in Spanish it is /es, not /es/.
  if (target === "/") return `${OTHER_ORIGIN}${lang || "/"}${rest}`;
  return `${OTHER_ORIGIN}${lang}${target}${md}${rest}`;
}

/** A link as written, or its URL on the other site when the other site owns it. */
export function siteHref(href: string): string {
  return otherSiteUrl(href) ?? href;
}
