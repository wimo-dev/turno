import { pageSchema } from "fumadocs-core/source/schema";
import { type PostFrontmatter, postFields } from "./blog-frontmatter";
import { type ReleaseFrontmatter, releaseFields, type Schema } from "./release-frontmatter";

/*
 * The page schema of the whole content folder, checked when each file is compiled. lib/source.ts
 * evaluates this module at build time outside Next, so it imports packages and relative files
 * only, never `@/`.
 */

type BasePage = NonNullable<(typeof pageSchema)["~standard"]["types"]>["output"];

/** Every page's frontmatter: release pages also carry the release fields, posts the post fields. */
type PageFrontmatter = BasePage & Partial<ReleaseFrontmatter> & Partial<PostFrontmatter>;

/** The folders of content whose pages carry fields of their own, and the check of those fields. */
const SECTIONS = { releases: releaseFields, blog: postFields } as const;

/**
 * Fumadocs' own schema, plus the release fields on the pages of content/releases
 * (lib/release-frontmatter.ts) and the post fields on the pages of content/blog
 * (lib/blog-frontmatter.ts). Other pages carry Fumadocs' fields only.
 */
export function pageFrontmatterSchema(ctx: { path: string }): Schema<PageFrontmatter> {
  const path = ctx.path.replaceAll("\\", "/");
  let fields: (typeof SECTIONS)[keyof typeof SECTIONS] | undefined;
  // The file inside its folder without its extension or language: "browser/0-11-0", "faster-snapshots".
  let file = "";
  for (const [name, check] of Object.entries(SECTIONS)) {
    const marker = `/content/${name}/`;
    const at = path.lastIndexOf(marker);
    if (at === -1) continue;
    fields = check;
    file = path.slice(at + marker.length).replace(/(\.[a-z]{2})?\.mdx?$/, "");
  }

  return {
    "~standard": {
      version: 1,
      vendor: "turno-docs",
      async validate(value) {
        const base = await pageSchema["~standard"].validate(value);
        if (base.issues) return { issues: base.issues };
        const page: PageFrontmatter = base.value;
        if (!fields) return { value: page };
        const extra = fields({ ...(value as Record<string, unknown>) }, file);
        if (extra.issues) return { issues: extra.issues };
        return { value: { ...page, ...extra.value } };
      },
    },
  };
}
