import type * as PageTree from "fumadocs-core/page-tree";
import type { ReactNode } from "react";
import { localePath } from "@/lib/layout.shared";

/**
 * The areas of the site, each a folder of the page tree with its own home. The root folders of
 * content/docs are `(docs)` (a folder group, so its pages keep their URLs), `reference` and
 * `troubleshooting`; turno's folder of content/releases is one more. The sidebar lists them all.
 */
export type AreaId = "docs" | "reference" | "troubleshooting" | "releases";

const PATHS: Record<AreaId, string> = {
  docs: "/docs",
  reference: "/docs/reference",
  troubleshooting: "/docs/troubleshooting",
  releases: "/releases/cli",
};

/** The areas the sidebar lists, in order. */
const AREAS: AreaId[] = ["docs", "reference", "troubleshooting", "releases"];

/** Where a page sits, for the label over its title: the first area whose folder holds it. */
const PLACE_ORDER: AreaId[] = ["docs", "reference", "troubleshooting", "releases"];

/** Two names per area: the short one in the sidebar's list, and the full one in the label over a title. */
const NAMES: Record<string, { short: Record<AreaId, string>; full: Record<AreaId, string> }> = {
  en: {
    short: {
      docs: "Docs",
      reference: "Reference",
      troubleshooting: "Troubleshooting",
      releases: "Releases",
    },
    full: {
      docs: "Docs",
      reference: "Reference",
      troubleshooting: "Troubleshooting",
      releases: "turno releases",
    },
  },
  es: {
    short: {
      docs: "Documentación",
      reference: "Referencia",
      troubleshooting: "Solución de problemas",
      releases: "Versiones",
    },
    full: {
      docs: "Documentación",
      reference: "Referencia",
      troubleshooting: "Solución de problemas",
      releases: "Versiones de turno",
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

/** The pages of an area. A link to another area is not one of them; a page file always is. */
function countPages(nodes: PageTree.Node[], href: string): number {
  let n = 0;
  for (const node of nodes) {
    if (node.type === "page") n += node.external || (!node.$ref && !node.url.startsWith(href)) ? 0 : 1;
    else if (node.type === "folder") n += (node.index ? 1 : 0) + countPages(node.children, href);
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

export function areaLinks(tree: PageTree.Root, lang: string): AreaLink[] {
  const names = (NAMES[lang] ?? NAMES.en!).short;
  return AREAS.map((id) => areaLink(tree, lang, id, names));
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
