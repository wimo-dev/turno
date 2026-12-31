#!/usr/bin/env node
// Drafts the site's release page of each product whose version this checkout changed, from the
// product's CHANGELOG section. Runs in `pnpm version-packages`, right after `changeset version`,
// so the "Version packages" pull request carries the drafts; polish them in that pull request
// (the description, the intro, Highlights) before it merges.
//   node scripts/release-pages.mjs
// A product's version "changed" when its package.json differs from the one at HEAD. An existing
// page is never overwritten. Each product's pages go to the app of its own site: turno's to
// apps/cli-site, turno-browser's to apps/docs. The pages and their frontmatter are described in
// docs/RELEASING.md and checked by lib/release-frontmatter.ts of that app when the site builds.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { changelogSection, PAGE_SITES, releaseSlug } from "./release-plan.mjs";

/**
 * The products with release pages: their folder under content/releases, package and title, and
 * the app and site their pages are on (PAGE_SITES in release-plan.mjs).
 */
export const PRODUCTS = [
  { product: "cli", package: "turno-cli", dir: "turno", title: "turno", ...PAGE_SITES.cli },
  { product: "browser", package: "turno-browser", dir: "browser", title: "turno-browser", ...PAGE_SITES.browser },
];

/** Where turno's docs say how to update turno, which also updates turno-browser. */
const CLI_UPDATE = `${PAGE_SITES.cli.site}/docs/get-started/install#update`;
const REPO = "https://github.com/wimo-dev/turno-browser";

/**
 * The entries of a CHANGELOG section by kind, each as { hash, text }: the commit of its
 * changeset and its text with continuation lines. "Updated dependencies" entries are left out.
 */
export function parseSection(section) {
  const out = { major: [], minor: [], patch: [] };
  let kind;
  let entry;
  const flush = () => {
    if (kind && entry && !/^Updated dependencies/.test(entry.text)) {
      out[kind].push({ hash: entry.hash, text: entry.text.trimEnd() });
    }
    entry = undefined;
  };
  for (const line of section.split("\n")) {
    const heading = /^### (Major|Minor|Patch) Changes/.exec(line);
    if (heading) {
      flush();
      kind = heading[1].toLowerCase();
      continue;
    }
    const start = /^- (?:([0-9a-f]{7,40}): )?(.*)$/.exec(line);
    if (start) {
      flush();
      entry = { hash: start[1], text: start[2] };
      continue;
    }
    if (entry) entry.text += `\n${line}`;
  }
  flush();
  return out;
}

/**
 * CHANGELOG text that MDX reads as written: `<` and `{` outside code would open a JSX tag or
 * an expression, so they are escaped there. Code spans and fenced blocks stay as they are.
 */
