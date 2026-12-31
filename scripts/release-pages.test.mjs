import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  mdxText,
  parseSection,
  plainSentence,
  releaseDay,
  renderPage,
  sharedKey,
  isPlatformPackage,
  sitePaths,
  withTagsFor,
} from "./release-pages.mjs";

const BROWSER = `### Minor Changes

- aaaaaaa: Shared feature. It is on by default.
- bbbbbbb: Behavior change: the old flag is gone. Run \`turno-browser set <id>\`.

### Patch Changes

- ccccccc: - A fix that is a list.
  - A second fix.
- Updated dependencies [aaaaaaa]
  - turno-core@0.6.0`;

const CLI = `### Patch Changes

- aaaaaaa: Shared feature. It is on by default.
- ddddddd: \`turno help\` lists [the docs](https://turno-cli.wimo.dev/docs/cli).`;

test("reads the entries of a section with their commit, without Updated dependencies", () => {
  const { minor, patch } = parseSection(BROWSER);
  assert.deepEqual(
    minor.map((e) => e.hash),
    ["aaaaaaa", "bbbbbbb"],
  );
  assert.deepEqual(patch, [{ hash: "ccccccc", text: "- A fix that is a list.\n  - A second fix." }]);
});

const root = new URL("..", import.meta.url);
/** The package.json of every package of the repository, by name. */
const PACKAGES = new Map(
  readdirSync(new URL("packages/", root))
    .filter((dir) => existsSync(new URL(`packages/${dir}/package.json`, root)))
    .map((dir) => JSON.parse(readFileSync(new URL(`packages/${dir}/package.json`, root), "utf8")))
    .map((pkg) => [pkg.name, pkg]),
);
const bump = (name, version) => ({ ...PACKAGES.get(name), version });

test("a page's with leaves out the platform packages, from their real package.json", () => {
  const moved = [
    bump("turno-browser", "0.31.0"),
    bump("turno-browser-native-linux-arm64", "0.31.0"),
    bump("turno-browser-native-linux-x64", "0.31.0"),
  ];
  assert.deepEqual(withTagsFor(moved, "turno-browser"), []);
  const page = renderPage({
    product: "browser",
    title: "turno-browser",
    package: "turno-browser",
    dir: "browser",
    version: "0.31.0",
    date: "2026-12-01",
    section: BROWSER,
    withTags: withTagsFor(moved, "turno-browser"),
  });
  assert.doesNotMatch(page, /\nwith:/);
  // turno-cli declares the systems it runs on, but it is no platform package.
  const withCli = [...moved, bump("turno-cli", "0.16.0")];
  assert.deepEqual(withTagsFor(withCli, "turno-browser"), ["turno-cli@0.16.0"]);
  assert.deepEqual(withTagsFor(withCli, "turno-cli"), ["turno-browser@0.31.0"]);
  const withLibraries = [...withCli, bump("turno-core", "0.8.2"), bump("turno-fonts", "0.1.5")];
  assert.deepEqual(withTagsFor(withLibraries, "turno-browser"), [
    "turno-cli@0.16.0",
    "turno-core@0.8.2",
    "turno-fonts@0.1.5",
  ]);
});

/**
 * Runs scripts/release-pages.mjs as pnpm version-packages does, in a repository of the packages as
 * they are: one commit, then a version change to 0.2.0 of the packages `moves` names. Returns the
 * page drafted at each path asked for. The packages `added` names are left out of that commit, as
 * a package new in the release is; with `repository: false` there is no repository at all. Git
 * ignores the machine's own config, hooks and signing, and none of the variables that point git at
 * an outer repository reaches it.
 */
