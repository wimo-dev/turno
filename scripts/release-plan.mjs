#!/usr/bin/env node
// Pack every public package whose version is not on npm yet, for the publish job of
// release.yml. Writes the tarballs, a CycloneDX SBOM per package, the GitHub release notes of
// each package (<name>-<version>.notes.md) and plan.json to <out>.
// Packing runs each package's prepack, which writes its npm-shrinkwrap.json.
//   node scripts/release-plan.mjs <out>
// plan.json: [{ "name", "version", "tag", "tarball", "sha256" }], sha256 being the tarball's digest
// when it was packed: the build job hands those digests to the smoke and publish jobs, which check
// that their copy holds exactly those files (release.yml). The out folder must hold no other
// tarball: a leftover one stops it. The dist-tag is "latest", or the
// prerelease id ("next" for 1.2.0-next.0) so a prerelease never becomes the default install.
// The plan lists a package after the workspace packages it depends on (turno-core before
// turno-browser, turno-browser before turno-cli), and the publish job publishes in that order.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPacked } from "./native-dist.mjs";

/**
 * Package folders in publish order: each after the workspace packages it depends on. Dev
 * dependencies count too, though they never ship: turno-cli drives turno-browser (a dev
 * dependency) through its published API, so a turno-cli release must not reach npm before the
 * turno-browser it was built against. Ties keep the folder order. Throws on a cycle.
 */
export function publishOrder(manifests) {
  const byName = new Map(manifests.map((m) => [m.manifest.name, m]));
  const out = [];
  const state = new Map();
  const visit = (entry, path) => {
    const name = entry.manifest.name;
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") throw new Error(`workspace dependency cycle: ${[...path, name].join(" -> ")}`);
    state.set(name, "visiting");
    for (const f of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
      for (const dep of Object.keys(entry.manifest[f] ?? {}).sort()) {
        const sibling = byName.get(dep);
        if (sibling) visit(sibling, [...path, name]);
      }
    }
    state.set(name, "done");
    out.push(entry.dir);
  };
  for (const entry of manifests) visit(entry, []);
  return out;
}

/** The product of each package that has release pages (content/releases/<product>). */
export const PAGE_PRODUCTS = { "turno-cli": "cli", "turno-browser": "browser" };

/**
 * Where each product's release pages live: the app that holds them and the site that serves it.
 * turno has its own site, turno browser keeps turno.wimo.dev, and neither app reads the other's folder.
 */
export const PAGE_SITES = {
  cli: { app: "apps/cli-site", site: "https://turno-cli.wimo.dev" },
  browser: { app: "apps/docs", site: "https://turno.wimo.dev" },
};

/** The slug of a release page on the site: 0.3.0 -> 0-3-0. */
export function releaseSlug(version) {
  return version.replace(/\+.*$/, "").replace(/[.]/g, "-");
}

/** The path of a package version's release page on its product's site, or undefined when the package has none. */
export function releasePagePath(name, version) {
  const product = PAGE_PRODUCTS[name];
  return product ? `/releases/${product}/${releaseSlug(version)}` : undefined;
}

/**
 * The section of a Changesets CHANGELOG.md for one version: the lines after its `## <version>`
 * heading, up to the next `## ` heading, trimmed. Empty when the version has no section.
 */
export function changelogSection(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${version}`);
  if (start === -1) return "";
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  if (end === -1) end = lines.length;
  return lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
}

/**
 * The GitHub release notes of a package: a link to its release page on its product's site (or to
 * the list of its product's releases when it has none; turno's list for a package without
 * pages, such as turno-core), then the package's own CHANGELOG section.
 */
export function releaseNotes({ changelog, name, version, hasPage }) {
  const path = releasePagePath(name, version);
  const product = PAGE_PRODUCTS[name] ?? "cli";
  const { site } = PAGE_SITES[product];
  const page =
    hasPage && path
      ? `What's new in ${name} ${version}: ${site}${path}`
      : `Every release of ${product === "browser" ? "turno-browser" : "turno"}: ${site}/releases/${product}`;
  const section = changelogSection(changelog, version) || "See CHANGELOG.md.";
  return `${page}\n\n${section}\n\nA CycloneDX SBOM is attached.\n`;
}

/** The tarballs of `files` (a folder's names) that `plan` does not list. */
export function strayTarballs(plan, files) {
  const listed = new Set(plan.map((entry) => entry.tarball));
  return files.filter((file) => file.endsWith(".tgz") && !listed.has(file)).sort();
}

/**
 * The arguments of the CycloneDX SBOM of the package in the current folder. `--filter .` makes the
 * package the SBOM's subject: without it pnpm describes the whole workspace, so every package's
 * SBOM named the workspace root as its root component and listed the production dependencies of
 * every package.
 */
export const SBOM_ARGS = [
  "sbom",
  "--filter",
  ".",
  "--sbom-format",
  "cyclonedx",
  "--sbom-type",
  "application",
  "--prod",
];

