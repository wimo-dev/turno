/*
 * Rewrites the links of a page that moved in the split (lib/other-site.ts): a link to the other
 * site becomes an absolute URL on its host, and a link to a page of this site that changed its
 * path takes the new one. It handles the href of an <a> from Markdown, and the href attribute of
 * an MDX element such as <Card href>. The content files keep their paths. Evaluated with
 * lib/source.ts at build time, so it imports relative files only.
 */
import { movedHref } from "./other-site";

interface Attribute {
  type: string;
  name?: string;
  value?: unknown;
}

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  attributes?: Attribute[];
  children?: HastNode[];
}

function rewrite(node: HastNode) {
  if (node.type === "element" && node.tagName === "a" && typeof node.properties?.href === "string") {
    const url = movedHref(node.properties.href);
    if (url) node.properties.href = url;
  } else if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
    for (const attribute of node.attributes ?? []) {
      if (attribute.type !== "mdxJsxAttribute" || attribute.name !== "href" || typeof attribute.value !== "string") continue;
      const url = movedHref(attribute.value);
      if (url) attribute.value = url;
    }
  }
  for (const child of node.children ?? []) rewrite(child);
}

export function rehypeOtherSite() {
  return (tree: { type: string }) => rewrite(tree as HastNode);
}
