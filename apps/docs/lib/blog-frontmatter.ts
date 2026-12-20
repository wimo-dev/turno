import { pageSchema } from "fumadocs-core/source/schema";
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
  design: "Design",
} as const;

export type Tag = keyof typeof TAGS;

/** A change to a post after it was published: the day, and one sentence that says what changed. */
export interface PostChange {
  /** YYYY-MM-DD; not before the post's `date` nor after the day of the build (UTC), or the build fails. */
  date: string;
  note: string;
}

/** The headline number of a post, shown big on the list of posts and on the social card. */
export interface PostStat {
  /** At most 8 characters: `2x`, `14.5k`, `-38%`. */
  value: string;
  /** At most 60 characters: what the number is. */
  label: string;
}

export interface PostFrontmatter {
  /** YYYY-MM-DD, the day the post was published. */
  date: string;
  /** What changed in the post after it was published, oldest first. */
  changes?: PostChange[];
  tags: Tag[];
  /** The product the post is about; none when it is about both or neither. */
  product?: Product;
  /** The releases the post is about, as git tags: `turno-browser@0.12.1`. */
  releases?: string[];
  /** YYYY-MM-DD, the day the post's numbers were measured; always with `method`. */
  measured?: string;
  /** Where the method of the measurement is: a site path (`/docs/...`) or an https:// URL. */
  method?: string;
  /** The machine and versions the numbers were measured on; only with `measured`. */
  environment?: string;
  stat?: PostStat;
}

/** The day a post last changed: its last change's, or none when it has not changed since it was published. */
export function lastChange(data: { changes?: PostChange[] }): string | undefined {
  return data.changes?.at(-1)?.date;
}

const STAT_VALUE_MAX = 8;
const STAT_LABEL_MAX = 60;
const ENVIRONMENT_MAX = 120;

/** The fields of a post's own, read by lib/blog.ts and the blog's pages. */
const POST_FIELDS = new Set(["date", "changes", "tags", "product", "releases", "measured", "method", "environment", "stat"]);

/**
 * Every key a post's frontmatter may have: Fumadocs' own page fields (title, description and the
 * rest of its page schema, which lib/page-frontmatter.ts checks first) and the post fields.
 * `author` and `updated` are left out on purpose: each fails with its own message below.
 */
const KNOWN_FIELDS = new Set([...Object.keys(pageSchema.shape), ...POST_FIELDS]);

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
  // A key the site does not read would be ignored without a word, so it fails instead.
  for (const key of Object.keys(value)) {
    if (KNOWN_FIELDS.has(key) || key === "author" || key === "updated") continue;
    if (key === "draft") fail("draft", "is not a field: there is no draft flag, so an unfinished post stays on its branch until it is ready");
    else fail(key, `is not a field of a post: use only ${[...POST_FIELDS].join(", ")} besides title and description (docs/BLOG.md)`);
  }
  const date = dayOf(value.date);
  const measured = dayOf(value.measured);
  const { description, tags, product, releases, method, environment, stat, changes } = value;
  const day = (field: string, v: unknown): string | undefined => {
    if (typeof v === "string" && isDay(v)) return v;
    fail(field, "must be a day written YYYY-MM-DD, like 2026-11-28");
    return undefined;
  };

  if (value.author !== undefined) fail("author", `is not a field: every post is by ${AUTHOR.name}`);
  if (typeof description !== "string" || !description.trim()) fail("description", "is required: one or two sentences that say what the post finds");
  const published = day("date", date);
  const today = new Date().toISOString().slice(0, 10);
  if (published && published > today) fail("date", `is ${published}, after the day of this build (${today}, UTC): a post is published on its date, not before`);
  if (value.updated !== undefined) fail("updated", 'is not a field: list what changed and when in "changes" (docs/BLOG.md)');
  const changeList = postChanges(changes, published, today, fail);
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
  if (environment !== undefined) {
    if (typeof environment !== "string" || !environment.trim() || environment.length > ENVIRONMENT_MAX) {
      fail("environment", `must be the machine and versions the numbers were measured on, at most ${ENVIRONMENT_MAX} characters`);
    } else if (measured === undefined) fail("environment", 'goes with "measured": the day the numbers were taken on that machine');
  }
  if (stat !== undefined) postStatIssues(stat, fail);
  if (issues.length) return { issues };

  return {
    value: {
      date: published as string,
      tags: tags as Tag[],
      ...(changeList ? { changes: changeList } : {}),
      ...(product !== undefined ? { product: product as Product } : {}),
      ...(releases !== undefined ? { releases: releases as string[] } : {}),
      ...(measured !== undefined ? { measured: measured as string, method: method as string } : {}),
      ...(environment !== undefined ? { environment: (environment as string).trim() } : {}),
      ...(stat !== undefined ? { stat: { value: (stat as PostStat).value, label: (stat as PostStat).label } } : {}),
    },
  };
}

