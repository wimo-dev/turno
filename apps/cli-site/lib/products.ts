/**
 * Which product a page is about, from its path without the language prefix: turno-browser for its
 * docs and its releases, both on the combined list of releases, turno elsewhere. Shared by the
 * area list of the sidebar and the product switch, which are client components, so it imports
 * nothing. The blog has no sidebar and is about both tools (isBlogPath).
 */
export type SidebarProduct = "turno" | "browser" | "releases";

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`);

export function productOf(path: string): SidebarProduct {
  if (under(path, "/docs/browser") || under(path, "/releases/browser")) return "browser";
  if (path === "/releases") return "releases";
  return "turno";
}

/** Whether a path is on the blog, which is about both tools, so the switch marks neither there. */
export function isBlogPath(path: string): boolean {
  return under(path, "/blog");
}

/**
 * Where each tool of the switch leads from a page, without the language prefix: the same kind of
 * page for the other tool. From the docs it is the other tool's docs and from the releases its
 * releases; the landing pages and the blog, which is about both, lead to the landing pages. A
 * reader in the docs who picks turno-browser wants its docs, not its landing page.
 */
export function switchTargets(path: string): { turno: string; browser: string } {
  if (under(path, "/docs")) return { turno: "/docs", browser: "/docs/browser" };
  if (under(path, "/releases")) return { turno: "/releases/cli", browser: "/releases/browser" };
  return { turno: "/", browser: "/browser" };
}

/** A pathname without its language prefix ("" for English, "/es" for Spanish). */
export function withoutPrefix(pathname: string, prefix: string): string {
  return prefix && under(pathname, prefix) ? pathname.slice(prefix.length) || "/" : pathname;
}
