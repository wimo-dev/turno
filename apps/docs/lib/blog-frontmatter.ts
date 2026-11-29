import { type Issue, isDay, PACKAGE_DIRS, PRODUCTS, type Product, parseTag, type Result } from "./release-frontmatter";

/*
 * The frontmatter of the posts in content/blog, checked when each file is compiled, so a wrong
 * value fails the build with the file and the field (lib/page-frontmatter.ts). lib/source.ts
 * evaluates this module at build time outside Next, so it imports packages and relative files
 * only, never `@/`. How to write a post: docs/BLOG.md.
 */

/** The only author of the blog. A post has no author field, so it cannot name anyone else. */
export const AUTHOR = { name: "William Monroy", url: "https://wimo.dev" } as const;

/** The tags a post can carry, with the name a reader sees. A new tag is one more line here. */
export const TAGS = {
  performance: "Performance",
  debugging: "Debugging",
  benchmarks: "Benchmarks",
  research: "Research",
} as const;

export type Tag = keyof typeof TAGS;

export interface PostFrontmatter {
  /** YYYY-MM-DD, the day the post was published. */
  date: string;
  /** YYYY-MM-DD, the day the post last changed in substance; not before `date`. */
  updated?: string;
  tags: Tag[];
  /** The product the post is about; none when it is about both or neither. */
  product?: Product;
  /** The releases the post is about, as git tags: `turno-browser@0.12.1`. */
  releases?: string[];
  /** YYYY-MM-DD, the day the post's numbers were measured; always with `method`. */
  measured?: string;
  /** Where the method of the measurement is: a site path (`/docs/...`) or an https:// URL. */
  method?: string;
}

/** A post's file name: kebab-case, the slug of its URL. */
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The day as written, also when the YAML parser read an unquoted day as a Date. */
const dayOf = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : value);

/**
 * The post fields of a page of content/blog, by its file there without the extension or the
 * language (`faster-snapshots`); none on the index page. Posts sit directly in content/blog.
 */
export function postFields(value: Record<string, unknown>, file: string): Result<Partial<PostFrontmatter>> {
  if (file === "index") return { value: {} };
  if (file.includes("/")) return { issues: [{ message: `a post lives in content/blog/<slug>.mdx, with no folder, not content/blog/${file}` }] };
  if (/^\d{4}-\d{2}-\d{2}/.test(file)) {
    return { issues: [{ message: `the file name content/blog/${file} starts with a date: name the file after the post and put the day in "date"` }] };
  }
  if (!SLUG.test(file)) {
    return { issues: [{ message: `the file name content/blog/${file} must be lowercase letters and digits joined by single dashes, like faster-snapshots.mdx` }] };
  }

  const issues: Issue[] = [];
  const fail = (field: string, message: string) => issues.push({ message, path: [field] });
  const date = dayOf(value.date);
  const updated = dayOf(value.updated);
  const measured = dayOf(value.measured);
  const { description, tags, product, releases, method } = value;
  const day = (field: string, v: unknown): string | undefined => {
    if (typeof v === "string" && isDay(v)) return v;
    fail(field, "must be a day written YYYY-MM-DD, like 2026-11-28");
    return undefined;
  };

  if (value.author !== undefined) fail("author", `is not a field: every post is by ${AUTHOR.name}`);
  if (typeof description !== "string" || !description.trim()) fail("description", "is required: one sentence that says what the post finds");
  const published = day("date", date);
  const changed = updated === undefined ? undefined : day("updated", updated);
  if (changed && published && changed < published) fail("updated", `is ${changed}, before the post was published (${published})`);
  const tagNames = Object.keys(TAGS);
  if (!Array.isArray(tags) || tags.length === 0) fail("tags", `must list at least one of ${tagNames.join(", ")}`);
  else {
    for (const tag of tags) if (typeof tag !== "string" || !(tag in TAGS)) fail("tags", `"${String(tag)}" is not one of ${tagNames.join(", ")}`);
    if (new Set(tags).size !== tags.length) fail("tags", "lists a tag twice");
  }
  if (product !== undefined && !(typeof product === "string" && product in PRODUCTS)) {
    fail("product", `must be one of ${Object.keys(PRODUCTS).join(", ")}, or left out for a post about both or neither`);
  }
  if (releases !== undefined) {
    if (!Array.isArray(releases)) fail("releases", 'must be a list of git tags, like ["turno-browser@0.12.1"]');
    else
      for (const tag of releases)
        if (typeof tag !== "string" || !parseTag(tag))
          fail("releases", `"${String(tag)}" is not <package>@<x.y.z> for a published package (${Object.keys(PACKAGE_DIRS).join(", ")})`);
  }
  // The day of the numbers and the way they were taken go together, or the numbers cannot be checked.
  if (measured !== undefined) day("measured", measured);
  if (method !== undefined && !(typeof method === "string" && (/^\/[^/]/.test(method) || /^https:\/\/\S+$/.test(method)))) {
    fail("method", "must be a path on this site (/docs/...) or an https:// URL");
  }
  if (measured !== undefined && method === undefined) fail("method", 'is required with "measured": where the method of the measurement is');
  if (method !== undefined && measured === undefined) fail("measured", 'is required with "method": the day the numbers were measured');
  if (issues.length) return { issues };

  return {
    value: {
      date: published as string,
      tags: tags as Tag[],
      ...(updated !== undefined ? { updated: updated as string } : {}),
      ...(product !== undefined ? { product: product as Product } : {}),
      ...(releases !== undefined ? { releases: releases as string[] } : {}),
      ...(measured !== undefined ? { measured: measured as string, method: method as string } : {}),
    },
  };
}