/** The CycloneDX SBOM of the package in `cwd`, as pnpm writes it. */
export function packageSbom(cwd) {
  return execFileSync("pnpm", SBOM_ARGS, { cwd, encoding: "utf8" });
}

/**
 * What is wrong with the root component of a CycloneDX SBOM for `pkg` (its package.json), or
 * undefined when the root is that package at that version, with a purl and bom-ref that name it
 * and a dependency graph entry under that bom-ref. CycloneDX writes a scoped package as its scope
 * in `group` and the rest in `name`, so `@turno/fonts` is group `@turno`, name `fonts`.
 */
export function sbomRootProblem(sbom, pkg) {
  const doc = JSON.parse(sbom);
  const root = doc.metadata?.component;
  if (!root) return "it has no root component";
  const want = `${pkg.name}@${pkg.version}`;
  const got = `${root.group ? `${root.group}/` : ""}${root.name}@${root.version}`;
  if (got !== want) return `its root component is ${got}, not ${want}`;
  const purl = `pkg:npm/${pkg.name.replace(/^@/, "%40")}@${pkg.version}`;
  if (root.purl !== purl) return `its root purl is ${root.purl}, not ${purl}`;
  if (root["bom-ref"] !== purl) return `its root bom-ref is ${root["bom-ref"]}, not ${purl}`;
  if (!(doc.dependencies ?? []).some((d) => d.ref === purl)) return `its dependency graph has no entry for ${purl}`;
  return undefined;
}

/** Whether npm has this version of the package. */
export function onNpm(name, version) {
  try {
    const args = ["view", `${name}@${version}`, "version"];
    execFileSync("npm", args, { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false; // E404: not published yet
  }
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();

function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const out = resolve(process.argv[2] ?? "release");
  mkdirSync(out, { recursive: true });

  const pageFile = (name, version) => {
    const product = PAGE_PRODUCTS[name];
    return product && join(root, PAGE_SITES[product].app, "content/releases", product, `${releaseSlug(version)}.mdx`);
  };
  const plan = [];
  const folders = readdirSync(join(root, "packages")).map((dir) => ({
    dir,
    manifest: JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")),
  }));
  for (const dir of publishOrder(folders)) {
    const cwd = join(root, "packages", dir);
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    if (pkg.private) {
      console.log(`skip ${pkg.name}: private`);
      continue;
    }
    if (onNpm(pkg.name, pkg.version)) {
      console.log(`skip ${pkg.name}@${pkg.version}: already on npm`);
      continue;
    }
    const report = execFileSync("pnpm", ["pack", "--pack-destination", out, "--json"], { cwd, encoding: "utf8" });
    const { filename } = JSON.parse(report.slice(report.indexOf("{")));
    const tarball = filename.split("/").pop();
    // prepack wrote npm-shrinkwrap.json; a tarball with dependencies must carry it.
    const hasDeps = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }).length > 0;
    const listing = execFileSync("tar", ["-tzf", join(out, tarball)], { encoding: "utf8" }).split("\n");
    if (hasDeps && !listing.includes("package/npm-shrinkwrap.json")) {
      throw new Error(`${tarball} has dependencies but no npm-shrinkwrap.json`);
    }
    const sbom = packageSbom(cwd);
    const sbomProblem = sbomRootProblem(sbom, pkg);
    if (sbomProblem) throw new Error(`the SBOM of ${pkg.name}@${pkg.version}: ${sbomProblem}`);
    writeFileSync(join(out, tarball.replace(/\.tgz$/, ".cdx.json")), sbom);
    const changelogPath = join(cwd, "CHANGELOG.md");
    const changelog = existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : "";
    writeFileSync(
      join(out, `${pkg.name}-${pkg.version}.notes.md`),
      releaseNotes({
        changelog,
        name: pkg.name,
        version: pkg.version,
        hasPage: Boolean(pageFile(pkg.name, pkg.version) && existsSync(pageFile(pkg.name, pkg.version))),
      }),
    );
    const pre = /-([a-z]+)/.exec(pkg.version);
    const sha256 = createHash("sha256")
      .update(readFileSync(join(out, tarball)))
      .digest("hex");
    plan.push({ name: pkg.name, version: pkg.version, tag: pre ? pre[1] : "latest", tarball, sha256 });
    console.log(`pack ${pkg.name}@${pkg.version} -> ${tarball}`);
  }
  // A native package without its binary, or a turno-browser whose native.json disagrees with
  // the native tarballs of this plan, stops the release here (native-dist.mjs).
  const native = checkPacked(out, plan);
  if (native.length) throw new Error(`native packages:\n${native.join("\n")}`);
  const stray = strayTarballs(plan, readdirSync(out));
  if (stray.length) throw new Error(`${out} holds tarballs the plan does not list: ${stray.join(", ")}`);
  writeFileSync(join(out, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
  console.log(`${plan.length} package(s) to publish`);
  if (process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, `count=${plan.length}\n`, { flag: "a" });
  }
}
