import assert from "node:assert/strict";
import { test } from "node:test";
import { mdxText, parseSection, plainSentence, releaseDay, renderPage, sitePaths } from "./release-pages.mjs";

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
    /## Fixes\n\n- A fix that is a list\.\n- A second fix\.\n\n## Links\n\n- Full changelog: \[turno-browser\]\(https:\/\/github\.com\/wimo-dev\/turno\/blob\/turno-browser%400\.12\.0\/packages\/browser\/CHANGELOG\.md\)\.\n$/,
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
    shared: new Set(parseSection(BROWSER).minor.map((e) => e.hash)),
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
