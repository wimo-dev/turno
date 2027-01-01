import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  changelogSection,
  packageSbom,
  publishOrder,
  releaseNotes,
  releasePagePath,
  releaseSlug,
  SBOM_ARGS,
  sbomRootProblem,
  strayTarballs,
} from "./release-plan.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = join(here, "..");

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

/** The folder and package.json of every public package, as release-plan.mjs reads them. */
const PUBLIC = readdirSync(join(root, "packages"))
  .filter((dir) => existsSync(join(root, "packages", dir, "package.json")))
  .map((dir) => ({ dir, pkg: JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")) }))
  .filter(({ pkg }) => !pkg.private);

// The SBOM the release attaches, from the pnpm this checkout pins and the arguments the release
// passes: a pnpm whose output names another root fails here before it reaches a release.
for (const { dir, pkg } of PUBLIC) {
  test(`the SBOM of ${pkg.name} has the package as its root component`, () => {
    const sbom = packageSbom(join(root, "packages", dir));
    const component = JSON.parse(sbom).metadata.component;
    assert.deepEqual([component.name, component.version], [pkg.name, pkg.version]);
    assert.equal(sbomRootProblem(sbom, pkg), undefined);
  });
}

test("RELEASING.md remakes an SBOM with the arguments the release passes", () => {
  const doc = readFileSync(join(root, "docs/RELEASING.md"), "utf8");
  assert.ok(doc.includes(`(cd packages/<folder> && pnpm ${SBOM_ARGS.join(" ")}) >`), SBOM_ARGS.join(" "));
});

test("the SBOM of a package lists only what that package depends on", () => {
  const core = PUBLIC.find(({ pkg }) => pkg.name === "turno-core");
  assert.ok(core, "turno-core is a public package");
  assert.deepEqual(
    Object.keys({ ...core.pkg.dependencies, ...core.pkg.optionalDependencies }),
    [],
    "turno-core has no dependencies",
  );
  const sbom = JSON.parse(packageSbom(join(root, "packages", core.dir)));
  assert.deepEqual(sbom.components ?? [], []);
});

test("each check of an SBOM's root refuses what only it catches", () => {
  const pkg = { name: "turno-core", version: "1.2.3" };
  const purl = "pkg:npm/turno-core@1.2.3";
  const sbom = (change = (doc) => doc) =>
    JSON.stringify(
      change({
        metadata: { component: { name: "turno-core", version: "1.2.3", purl, "bom-ref": purl } },
        dependencies: [{ ref: purl, dependsOn: [] }],
      }),
    );
  const root = (fields) => (doc) => ({ ...doc, metadata: { component: { ...doc.metadata.component, ...fields } } });
  assert.equal(sbomRootProblem(sbom(), pkg), undefined);
  const cases = [
    ["no root", (doc) => ({ ...doc, metadata: {} }), "it has no root component"],
    [
      "the workspace as the root",
      root({
        name: "turno-monorepo",
        version: "0.0.0",
        purl: "pkg:npm/turno-monorepo@0.0.0",
        "bom-ref": "pkg:npm/turno-monorepo@0.0.0",
      }),
      "its root component is turno-monorepo@0.0.0, not turno-core@1.2.3",
    ],
    [
      "the right name at another version",
      root({ version: "1.2.4" }),
      "its root component is turno-core@1.2.4, not turno-core@1.2.3",
    ],
    [
      "another purl with the right bom-ref",
      root({ purl: "pkg:npm/turno-monorepo@0.0.0" }),
      "its root purl is pkg:npm/turno-monorepo@0.0.0, not pkg:npm/turno-core@1.2.3",
    ],
    [
      "the right purl with another bom-ref",
      root({ "bom-ref": "pkg:npm/turno-monorepo@0.0.0" }),
      "its root bom-ref is pkg:npm/turno-monorepo@0.0.0, not pkg:npm/turno-core@1.2.3",
    ],
    [
      "no graph entry for the root",
      (doc) => ({ ...doc, dependencies: [{ ref: "pkg:npm/turno-monorepo@0.0.0", dependsOn: [] }] }),
      "its dependency graph has no entry for pkg:npm/turno-core@1.2.3",
    ],
  ];
  for (const [what, change, problem] of cases) assert.equal(sbomRootProblem(sbom(change), pkg), problem, what);
});

test("a scoped package's root is its group and name, as CycloneDX writes it", () => {
  const pkg = { name: "@turno/fonts", version: "0.1.4" };
  const purl = "pkg:npm/%40turno/fonts@0.1.4";
  const sbom = (component) =>
    JSON.stringify({
      metadata: { component: { version: "0.1.4", purl, "bom-ref": purl, ...component } },
      dependencies: [{ ref: purl, dependsOn: [] }],
    });
  assert.equal(sbomRootProblem(sbom({ group: "@turno", name: "fonts" }), pkg), undefined);
  assert.equal(
    sbomRootProblem(sbom({ name: "fonts" }), pkg),
    "its root component is fonts@0.1.4, not @turno/fonts@0.1.4",
  );
  assert.equal(
    sbomRootProblem(sbom({ group: "@other", name: "fonts" }), pkg),
    "its root component is @other/fonts@0.1.4, not @turno/fonts@0.1.4",
  );
});

/**
 * Runs scripts/release-plan.mjs as the release's build job does, from a copy in a workspace whose
 * path has a space: a private package, and one public package that npm never has, so the plan
 * packs it, makes its SBOM with the real pnpm and checks the SBOM's root. `npm` is a stand-in that
 * answers E404, as npm does for a version it does not have. With `workspaceRoot`, `pnpm sbom`
 * names the workspace as the root, as pnpm did without `--filter .`; every other pnpm command is
 * the real one. Returns the out folder's files and the script's output, or the error it stopped with.
 */
function runPlan(t, { workspaceRoot = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release plan with space-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "scripts"));
  for (const file of ["release-plan.mjs", "native-dist.mjs"])
    copyFileSync(join(here, file), join(dir, "scripts", file));
  const write = (path, text) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write("package.json", `${JSON.stringify({ name: "fixture-root", private: true })}\n`);
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  // The lockfile pnpm writes for these two packages, which have no dependencies: pnpm sbom needs one.
  write(
    "pnpm-lock.yaml",
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n\n  packages/fixture: {}\n\n  packages/only: {}\n",
  );
  write("packages/only/package.json", `${JSON.stringify({ name: "only", version: "1.0.0", private: true })}\n`);
  write(
    "packages/fixture/package.json",
    `${JSON.stringify({ name: FIXTURE, version: FIXTURE_VERSION, license: "Apache-2.0", files: ["index.js"] })}\n`,
  );
  write("packages/fixture/index.js", "export {};\n");
  write(
    "packages/fixture/CHANGELOG.md",
    `# ${FIXTURE}\n\n## ${FIXTURE_VERSION}\n\n### Patch Changes\n\n- aaaaaaa: A fix.\n`,
  );
  const bin = join(dir, "bin");
  write("bin/npm", '#!/bin/sh\necho "npm error code E404" >&2\nexit 1\n');
  chmodSync(join(bin, "npm"), 0o755);
  const realPnpm = execFileSync("sh", ["-c", "command -v pnpm"], { encoding: "utf8" }).trim();
  if (workspaceRoot) {
    write(
      "bin/pnpm",
      `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const run = spawnSync(${JSON.stringify(realPnpm)}, args, { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"], maxBuffer: 1 << 26 });
let out = run.stdout ?? "";
if (args[0] === "sbom" && run.status === 0) {
  const doc = JSON.parse(out);
  const ref = "pkg:npm/turno-monorepo@0.0.0";
  Object.assign(doc.metadata.component, { name: "turno-monorepo", version: "0.0.0", purl: ref, "bom-ref": ref });
  for (const entry of doc.dependencies ?? []) if (entry.ref === "pkg:npm/${FIXTURE}@${FIXTURE_VERSION}") entry.ref = ref;
  out = JSON.stringify(doc, null, 2);
}
process.stdout.write(out);
process.exit(run.status ?? 1);
`,
    );
    chmodSync(join(bin, "pnpm"), 0o755);
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k) && k !== "GITHUB_OUTPUT"),
  );
  env.PATH = `${bin}:${process.env.PATH}`;
  const out = join(dir, "out");
  try {
    const log = execFileSync(process.execPath, [join(dir, "scripts", "release-plan.mjs"), out], {
      cwd: dir,
      encoding: "utf8",
      env,
      stdio: "pipe",
    });
    return { log, out, files: readdirSync(out).sort() };
  } catch (error) {
    return { error: String(error.stderr), out, files: existsSync(out) ? readdirSync(out).sort() : [] };
  }
}

