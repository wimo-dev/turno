import type * as PageTree from "fumadocs-core/page-tree";
import type { ReactNode } from "react";
import { localePath } from "@/lib/layout.shared";

/**
 * The areas of the site, each a folder of the page tree with its own home: turno browser's docs
 * (content/docs/browser, which holds one more root folder, `browser/troubleshooting`) and its
 * releases (content/releases/browser). turno's areas are on its own site. The sidebar lists them
 * all, in this order.
 */
export type AreaId = "browser" | "browser-releases" | "browser-troubleshooting";

const PATHS: Record<AreaId, string> = {
  browser: "/docs/browser",
  "browser-releases": "/releases/browser",
  "browser-troubleshooting": "/docs/browser/troubleshooting",
};

const AREAS: AreaId[] = ["browser", "browser-releases", "browser-troubleshooting"];

/**
 * Where a page sits, for the label over its title: the first area whose folder holds it. The
 * findings come before the docs, because their folder sits inside them.
 */
const PLACE_ORDER: AreaId[] = ["browser-releases", "browser-troubleshooting", "browser"];

/** Two names per area: the short one in the sidebar's list, the full one in the label over a title. */
const NAMES: Record<string, { short: Record<AreaId, string>; full: Record<AreaId, string> }> = {
  en: {
    short: { browser: "Docs", "browser-releases": "Releases", "browser-troubleshooting": "Troubleshooting" },
    full: { browser: "turno-browser", "browser-releases": "turno-browser releases", "browser-troubleshooting": "turno-browser troubleshooting" },
  },
  es: {
    short: { browser: "Documentación", "browser-releases": "Versiones", "browser-troubleshooting": "Solución de problemas" },
    full: {
      browser: "turno-browser",
      "browser-releases": "Versiones de turno-browser",
      "browser-troubleshooting": "Solución de problemas de turno-browser",
    },
  },
};

export interface AreaLink {
  id: AreaId;
  href: string;
  name: string;
  /** How many pages the area holds, shown next to its name. */
  count: number;
}

/**
 * The pages of an area. A link to another area or site (turno-browser's sidebar links what's new
 * and turno's environment variables) is not one of them; a page file always is. A folder that is a root
 * of its own (turno-browser's findings, inside its docs) is an area of its own, not part of this one.
 */
function countPages(nodes: PageTree.Node[], href: string): number {
  let n = 0;
  for (const node of nodes) {
    if (node.type === "page") n += node.external || (!node.$ref && !node.url.startsWith(href)) ? 0 : 1;
    else if (node.type === "folder" && !node.root) n += (node.index ? 1 : 0) + countPages(node.children, href);
  }
  return n;
}

/** The folder that holds an area: the one whose index, or first page, is the area's home. */
function areaFolder(nodes: PageTree.Node[], href: string): PageTree.Folder | undefined {
  for (const node of nodes) {
    if (node.type !== "folder") continue;
    const first = node.index ?? node.children.find((child) => child.type === "page");
    if (first?.type === "page" && first.url === href) return node;
    const inner = areaFolder(node.children, href);
    if (inner) return inner;
  }
  return undefined;
}

function areaLink(tree: PageTree.Root, lang: string, id: AreaId, names: Record<AreaId, string>): AreaLink {
  const href = localePath(lang, PATHS[id]);
  const folder = areaFolder(tree.children, href);
  // A root folder lists its home among its children; a product folder of releases holds it as its index.
  return { id, href, name: names[id], count: folder ? (folder.index ? 1 : 0) + countPages(folder.children, href) : 0 };
}

/** The areas of the sidebar, with their links and page counts. */
export function areaLists(tree: PageTree.Root, lang: string): AreaLink[] {
  const names = (NAMES[lang] ?? NAMES.en!).short;
  return AREAS.map((id) => areaLink(tree, lang, id, names));
}

/** The areas of the docs whose home takes the docs home's look; the releases have their own. */
const DOCS_HOMES: AreaId[] = ["browser", "browser-troubleshooting"];

/** Whether a page is the home of a docs area (/docs/browser, /docs/browser/troubleshooting). */
export function isDocsHome(lang: string, url: string): boolean {
  return DOCS_HOMES.some((id) => localePath(lang, PATHS[id]) === url);
}

export interface PagePlace {
  /** The area the page belongs to, with a link to its home. */
  area: { name: string; href: string };
  /** The sidebar groups above the page inside its area: folders, then the nearest separator. */
  groups: string[];
}

/** Where a page sits in the sidebar, for the label over its title. */
export function placeOf(tree: PageTree.Root, lang: string, url: string): PagePlace | undefined {
  const names = (NAMES[lang] ?? NAMES.en!).full;
  for (const id of PLACE_ORDER) {
    const href = localePath(lang, PATHS[id]);
    const folder = areaFolder(tree.children, href);
    if (!folder) continue;
    const groups = folder.index?.url === url ? [] : groupsTo(folder.children, url);
    if (groups) return { area: { name: names[id], href }, groups };
  }
  return undefined;
}

/** The folder names and the last separator on the way to `url`, or undefined when it is not there. */
function groupsTo(nodes: PageTree.Node[], url: string): string[] | undefined {
  let separator: ReactNode;
  for (const node of nodes) {
    if (node.type === "separator") separator = node.name;
    else if (node.type === "page" && node.url === url) return typeof separator === "string" ? [separator] : [];
    else if (node.type === "folder") {
      if (node.index?.url === url) return typeof node.name === "string" ? [node.name] : [];
      const inner = groupsTo(node.children, url);
      if (inner) return typeof node.name === "string" ? [node.name, ...inner] : inner;
    }
  }
  return undefined;
}
