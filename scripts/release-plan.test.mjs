import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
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

test("an SBOM whose root is the workspace, or whose root has no graph entry, is refused", () => {
  const pkg = { name: "turno-core", version: "1.2.3" };
  const sbom = (name, version, refs = [`pkg:npm/${name}@${version}`]) =>
    JSON.stringify({
      metadata: {
        component: { name, version, purl: `pkg:npm/${name}@${version}`, "bom-ref": `pkg:npm/${name}@${version}` },
      },
      dependencies: refs.map((ref) => ({ ref, dependsOn: [] })),
    });
  assert.equal(sbomRootProblem(sbom("turno-core", "1.2.3"), pkg), undefined);
  assert.equal(
    sbomRootProblem(sbom("turno-monorepo", "0.0.0"), pkg),
    "its root component is turno-monorepo@0.0.0, not turno-core@1.2.3",
  );
  assert.equal(
    sbomRootProblem(sbom("turno-core", "1.2.3", ["pkg:npm/turno-monorepo@0.0.0"]), pkg),
    "its dependency graph has no entry for pkg:npm/turno-core@1.2.3",
  );
  const renamed = JSON.parse(sbom("turno-core", "1.2.3"));
  renamed.metadata.component["bom-ref"] = "pkg:npm/turno-monorepo@0.0.0";
  assert.equal(
    sbomRootProblem(JSON.stringify(renamed), pkg),
    "its root bom-ref is pkg:npm/turno-monorepo@0.0.0, not pkg:npm/turno-core@1.2.3",
  );
  assert.equal(sbomRootProblem(JSON.stringify({ metadata: {} }), pkg), "it has no root component");
});

test("the plan runs from a checkout whose path has a space", () => {
  // The script finds the packages from its own location, so a copy in a folder with a space is
  // the one run. A private package is skipped before npm or pnpm is asked anything.
  const dir = mkdtempSync(join(tmpdir(), "release plan with space-"));
  try {
    mkdirSync(join(dir, "scripts"));
    for (const file of ["release-plan.mjs", "native-dist.mjs"])
      copyFileSync(join(here, file), join(dir, "scripts", file));
    mkdirSync(join(dir, "packages", "only"), { recursive: true });
    writeFileSync(
      join(dir, "packages", "only", "package.json"),
      JSON.stringify({ name: "only", version: "1.0.0", private: true }),
    );
    const { GITHUB_OUTPUT: _, ...env } = process.env;
    const log = execFileSync(process.execPath, [join(dir, "scripts", "release-plan.mjs"), join(dir, "out")], {
      encoding: "utf8",
      env,
      stdio: "pipe",
    });
    assert.match(log, /skip only: private\n0 package\(s\) to publish/);
    assert.equal(readFileSync(join(dir, "out", "plan.json"), "utf8"), "[]\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
