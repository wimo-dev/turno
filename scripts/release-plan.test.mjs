import assert from "node:assert/strict";
import { test } from "node:test";
import {
  changelogSection,
  publishOrder,
  releaseNotes,
  releasePagePath,
  releaseSlug,
  strayTarballs,
} from "./release-plan.mjs";

const pkg = (dir, name, dependencies = {}, extra = {}) => ({
  dir,
  manifest: { name, version: "1.0.0", dependencies, ...extra },
});

test("publishes a workspace package before the packages that depend on it", () => {
  const order = publishOrder([
    pkg("browser", "turno-browser", { "turno-core": "workspace:*", "patchright-core": "1.64.3" }),
    pkg("core", "turno-core"),
    pkg("fonts", "turno-fonts"),
    pkg("turno", "turno-cli", { "turno-core": "workspace:*" }, { devDependencies: { "turno-browser": "workspace:*" } }),
  ]);
  assert.deepEqual(order, ["core", "browser", "fonts", "turno"]);
});

test("publishes turno-browser before turno-cli, which needs it only as a dev dependency", () => {
  const order = publishOrder([
    pkg("a-cli", "turno-cli", { "turno-core": "workspace:*" }, { devDependencies: { "turno-browser": "workspace:*" } }),
    pkg("core", "turno-core"),
    pkg("z-browser", "turno-browser", { "turno-core": "workspace:*" }),
  ]);
  assert.deepEqual(order, ["core", "z-browser", "a-cli"]);
});

test("refuses a dependency cycle", () => {
  assert.throws(
    () => publishOrder([pkg("a", "a", { b: "workspace:*" }), pkg("b", "b", { a: "workspace:*" })]),
    /cycle: a -> b -> a/,
  );
});

const CHANGELOG = `# turno-cli

## 0.3.0

### Minor Changes

- abc1234: New thing.

## 0.2.0

### Minor Changes

- def5678: Old thing.
`;

test("a release page lives under its product, with a slug without dots", () => {
  assert.equal(releaseSlug("0.3.0"), "0-3-0");
  assert.equal(releaseSlug("1.2.0-next.0"), "1-2-0-next-0");
  assert.equal(releasePagePath("turno-browser", "0.11.0"), "/releases/browser/0-11-0");
  assert.equal(releasePagePath("turno-cli", "0.6.2"), "/releases/cli/0-6-2");
  assert.equal(releasePagePath("turno-core", "0.5.0"), undefined);
});

test("takes one version's section of a CHANGELOG", () => {
  assert.equal(changelogSection(CHANGELOG, "0.3.0"), "### Minor Changes\n\n- abc1234: New thing.");
  assert.equal(changelogSection(CHANGELOG, "0.2.0"), "### Minor Changes\n\n- def5678: Old thing.");
  assert.equal(changelogSection(CHANGELOG, "9.9.9"), "");
});

test("release notes link the release page on its product's site, or the list when the version has none", () => {
  const withPage = releaseNotes({ changelog: CHANGELOG, name: "turno-cli", version: "0.3.0", hasPage: true });
  assert.match(withPage, /^What's new in turno-cli 0\.3\.0: https:\/\/turno-cli\.wimo\.dev\/releases\/cli\/0-3-0\n/);
  assert.match(withPage, /- abc1234: New thing\./);
  assert.doesNotMatch(withPage, /Old thing/);
  const browser = releaseNotes({ changelog: "", name: "turno-browser", version: "0.21.1", hasPage: true });
  assert.match(
    browser,
    /^What's new in turno-browser 0\.21\.1: https:\/\/turno\.wimo\.dev\/releases\/browser\/0-21-1\n/,
  );
  const without = releaseNotes({ changelog: "", name: "turno-core", version: "0.1.2", hasPage: false });
  assert.match(
    without,
    /^Every release of turno: https:\/\/turno-cli\.wimo\.dev\/releases\/cli\n\nSee CHANGELOG\.md\./,
  );
  const prerelease = releaseNotes({ changelog: "", name: "turno-browser", version: "0.22.0-next.0", hasPage: false });
  assert.match(prerelease, /^Every release of turno-browser: https:\/\/turno\.wimo\.dev\/releases\/browser\n/);
});

test("a tarball in the out folder that the plan does not list stops the plan", () => {
  const plan = [{ tarball: "turno-core-1.0.0.tgz" }, { tarball: "turno-browser-1.0.0.tgz" }];
  const files = ["turno-browser-1.0.0.tgz", "turno-core-1.0.0.tgz", "turno-core-1.0.0.cdx.json", "plan.json"];
  assert.deepEqual(strayTarballs(plan, files), []);
  assert.deepEqual(strayTarballs(plan, [...files, "turno-core-0.9.0.tgz", "a.tgz"]), ["a.tgz", "turno-core-0.9.0.tgz"]);
});
