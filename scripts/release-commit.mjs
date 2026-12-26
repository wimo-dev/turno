#!/usr/bin/env node
// The commit release.yml releases: the one that set the version of every public package whose
// version is not on npm yet. The release packs that commit's tree, whatever was merged after it,
// so a pull request merged after the version pull request never ships under its version.
//   node scripts/release-commit.mjs
// Run from a checkout with the full history. Writes to GITHUB_OUTPUT:
//   sha=<commit>, empty when every version is on npm (nothing to release)
//   packages=[{"name","version"}] of the packages to release, sorted by name
// Stops when the packages to release had their versions set by different commits: no single
// tree then holds the versions to publish.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onNpm } from "./release-plan.mjs";

/**
 * The last commit that changed a package's version. `history` lists, newest first, each commit
 * that touched the package.json with the version the file holds after it (undefined where the
 * commit deleted it). Edits that leave the version as it was are passed over. The oldest commit
 * counts as a change, since it created the file. Undefined for an empty history.
 */
export function versionCommit(history) {
  let newer;
  for (const entry of history) {
    if (newer && entry.version !== newer.version) return newer.commit;
    newer = entry;
  }
  return newer?.commit;
}

/**
 * The one commit to release, from the packages not on npm, each with the commit that set its
 * version: undefined when there are none, otherwise the commit they share. Throws, naming each
 * package and its commit, when they do not share one.
 */
export function releaseCommit(unpublished) {
  if (!unpublished.length) return undefined;
  const commits = new Set(unpublished.map((pkg) => pkg.commit));
  if (commits.size === 1 && unpublished[0].commit) return unpublished[0].commit;
  const lines = unpublished.map((pkg) => `  ${pkg.name}@${pkg.version}: ${pkg.commit ?? "no commit found"}`);
  throw new Error(
    "the packages not on npm had their versions set by different commits, so no single tree holds " +
      `the versions to publish:\n${lines.join("\n")}\n` +
      "Release them from one version commit: version the packages again in one version pull request.",
  );
}

/** Runs git in `cwd` and returns its output. */
function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
}

/**
 * The history of one file for versionCommit, read lazily: the commits that touched it, newest
 * first, each with the version in the file after that commit.
 */
export function* versionHistory(cwd, path) {
  for (const commit of git(cwd, ["log", "--format=%H", "--", path]).split("\n").filter(Boolean)) {
    let version;
    try {
      version = JSON.parse(git(cwd, ["show", `${commit}:${path}`])).version;
    } catch (error) {
      // The commit deleted the file; any other failure is real.
      if (!/does not exist|exists on disk, but not in/.test(String(error.stderr ?? error.message))) throw error;
    }
    yield { commit, version };
  }
}

/** The packages in packages/ not on npm, each with the commit that set its version. */
export function unpublishedPackages(root, published = onNpm) {
  if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "false")
    throw new Error("the checkout is shallow: the commit that set a version may be older than its history");
  const out = [];
  for (const dir of readdirSync(join(root, "packages")).sort()) {
    const path = `packages/${dir}/package.json`;
    const pkg = JSON.parse(readFileSync(join(root, path), "utf8"));
    if (pkg.private || published(pkg.name, pkg.version)) continue;
    out.push({ name: pkg.name, version: pkg.version, commit: versionCommit(versionHistory(root, path)) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const unpublished = unpublishedPackages(fileURLToPath(new URL("..", import.meta.url)));
    const sha = releaseCommit(unpublished) ?? "";
    for (const pkg of unpublished) console.log(`${pkg.name}@${pkg.version} not on npm, versioned in ${pkg.commit}`);
    console.log(sha ? `release ${sha}` : "every version is on npm: nothing to release");
    const packages = JSON.stringify(unpublished.map(({ name, version }) => ({ name, version })));
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\npackages=${packages}\n`);
  } catch (error) {
    console.error(`release-commit: ${error.message}`);
    process.exit(1);
  }
}
