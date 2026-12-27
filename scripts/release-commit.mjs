#!/usr/bin/env node
// The commit release.yml releases: the one that set the version of every public package whose
// version is not on npm yet. The release packs that commit's tree, whatever was merged after it,
// so a pull request merged after the version pull request never ships under its version.
//   node scripts/release-commit.mjs [--no-summary]
// Run from a checkout with the full history. Writes to GITHUB_OUTPUT:
//   sha=<commit>, empty when every version is on npm (nothing to release)
//   packages=[{"name","version"}] of the packages to release, sorted by name
// and, when there is a commit to release, that commit, the packages and a link to the commit's
// ci run to GITHUB_STEP_SUMMARY, for the person who approves the npm deployment (GH_TOKEN reads
// the run); with --no-summary it writes none and reads no run (release.yml's macos for V job,
// which only needs the commit). Stops when the packages to release had their versions set by
// different commits: no single tree then holds the versions to publish.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ghApi } from "./ci-green.mjs";
import { onNpm } from "./release-plan.mjs";

/**
 * The last commit that changed a package's version. `history` lists, newest first, each commit
 * that touched the package.json with the version the file holds after it (undefined where the
 * commit deleted it). Edits that leave the version as it was are passed over. The oldest commit
 * counts as a change, since it created the file there, unless it has `from`: the package came
 * there from that path with the same name and version, so its version was set before the move,
 * in a history this does not follow, and it throws. Undefined for an empty history.
 */
export function versionCommit(history) {
  let newer;
  for (const entry of history) {
    if (newer && entry.version !== newer.version) return newer.commit;
    newer = entry;
  }
  if (newer?.from)
    throw new Error(
      `${newer.path} came from ${newer.from} in ${newer.commit} with the same version, which ` +
        "was set before the move: version the package again in a commit after the move",
    );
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
  const row = (pkg) => `  ${pkg.name}@${pkg.version}: ${pkg.commit ?? "none found"}`;
  const rows = unpublished.map(row);
  throw new Error(
    "the packages not on npm had their versions set by different commits, so no single tree " +
      `holds the versions to publish:\n${rows.join("\n")}\n` +
      "Release them from one version commit: version them again in one version pull request.",
  );
}

/** Runs git in `cwd` and returns its output; a failure throws with git's stderr. */
function git(cwd, args) {
  const options = { cwd, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 };
  return execFileSync("git", args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
}

const lines = (text) => text.split("\n").filter(Boolean);

/**
 * The history of one file for versionCommit, read lazily: the commits that touched it, newest
 * first, each with the version in the file after that commit. The oldest carries `from` when it
 * moved the package there: its parent has a package.json at another path with the same name and
 * version. A package with another name removed in the same commit is not a move, whatever git's
 * rename detection pairs, and a commit that moves the package and changes its version set it.
 */
export function* versionHistory(cwd, path) {
  const commits = lines(git(cwd, ["log", "--format=%H", "--", path]));
  for (const [i, commit] of commits.entries()) {
    // Empty when the commit deleted the file. Asked of the tree, not read from an error message.
    const present = git(cwd, ["ls-tree", "--name-only", commit, "--", path]).trim() === path;
    const file = present ? git(cwd, ["show", `${commit}:${path}`]) : undefined;
    const version = file === undefined ? undefined : JSON.parse(file).version;
    if (i < commits.length - 1) {
      yield { commit, version };
      continue;
    }
    const from = file === undefined ? undefined : movedFrom(cwd, commit, path, JSON.parse(file));
    yield { commit, version, path, from };
  }
}

/** The other path of a package.json with this name and version in the commit's parent, if any. */
function movedFrom(cwd, commit, path, { name, version }) {
  const [parent] = git(cwd, ["log", "-n1", "--format=%P", commit]).trim().split(" ");
  if (!parent) return undefined;
  const files = lines(git(cwd, ["ls-tree", "-r", "--name-only", parent]));
  for (const other of files.filter((f) => /(^|\/)package\.json$/.test(f) && f !== path)) {
    const pkg = JSON.parse(git(cwd, ["show", `${parent}:${other}`]));
    if (pkg.name === name && pkg.version === version) return other;
  }
  return undefined;
}

/** The packages in packages/ not on npm, each with the commit that set its version. */
export function unpublishedPackages(root, published = onNpm) {
  if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "false")
    throw new Error("the checkout is shallow: the commit that set a version may be older than it");
  const out = [];
  for (const dir of readdirSync(join(root, "packages")).sort()) {
    const path = `packages/${dir}/package.json`;
    const pkg = JSON.parse(readFileSync(join(root, path), "utf8"));
    if (pkg.private || published(pkg.name, pkg.version)) continue;
    const commit = versionCommit(versionHistory(root, path));
    out.push({ name: pkg.name, version: pkg.version, commit });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The job summary of a release: the commit it packs, its packages, and its ci run (`run`, the
 * newest ci run of a push of that commit to main, or undefined while there is none yet).
 */
export function releaseSummary({ server, repo, head, sha, packages, run }) {
  const commit = (id) => `[\`${id.slice(0, 12)}\`](${server}/${repo}/commit/${id})`;
  const state = run && [run.status, run.conclusion].filter(Boolean).join(", ");
  const ci = run ? `[ci run ${run.id}](${run.html_url}), ${state}` : "no run of its push yet";
  const later = `This run is of a later push, ${commit(head)}: the npm provenance names that one.`;
  return [
    `### Release of the version commit ${commit(sha)}`,
    "",
    ...packages.map((pkg) => `- ${pkg.name}@${pkg.version}`),
    "",
    `The tarballs are packed from this commit and the tags point at it. Its ci: ${ci}.`,
    "Approve the npm deployment only once that run is green.",
    ...(sha === head ? [] : ["", later]),
    "",
  ].join("\n");
}

/** The newest ci run of a push of `sha` to main, or undefined. */
function ciRun(repo, sha) {
  const query = `head_sha=${sha}&event=push&branch=main&per_page=100`;
  const runs = ghApi(`repos/${repo}/actions/workflows/ci.yml/runs?${query}`).workflow_runs;
  const mine = (run) => run.head_sha === sha && run.head_repository?.full_name === repo;
  const ours = runs.filter(mine);
  return ours.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id)[0];
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const unpublished = unpublishedPackages(fileURLToPath(new URL("..", import.meta.url)));
    const sha = releaseCommit(unpublished) ?? "";
    for (const pkg of unpublished) console.log(`${pkg.name}@${pkg.version}: ${pkg.commit}`);
    console.log(sha ? `release ${sha}` : "every version is on npm: nothing to release");
    const packages = unpublished.map(({ name, version }) => ({ name, version }));
    const { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } = process.env;
    if (output) appendFileSync(output, `sha=${sha}\npackages=${JSON.stringify(packages)}\n`);
    if (sha && summary && !process.argv.includes("--no-summary")) {
      const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_SHA: head } = process.env;
      const run = ciRun(repo, sha);
      appendFileSync(summary, releaseSummary({ server, repo, head, sha, packages, run }));
    }
  } catch (error) {
    console.error(`release-commit: ${error.message}`);
    process.exit(1);
  }
}