/** The changes of a post, checked: each a day not before `date` nor after today (UTC), oldest first, with one sentence. */
function postChanges(
  value: unknown,
  published: string | undefined,
  today: string,
  fail: (field: string, message: string) => void,
): PostChange[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    fail("changes", 'must be a list of { date, note }, each the day the change was made (YYYY-MM-DD) and one sentence, like [{ date: <day of the change>, note: "The table now has the 3x screen." }], or left out');
    return undefined;
  }
  const list: PostChange[] = [];
  value.forEach((entry: unknown, i) => {
    const where = `changes[${i}]`;
    if (typeof entry !== "object" || entry === null) {
      fail("changes", `${where} must be { date, note }`);
      return;
    }
    const { date, note, ...rest } = entry as Record<string, unknown>;
    const day = dayOf(date);
    for (const key of Object.keys(rest)) fail("changes", `${where} has "${key}", which is not a field: only date and note`);
    if (typeof day !== "string" || !isDay(day)) fail("changes", `${where}.date must be the day the change was made, written YYYY-MM-DD`);
    else if (day > today) fail("changes", `${where}.date is ${day}, after the day of this build (${today}, UTC): a change is dated the day it was made, not before`);
    else if (published && day < published) fail("changes", `${where}.date is ${day}, before the post was published (${published})`);
    else if (list.length && day < list.at(-1)!.date) fail("changes", `${where}.date is ${day}, before the change above it: list the changes oldest first`);
    // One sentence: one line that ends with a period. A period inside is allowed, since "vs." or
    // "e.g." cannot be told from the end of a sentence by a pattern.
    if (typeof note !== "string" || !note.trim() || /\n/.test(note.trim()) || !/[.!?]$/.test(note.trim())) {
      fail("changes", `${where}.note must be one sentence that says what changed, ending with a period`);
    }
    if (typeof day === "string" && typeof note === "string") list.push({ date: day, note: note.trim() });
  });
  return list;
}

/** The headline number: a short value and a short label, both as text. */
function postStatIssues(value: unknown, fail: (field: string, message: string) => void) {
  const example = 'like { value: "2x", label: "where the box landed on a Retina screen" }';
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("stat", `must be { value, label }, ${example}`);
    return;
  }
  const { value: shown, label, ...rest } = value as Record<string, unknown>;
  for (const key of Object.keys(rest)) fail("stat", `has "${key}", which is not a field: only value and label`);
  if (typeof shown !== "string" || !shown.trim() || shown.length > STAT_VALUE_MAX) {
    fail("stat", `value must be text of at most ${STAT_VALUE_MAX} characters, in quotes: "2x", "14.5k"`);
  }
  if (typeof label !== "string" || !label.trim() || label.length > STAT_LABEL_MAX) {
    fail("stat", `label must be a short phrase of at most ${STAT_LABEL_MAX} characters that says what the number is`);
  }
}
