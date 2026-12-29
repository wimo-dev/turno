/*
 * turno has its own site; this one is turno browser's. A link written as a path of the other site
 * (in a page, in the release facts, in a post's method) leads to the same path on the other host,
 * and a link to a page of this site that changed its path in the split leads to its new path.
 * lib/source.ts evaluates this module at build time outside Next, so it imports relative files
 * only, never `@/`. next.config.mjs reads the same JSON for its redirects.
 */
import other from "./other-site.json" with { type: "json" };

/** The other site's origin, without a trailing slash. */
export const OTHER_ORIGIN: string = other.origin;

/** The posts about turno, which live on its blog. */
const OTHER_POSTS = new Set<string>(other.posts);

/** Pages of this site that changed their path in the split, by their old path. */
const MOVED_HERE: Record<string, string> = {
  // turno browser's landing page is this site's home.
  "/browser": "/",
  "/docs/concepts/browser-identities": "/docs/browser/identities",
  "/docs/browser-alternatives": "/docs/browser/alternatives",
  "/docs/reference/turno-browser": "/docs/browser/reference/cli",
  // The list of both products' releases is gone; this site's own list takes its address.
  "/releases": "/releases/browser",
};

/** Pages of the other site whose path there is not the one they had here, by their old path. */
const MOVED_AWAY: Record<string, string> = {
  // The docs had the list of both products' releases; turno's own list is the closest page.
  "/docs/releases": "/releases/cli",
};

/**
 * The sections of turno browser's benchmarks, which left turno's benchmarks page (/docs/benchmarks)
 * for /docs/browser/benchmarks: the old fragment, and the fragment of the same section there.
 */
const BENCHMARK_SECTIONS: Record<string, string> = {
  "turno-browser": "",
  "evaluation-suite": "evaluation-suite",
  "evaluation-suite-build-against-build": "evaluation-suite-build-against-build",
  "turno-browser-0200-against-0190": "turno-browser-0200-against-0190",
  "per-call-storage-work": "per-call-storage-work",
  "step-costs": "step-costs",
  "fingerprint-and-event-bench": "fingerprint-and-event-bench",
  "reputation-bench": "reputation-bench",
  "caveats-1": "caveats",
};

/** turno's own doctor findings whose id starts with browser-; every other browser- finding is turno browser's. */
const OTHER_BROWSER_FINDINGS = new Set(["browser-without-display"]);

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`);

/** The path of a turno browser doctor finding under its old address, /docs/troubleshooting/browser-<id>. */
function browserFinding(path: string): string | undefined {
  const finding = /^\/docs\/troubleshooting\/(browser-([a-z0-9-]+))$/.exec(path);
  return finding && !OTHER_BROWSER_FINDINGS.has(finding[1]!) ? `/docs/browser/troubleshooting/${finding[2]}` : undefined;
}

/** Whether the other site owns a path, given without the language prefix, the .md suffix, the query or the fragment. */
export function ownedByOther(path: string): boolean {
  if (path in MOVED_HERE || browserFinding(path) || under(path, "/docs/browser")) return false;
  if (under(path, "/docs") || under(path, "/releases/cli")) return true;
  // turno's images: the demo and the status line.
  if (path === "/demo.gif" || path === "/statusline.png") return true;
  const post = /^(?:\/og)?\/blog\/([^/]+)/.exec(path);
  return post ? OTHER_POSTS.has(post[1]!) : false;
}

/**
 * Where a link written as a path leads now: its absolute URL on the other site, or its new path on
 * this one, keeping the language prefix, the .md suffix, the query and the fragment; undefined
 * when the link did not move.
 */
export function movedHref(href: string): string | undefined {
  if (!href.startsWith("/") || href.startsWith("//")) return undefined;
  const [, pathname = "", query = "", hash = ""] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(href) ?? [];
  const lang = under(pathname, "/es") ? "/es" : "";
  const path = pathname.slice(lang.length) || "/";
  const md = path.endsWith(".md") ? ".md" : "";
  const bare = md ? path.slice(0, -md.length) : path;
  const section = BENCHMARK_SECTIONS[hash.slice(1)];
  if (bare === "/docs/benchmarks" && section !== undefined) {
    return `${lang}/docs/browser/benchmarks${md}${query}${section ? `#${section}` : ""}`;
  }
  const here = MOVED_HERE[bare] ?? browserFinding(bare);
  if (here !== undefined) {
    // The home has no Markdown copy, and in Spanish it is /es, not /es/.
    return here === "/" ? `${lang || "/"}${query}${hash}` : `${lang}${here}${md}${query}${hash}`;
  }
  if (!ownedByOther(bare)) return undefined;
  return `${OTHER_ORIGIN}${lang}${MOVED_AWAY[bare] ?? bare}${md}${query}${hash}`;
}

/** A link as written, or where it leads now when it moved. */
export function siteHref(href: string): string {
  return movedHref(href) ?? href;
}
