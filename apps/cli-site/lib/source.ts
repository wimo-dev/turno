import { rehypeCodeDefaultOptions } from "fumadocs-core/mdx-plugins";
import type * as PageTree from "fumadocs-core/page-tree";
import { llms, loader } from "fumadocs-core/source";
import { lucideIconsPlugin } from "fumadocs-core/source/plugins/lucide-icons";
import { applyMdxPreset } from "fumadocs-mdx/config";
import { defineDocs } from "fumadocs-mdx/macro";
import { i18n } from "@/lib/i18n";
import { AUTHOR, lastChange } from "./blog-frontmatter";
import { pageFrontmatterSchema } from "./page-frontmatter";
import { compareVersions } from "./release-frontmatter";
import { rehypeOtherSite } from "./rehype-other-site";

/**
 * One collection for the whole content folder: content/docs is served under /docs,
 * content/releases under /releases and content/blog under /blog, so the site has one page tree,
 * one search index and one llms.txt. The schema adds the release fields on content/releases and
 * the post fields on content/blog (lib/page-frontmatter.ts).
 */
const content = defineDocs({
  dir: "content",
  docs: {
    schema: pageFrontmatterSchema,
    // Fumadocs' own MDX setup, plus the language of each code block as a class on its <code>,
    // which the blog's code blocks show in their header (components/blog/code-block.tsx), and
    // links to turno browser's pages pointed at its site (lib/rehype-other-site.ts).
    mdxOptions: applyMdxPreset({
      rehypeCodeOptions: { ...rehypeCodeDefaultOptions, addLanguageClass: true },
      rehypePlugins: [rehypeOtherSite],
    }),
    // The processed Markdown of each page feeds llms.txt and the "copy as Markdown" button.
    postprocess: { includeProcessedMarkdown: true },
  },
});

export const source = loader({
  baseUrl: "/",
  source: content.toFumadocsSource(),
  i18n,
  plugins: ({ typedPlugin }) => [
    lucideIconsPlugin(),
    // The versions of a product folder, newest first by semver: a new release page is one new
    // file, with no meta.json to keep in order. Under the product's folder, the number is the name.
    typedPlugin({
      name: "release-order",
      transformPageTree: {
        folder(node) {
          const versionOf = (child: PageTree.Node) => {
            const file = child.type === "page" && child.$ref ? this.storage.read(child.$ref) : undefined;
            return file?.format === "page" ? file.data.version : undefined;
          };
          if (!node.children.some(versionOf)) return node;
          const children = node.children
            .map((child) => {
              const version = versionOf(child);
              return version ? { ...child, name: version } : child;
            })
            .sort((a, b) => compareVersions(versionOf(b) ?? "0.0.0", versionOf(a) ?? "0.0.0"));
          return { ...node, children };
        },
      },
    }),
    // The posts of the blog, newest first by the day they were published, then by title: a new
    // post is one new file. The index stays on top.
    typedPlugin({
      name: "post-order",
      transformPageTree: {
        folder(node) {
          const postOf = (child: PageTree.Node) => {
            const file = child.type === "page" && child.$ref ? this.storage.read(child.$ref) : undefined;
            return file?.format === "page" && file.data.tags && file.data.date ? { date: file.data.date, title: file.data.title } : undefined;
          };
          if (!node.children.some(postOf)) return node;
          const posts = node.children.filter(postOf).sort((a, b) => {
            const x = postOf(a)!;
            const y = postOf(b)!;
            return y.date.localeCompare(x.date) || x.title.localeCompare(y.title);
          });
          return { ...node, children: [...node.children.filter((child) => !postOf(child)), ...posts] };
        },
      },
    }),
  ],
});

export type SourcePage = NonNullable<ReturnType<typeof source.getPage>>;

/** The line under a page's description: when a release came out, or when a post was published and by whom. */
function dateLine(data: SourcePage["data"]): string {
  if (data.tags && data.date) {
    const updated = lastChange(data);
    return `\nPublished ${data.date} by ${AUTHOR.name}.${updated ? ` Updated ${updated}.` : ""}\n`;
  }
  return data.date ? `\nReleased ${data.date}.\n` : "";
}

/** llms.txt, llms-full.txt and one Markdown file per page (app/llms.*). */
export const docsLlms = llms(source, {
  renderPage: async (page) => `# ${page.data.title} (${page.url})

${page.data.description ?? ""}
${dateLine(page.data)}
${await page.data.getText("processed")}`,
});
