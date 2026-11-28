import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSection, renderPage } from "./release-pages.mjs";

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
- ddddddd: \`turno help\` lists [the docs](https://turno.wimo.dev/docs/cli).`;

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
    version: "0.12.0",
    date: "2026-12-01",
    section: BROWSER,
    withTags: ["turno-cli@0.6.3"],
  });
  assert.match(page, /^---\ntitle: turno-browser 0\.12\.0\ndescription: "Shared feature\."\nproduct: browser\n/);
  assert.match(page, /\nwith: \["turno-cli@0\.6\.3"\]\n---\n/);
  assert.match(page, /<Upgrade>\n\nBehavior change: the old flag is gone\./);
  assert.match(page, /## Changes\n\n- Shared feature\. It is on by default\.\n- Behavior change/);
  // A changeset written as a list gives one item per line, not a bullet holding a bullet.
  assert.match(page, /## Fixes\n\n- A fix that is a list\.\n- A second fix\.\n$/);
});

test("the CLI page leaves shared changesets to the browser page and links it", () => {
  const page = renderPage({
    product: "cli",
    title: "turno",
    version: "0.6.3",
    date: "2026-12-01",
    section: CLI,
    withTags: ["turno-browser@0.12.0"],
    shared: new Set(parseSection(BROWSER).minor.map((e) => e.hash)),
    sibling: { title: "turno-browser", product: "browser", version: "0.12.0" },
  });
  assert.doesNotMatch(page, /Shared feature/);
  assert.match(page, /It goes with \[turno-browser 0\.12\.0\]\(\/releases\/browser\/0-12-0\)\./);
  assert.match(page, /\*\*Update `turno-cli` and `turno-browser` together\*\*/);
  // Only patch entries: they are the version's changes, with site links as paths.
  assert.match(page, /## Changes\n\n- `turno help` lists \[the docs\]\(\/docs\/cli\)\.\n$/);
});