const FIXTURE = "turno-release-plan-fixture";
const FIXTURE_VERSION = "0.0.0-fixture.0";

test("the plan packs a package npm does not have, from a checkout whose path has a space", (t) => {
  const { log, out, files, error } = runPlan(t);
  assert.equal(error, undefined);
  const tarball = `${FIXTURE}-${FIXTURE_VERSION}.tgz`;
  assert.equal(log, `pack ${FIXTURE}@${FIXTURE_VERSION} -> ${tarball}\nskip only: private\n1 package(s) to publish\n`);
  assert.deepEqual(files, [
    "plan.json",
    `${FIXTURE}-${FIXTURE_VERSION}.cdx.json`,
    `${FIXTURE}-${FIXTURE_VERSION}.notes.md`,
    tarball,
  ]);
  const sha256 = createHash("sha256")
    .update(readFileSync(join(out, tarball)))
    .digest("hex");
  assert.deepEqual(JSON.parse(readFileSync(join(out, "plan.json"), "utf8")), [
    { name: FIXTURE, version: FIXTURE_VERSION, tag: "fixture", tarball, sha256 },
  ]);
  const sbom = readFileSync(join(out, `${FIXTURE}-${FIXTURE_VERSION}.cdx.json`), "utf8");
  assert.equal(sbomRootProblem(sbom, { name: FIXTURE, version: FIXTURE_VERSION }), undefined);
  assert.match(readFileSync(join(out, `${FIXTURE}-${FIXTURE_VERSION}.notes.md`), "utf8"), /- aaaaaaa: A fix\./);
});

test("the plan stops, and writes no SBOM, when pnpm names another root", (t) => {
  const { error, files } = runPlan(t, { workspaceRoot: true });
  assert.match(
    error,
    new RegExp(
      `the SBOM of ${FIXTURE}@${FIXTURE_VERSION}: its root component is turno-monorepo@0\\.0\\.0, not ${FIXTURE}@`,
    ),
  );
  assert.deepEqual(files, [`${FIXTURE}-${FIXTURE_VERSION}.tgz`]);
});