export function mdxText(text) {
  let fenced = false;
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) return line;
      return line
        .split(/(`[^`]*`)/)
        .map((part, i) => (i % 2 ? part : part.replace(/[<{]/g, (c) => `\\${c}`)))
        .join("");
    })
    .join("\n");
}

/**
 * Links to the site of the page's product become site paths, as the release pages write them.
 * Links to the other product's site stay absolute, since that site is another app.
 */
export function sitePaths(text, product) {
  return text.replaceAll(`${PAGE_SITES[product].site}/`, "/");
}

/**
 * An entry as list items. A changeset whose text is itself a list (`- - a`) gives one item per
 * line of that list, so the page does not show a bullet holding only another bullet.
 */
export function bullet(text) {
  if (!text.startsWith("- ")) return `- ${text}`;
  return text
    .split("\n")
    .map((line) => line.replace(/^ {2}/, ""))
    .join("\n");
}

/** The first sentence of an entry as plain text: no code marks, links as their text. */
export function plainSentence(text) {
  const first = text.replace(/^- /, "").split("\n")[0];
  const plain = first
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*]/g, "")
    .replace(/(^|\s)_+|_+(?=\s|[.,;:]|$)/g, "$1")
    .trim();
  const end = plain.search(/[.:;](\s|$)/);
  const sentence = end === -1 ? plain : plain.slice(0, end);
  return `${sentence.replace(/[,\s]+$/, "")}.`;
}

/**
 * The day the release pages use: today in UTC, or in the time zone `TURNO_RELEASE_TZ` names.
 * Never later than the UTC day, since the site build rejects a date after the day it builds.
 */
export function releaseDay(now = new Date(), timeZone = process.env.TURNO_RELEASE_TZ || "UTC") {
  const utc = now.toISOString().slice(0, 10);
  const local = new Intl.DateTimeFormat("en-CA", { timeZone }).format(now);
  return [local, utc].sort()[0];
}

/**
 * The key of an entry for telling a shared changeset from two that only share a commit: its
 * commit and its text. A changeset that names both packages lands in both CHANGELOGs with the
 * same hash and the same text, but one commit can also add a changeset per package, each with
 * its own text.
 */
export function sharedKey({ hash, text }) {
  return `${hash}\n${text}`;
}

/**
 * The draft page of one product version. `shared` holds the `sharedKey` of the entries that
 * belong to the sibling page (`sibling`: { title, product, version }), released together: a
 * changeset that names both packages lands in both CHANGELOGs with the same hash and text, and
 * only the sibling's page lists it. An entry that has the sibling's hash but its own text is
 * the page's own.
 */
export function renderPage({
  product,
  title,
  package: packageName,
  dir,
  version,
  date,
  section,
  withTags = [],
  shared = new Set(),
  sibling,
}) {
  const all = parseSection(section);
  const own = (entries) => entries.filter((e) => !e.hash || !shared.has(sharedKey(e)));
  const major = own(all.major);
  const minor = own(all.minor);
  const patch = own(all.patch);
  const changes = [...major, ...minor];
  const first = changes[0] ?? patch[0];
  // The sibling's page is on its own product's site.
  const siblingLink =
    sibling &&
    `[${sibling.title} ${sibling.version}](${PAGE_SITES[sibling.product].site}/releases/${sibling.product}/${sibling.version.replace(/\./g, "-")})`;
  const description = first
    ? plainSentence(first.text)
    : sibling
      ? `${title} ${version} goes with ${sibling.title} ${sibling.version}.`
      : `${title} ${version}.`;
  const upgrade = [...changes, ...patch].filter((e) => /Behavior change|migrat/i.test(e.text));
  const bullets = (entries) => entries.map((e) => bullet(mdxText(sitePaths(e.text, product)))).join("\n");
  const front = [
    "---",
    `title: ${title} ${version}`,
    `description: ${JSON.stringify(description)}`,
    `product: ${product}`,
    `version: ${version}`,
    `date: ${date}`,
    ...(withTags.length ? [`with: ${JSON.stringify(withTags)}`] : []),
    "---",
  ].join("\n");
  // The opening paragraph is the description, which lost its code marks: what was code is
  // plain text now, backslashes included.
  const opening = mdxText(description.replace(/\\/g, "\\\\"));
  const intro = [first ? opening : undefined, siblingLink ? `It goes with ${siblingLink}.` : undefined];
  const body = [intro.filter(Boolean).join(" ") || opening];
  // Only turno-cli's page asks to update both together: a turno-browser page's Upgrade block
  // already says that `turno upgrade` brings turno-browser too.
  const together = product === "cli" && withTags.some((t) => t.startsWith("turno-browser@"));
  if (upgrade.length || together) {
    const items = [
      ...(together ? ["**Update `turno-cli` and `turno-browser` together**, as with every release."] : []),
      ...upgrade.map((e) => mdxText(sitePaths(e.text.split("\n")[0], product))),
    ];
    // turno's <Upgrade> block leads with `turno upgrade`. A turno-browser page says first how to
    // update turno-browser on its own, then that turno updates it too.
    const steps =
      product === "browser"
        ? [
            "Update turno-browser with npm, or with the tool that installed it:",
            "```sh\nnpm install --global turno-browser\n```",
            `With turno, [\`turno upgrade\`](${CLI_UPDATE}) brings it too.`,
            ...items,
          ].join("\n\n")
        : `<Upgrade>\n\n${items.join("\n\n")}\n\n</Upgrade>`;
    body.push(`## Upgrade\n\n${steps}`);
  }
  // turno-cli moves by a patch for a feature too, so its patch entries are its changes. For
  // turno-browser a patch entry is a fix.
  const patchHeading = product === "cli" && !changes.length ? "Changes" : "Fixes";
  if (changes.length) body.push(`## Changes\n\n${bullets(changes)}`);
  if (patch.length) body.push(`## ${patchHeading}\n\n${bullets(patch)}`);
  body.push(
    `## Links\n\n- Full changelog: [${packageName}](${REPO}/blob/${encodeURIComponent(`${packageName}@${version}`)}/packages/${dir}/CHANGELOG.md).`,
  );
  return `${front}\n\n${body.join("\n\n")}\n`;
}