function draftPages(moves, pages, { repository = true, added = () => false, prefix = "release-pages-", trace } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: tmpdir(),
  };
  for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split("\n"))
    if (name) delete env[name];
  delete env.GIT_TRACE;
  try {
    const config = ["user.name=t", "user.email=t@example.test", "commit.gpgsign=false", "core.hooksPath=/dev/null"];
    const git = (...args) =>
      execFileSync("git", [...config.flatMap((c) => ["-c", c]), ...args], { cwd: dir, env, stdio: "pipe" });
    for (const file of ["release-pages.mjs", "release-plan.mjs", "native-dist.mjs"])
      cpSync(new URL(file, import.meta.url), join(dir, "scripts", file));
    const write = (pkg, version, changelog) => {
      const at = join(dir, "packages", pkg.dir);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "package.json"), `${JSON.stringify({ ...pkg.json, version }, null, 2)}\n`);
      writeFileSync(join(at, "CHANGELOG.md"), changelog);
    };
    const packages = readdirSync(new URL("packages/", root))
      .filter((d) => existsSync(new URL(`packages/${d}/package.json`, root)))
      .map((d) => ({ dir: d, json: JSON.parse(readFileSync(new URL(`packages/${d}/package.json`, root), "utf8")) }));
    for (const pkg of packages) if (!added(pkg.json)) write(pkg, "0.1.0", `# ${pkg.json.name}\n`);
    if (repository) {
      git("init", "-q");
      git("add", "-A");
      git("commit", "-q", "-m", "packages");
    }
    for (const pkg of packages)
      if (moves(pkg.json))
        write(pkg, "0.2.0", `# ${pkg.json.name}\n\n## 0.2.0\n\n### Minor Changes\n\n- aaaaaaa: A change.\n`);
    execFileSync("node", ["scripts/release-pages.mjs"], {
      cwd: dir,
      env: trace ? { ...env, GIT_TRACE: trace } : env,
      stdio: "pipe",
    });
    return pages.map((page) => readFileSync(join(dir, page), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the script drafts a release of turno-browser with its platform packages, with no with", () => {
  const [page] = draftPages(
    (pkg) => pkg.name === "turno-browser" || isPlatformPackage(pkg),
    ["apps/docs/content/releases/browser/0-2-0.mdx"],
  );
  assert.match(page, /^---\ntitle: turno-browser 0\.2\.0\n/);
  assert.doesNotMatch(page, /\nwith:/);
});

test("the script drafts both pages of a release of turno-browser and turno-cli, each with the other", () => {
  const [browser, cli] = draftPages(
    (pkg) => pkg.name === "turno-browser" || pkg.name === "turno-cli" || isPlatformPackage(pkg),
    ["apps/docs/content/releases/browser/0-2-0.mdx", "apps/cli-site/content/releases/cli/0-2-0.mdx"],
  );
  assert.match(browser, /\nwith: \["turno-cli@0\.2\.0"\]\n/);
  assert.match(cli, /^---\ntitle: turno 0\.2\.0\n/);
  assert.match(cli, /\nwith: \["turno-browser@0\.2\.0"\]\n/);
});

test("a package new in the release has no version before it, and its page is drafted", () => {
  const [page] = draftPages((pkg) => pkg.name === "turno-cli", ["apps/cli-site/content/releases/cli/0-2-0.mdx"], {
    added: (pkg) => pkg.name === "turno-cli",
  });
  assert.match(page, /^---\ntitle: turno 0\.2\.0\n/);
});

test("the script drafts the pages from a checkout whose path has a space", () => {
  const [page] = draftPages((pkg) => pkg.name === "turno-browser", ["apps/docs/content/releases/browser/0-2-0.mdx"], {
    prefix: "release pages with space-",
  });
  assert.match(page, /^---\ntitle: turno-browser 0\.2\.0\n/);
});

test("the script reads each package's version at HEAD once", () => {
  const traceDir = mkdtempSync(join(tmpdir(), "release-pages-trace-"));
  try {
    const trace = join(traceDir, "git.log");
    draftPages(
      (pkg) => pkg.name === "turno-browser" || pkg.name === "turno-cli",
      ["apps/docs/content/releases/browser/0-2-0.mdx", "apps/cli-site/content/releases/cli/0-2-0.mdx"],
      { trace },
    );
    // Only the script's git commands: the repository was set up before GIT_TRACE was set.
    const reads = readFileSync(trace, "utf8")
      .split("\n")
      .map((line) => /trace: (?:built-in|exec): git (?:show HEAD:|ls-tree --name-only HEAD -- )(\S+)$/.exec(line)?.[0])
      .filter(Boolean);
    const counts = new Map();
    for (const read of reads) counts.set(read, (counts.get(read) ?? 0) + 1);
    assert.ok(
      reads.some((r) => r.includes("packages/browser/package.json")),
      "the browser version is read at HEAD",
    );
    assert.deepEqual(
      [...counts].filter(([, n]) => n > 1),
      [],
    );
  } finally {
    rmSync(traceDir, { recursive: true, force: true });
  }
});

test("the script stops when git cannot be read, instead of taking every package as moved", () => {
  assert.throws(
    () => draftPages((pkg) => pkg.name === "turno-browser", [], { repository: false }),
    /not a git repository/,
  );
});

test("every public package that is not a platform package is one the sites' release pages know", () => {
  const names = [...PACKAGES.values()]
    .filter((pkg) => !pkg.private && !isPlatformPackage(pkg))
    .map((pkg) => pkg.name)
    .sort();
  assert.ok(names.includes("turno-cli") && names.includes("turno-browser"));
  for (const app of ["docs", "cli-site"]) {
    const source = readFileSync(new URL(`apps/${app}/lib/release-frontmatter.ts`, root), "utf8");
    const block = /export const PACKAGE_DIRS: Record<string, string> = \{\n([^}]*)\}/.exec(source)?.[1] ?? "";
    const known = [...block.matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]).sort();
    assert.deepEqual(
      names.filter((name) => !known.includes(name)),
      [],
      `${app} PACKAGE_DIRS`,
    );
  }
});