/**
 * Whether a package.json is a platform package: a binary for one CPU, which the published
 * turno-browser lists among its optionalDependencies (scripts/native-dist.mjs adds them when it
 * packs). Such a package has no page and no place in the sites' list of packages. turno-cli has
 * an `os` field too, but no `cpu`.
 */
export const isPlatformPackage = (pkg) => Array.isArray(pkg.cpu);

/**
 * The tags for the `with` of a page of `pkg`, from the package.json of each public package the
 * release moves: every other one as `<name>@<version>`, but the platform packages, since the
 * sites' release pages fail the build on a tag they do not know.
 */
export function withTagsFor(moved, pkg) {
  return moved.filter((m) => m.name !== pkg && !isPlatformPackage(m)).map((m) => `${m.name}@${m.version}`);
}

function main() {
  // A path, not the URL's pathname: that keeps percent escapes, so a checkout whose path has a
  // space would read nothing under root.
  const root = fileURLToPath(new URL("..", import.meta.url));
  // A package new in this release has no package.json at ref, so its version there is undefined.
  // Any other failure to read git throws: a version taken as missing would mark every package moved.
  // Each package and ref is read once: the script asks for the same versions several times.
  const versions = new Map();
  const readVersion = (dir, ref) => {
    const path = `packages/${dir}/package.json`;
    if (!ref) return JSON.parse(readFileSync(join(root, path), "utf8")).version;
    const git = (...args) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (!git("ls-tree", "--name-only", ref, "--", path).trim()) return undefined;
    return JSON.parse(git("show", `${ref}:${path}`)).version;
  };
  const versionAt = (dir, ref) => {
    const key = `${dir}\n${ref ?? ""}`;
    if (!versions.has(key)) versions.set(key, readVersion(dir, ref));
    return versions.get(key);
  };
  // Every public package this checkout moves to a new version, for the `with` of each page.
  const moved = readdirSync(join(root, "packages"))
    .filter((dir) => existsSync(join(root, "packages", dir, "package.json")))
    .map((dir) => ({ dir, pkg: JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")) }))
    .filter(({ dir, pkg }) => !pkg.private && pkg.version !== versionAt(dir, "HEAD"))
    .map(({ pkg }) => pkg);
  const date = releaseDay();
  const released = PRODUCTS.filter((p) => versionAt(p.dir) !== versionAt(p.dir, "HEAD"));
  const sectionOf = (p) =>
    changelogSection(readFileSync(join(root, "packages", p.dir, "CHANGELOG.md"), "utf8"), versionAt(p.dir));
  const browser = released.find((p) => p.product === "browser");
  for (const p of released) {
    const version = versionAt(p.dir);
    // The site has pages for x.y.z versions only: a prerelease gets none.
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      console.log(`skip ${p.package}@${version}: a prerelease has no page`);
      continue;
    }
    const file = join(root, p.app, "content/releases", p.product, `${releaseSlug(version)}.mdx`);
    if (existsSync(file)) {
      console.log(`keep ${p.app}/content/releases/${p.product}/${releaseSlug(version)}.mdx: it exists`);
      continue;
    }
    const withTags = withTagsFor(moved, p.package);
    // The CLI page leaves a changeset it shares with turno-browser to the browser page. An entry
    // is shared when the browser section has one with the same hash and text: a commit can also
    // add one changeset per package, and each of those stays on its own package's page.
    const sibling = p.product === "cli" && browser ? { ...browser, version: versionAt(browser.dir) } : undefined;
    const shared = new Set(
      sibling
        ? Object.values(parseSection(sectionOf(browser)))
            .flat()
            .filter((e) => e.hash)
            .map(sharedKey)
        : [],
    );
    const page = renderPage({ ...p, version, date, section: sectionOf(p), withTags, shared, sibling });
    mkdirSync(join(root, p.app, "content/releases", p.product), { recursive: true });
    writeFileSync(file, page);
    console.log(`draft ${p.app}/content/releases/${p.product}/${releaseSlug(version)}.mdx`);
  }
}

// Last, so every declaration above has its value when main() runs.
const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