test("drafts a page: frontmatter, upgrade, changes and fixes", () => {
  const page = renderPage({
    product: "browser",
    title: "turno-browser",
    package: "turno-browser",
    dir: "browser",
    version: "0.12.0",
    date: "2026-12-01",
    section: BROWSER,
    withTags: ["turno-cli@0.6.3"],
  });
  assert.match(page, /^---\ntitle: turno-browser 0\.12\.0\ndescription: "Shared feature\."\nproduct: browser\n/);
  assert.match(page, /\nwith: \["turno-cli@0\.6\.3"\]\n---\n/);
  // turno-browser's own update comes first, then turno's, which brings it too.
  assert.match(
    page,
    /## Upgrade\n\nUpdate turno-browser with npm, or with the tool that installed it:\n\n```sh\nnpm install --global turno-browser\n```\n\nWith turno, \[`turno upgrade`\]\(https:\/\/turno-cli\.wimo\.dev\/docs\/get-started\/install#update\) brings it too\.\n\nBehavior change: the old flag is gone\./,
  );
  assert.doesNotMatch(page, /<Upgrade>/);
  assert.match(page, /## Changes\n\n- Shared feature\. It is on by default\.\n- Behavior change/);
  // A changeset written as a list gives one item per line, not a bullet holding a bullet.
  assert.match(
    page,
    /## Fixes\n\n- A fix that is a list\.\n- A second fix\.\n\n## Links\n\n- Full changelog: \[turno-browser\]\(https:\/\/github\.com\/wimo-dev\/turno-browser\/blob\/turno-browser%400\.12\.0\/packages\/browser\/CHANGELOG\.md\)\.\n$/,
  );
});

test("the CLI page leaves shared changesets to the browser page and links it", () => {
  const page = renderPage({
    product: "cli",
    title: "turno",
    package: "turno-cli",
    dir: "turno",
    version: "0.6.3",
    date: "2026-12-01",
    section: CLI,
    withTags: ["turno-browser@0.12.0"],
    shared: new Set(parseSection(BROWSER).minor.map(sharedKey)),
    sibling: { title: "turno-browser", product: "browser", version: "0.12.0" },
  });
  assert.doesNotMatch(page, /Shared feature/);
  // The browser page is on turno browser's site.
  assert.match(
    page,
    /It goes with \[turno-browser 0\.12\.0\]\(https:\/\/turno\.wimo\.dev\/releases\/browser\/0-12-0\)\./,
  );
  assert.match(page, /\*\*Update `turno-cli` and `turno-browser` together\*\*/);
  // Only patch entries: they are the version's changes, with links to turno's site as paths.
  assert.match(page, /<Upgrade>/);
  assert.match(page, /## Changes\n\n- `turno help` lists \[the docs\]\(\/docs\/cli\)\.\n\n## Links/);
});

/** The CLI page of a release that goes with a turno-browser release, from the two sections. */
function cliPage(cliSection, browserSection) {
  const shared = new Set(
    Object.values(parseSection(browserSection))
      .flat()
      .filter((e) => e.hash)
      .map(sharedKey),
  );
  return renderPage({
    product: "cli",
    title: "turno",
    package: "turno-cli",
    dir: "turno",
    version: "0.14.0",
    date: "2026-12-20",
    section: cliSection,
    withTags: ["turno-browser@0.14.0"],
    shared,
    sibling: { title: "turno-browser", product: "browser", version: "0.14.0" },
  });
}

test("the CLI page keeps its own entry when its commit also has a different browser entry", () => {
  // One commit adds a changeset per package: same hash, each with its own text.
  const browser = "### Minor Changes\n\n- 7c84f63: Browser gets the pace log.";
  const cli =
    "### Minor Changes\n\n- 7c84f63: `turno pace` shows the pace log.\n\n### Patch Changes\n\n- c00f201: Fix the update check.";
  const page = cliPage(cli, browser);
  assert.doesNotMatch(page, /Browser gets the pace log/);
  assert.match(page, /## Changes\n\n- `turno pace` shows the pace log\.\n/);
  assert.match(page, /## Fixes\n\n- Fix the update check\.\n/);
  // The page still links the browser page and takes its description from its own entry.
  assert.match(page, /description: "turno pace shows the pace log\."/);
  assert.match(page, /It goes with \[turno-browser 0\.14\.0\]/);
  // A patch entry that shares the browser's commit but not its text is kept as well.
  const patch = cliPage(
    "### Patch Changes\n\n- c00f201: Fix the update check.",
    "### Patch Changes\n\n- c00f201: Fix the browser start.",
  );
  assert.match(patch, /## Changes\n\n- Fix the update check\.\n/);
  assert.doesNotMatch(patch, /Fix the browser start/);
});

test("the CLI page does not list an entry that has the same commit and text in the browser section", () => {
  const text = "- 7c84f63: Both packages get the pace log.";
  const page = cliPage(
    `### Minor Changes\n\n${text}\n\n### Patch Changes\n\n- c00f201: Fix the update check.`,
    `### Minor Changes\n\n${text}`,
  );
  assert.doesNotMatch(page, /Both packages get the pace log/);
  // Only the CLI's own entry is left, and the page still goes with the browser page.
  assert.match(page, /## Changes\n\n- Fix the update check\.\n\n## Links/);
  assert.match(page, /It goes with \[turno-browser 0\.14\.0\]/);
  // The key tells the hash apart from the text: the same hash with other text is not shared.
  assert.notEqual(sharedKey({ hash: "7c84f63", text: "a" }), sharedKey({ hash: "7c84f63", text: "b" }));
});

test("only a turno-cli page asks to update turno-cli and turno-browser together", () => {
  const together = /Update `turno-cli` and `turno-browser` together/;
  const browser = (section) =>
    renderPage({
      product: "browser",
      title: "turno-browser",
      package: "turno-browser",
      dir: "browser",
      version: "0.12.0",
      date: "2026-12-01",
      section,
      withTags: ["turno-cli@0.6.3"],
    });
  // A turno-browser page released with turno-cli: its Upgrade block has its own items only, and
  // without any it has no Upgrade block.
  const withUpgrade = browser(BROWSER);
  assert.match(withUpgrade, /## Upgrade\n/);
  assert.doesNotMatch(withUpgrade, together);
  const without = browser("### Patch Changes\n\n- eeeeeee: A fix.");
  assert.doesNotMatch(without, together);
  assert.doesNotMatch(without, /## Upgrade/);
  // The turno-cli page of the same release keeps it.
  const cli = renderPage({
    product: "cli",
    title: "turno",
    package: "turno-cli",
    dir: "turno",
    version: "0.6.3",
    date: "2026-12-01",
    section: CLI,
    withTags: ["turno-browser@0.12.0"],
  });
  assert.match(cli, together);
});

test("a page writes links to its own product's site as paths, and keeps the other site's", () => {
  const text = "[a](https://turno-cli.wimo.dev/docs/x) [b](https://turno.wimo.dev/docs/browser/y)";
  assert.equal(sitePaths(text, "cli"), "[a](/docs/x) [b](https://turno.wimo.dev/docs/browser/y)");
  assert.equal(sitePaths(text, "browser"), "[a](https://turno-cli.wimo.dev/docs/x) [b](/docs/browser/y)");
});

test("escapes what MDX would read as JSX, outside code", () => {
  assert.equal(mdxText("set <id> to {x}, `set <id> {x}`"), "set \\<id> to \\{x}, `set <id> {x}`");
  assert.equal(mdxText("```sh\nturno <id>\n```"), "```sh\nturno <id>\n```");
});

test("a description keeps the underscores of a name", () => {
  assert.equal(plainSentence("`browser_act` is _new_: more."), "browser_act is new.");
});

test("a turno-browser version with only patch entries lists them as fixes", () => {
  const page = renderPage({
    product: "browser",
    title: "turno-browser",
    package: "turno-browser",
    dir: "browser",
    version: "0.12.1",
    date: "2026-12-01",
    section: "### Patch Changes\n\n- eeeeeee: A fix.",
  });
  assert.match(page, /## Fixes\n\n- A fix\.\n/);
  assert.doesNotMatch(page, /## Changes/);
});

test("dates the release in UTC by default, and never after the UTC day", () => {
  const lateUtc = new Date("2026-12-01T23:30:00Z");
  assert.equal(releaseDay(lateUtc, "UTC"), "2026-12-01");
  assert.equal(releaseDay(lateUtc, "Pacific/Auckland"), "2026-12-01");
  assert.equal(releaseDay(new Date("2026-12-02T01:00:00Z"), "America/Los_Angeles"), "2026-12-01");
});

test("escapes the opening paragraph, which loses its code marks", () => {
  const page = renderPage({
    product: "browser",
    title: "turno-browser",
    package: "turno-browser",
    dir: "browser",
    version: "0.18.0",
    date: "2026-12-13",
    section: "### Minor Changes\n\n- aaaaaaa: `x` (`turno-browser set <id> {a} \\d`) does it.",
  });
  assert.match(page, /\n\nx \(turno-browser set \\<id> \\{a} \\\\d\) does it\.\n/);
  assert.match(page, /description: "x \(turno-browser set <id> \{a} \\\\d\) does it\."/);
});
