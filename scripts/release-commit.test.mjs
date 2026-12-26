import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { releaseCommit, releaseSummary, versionCommit } from "./release-commit.mjs";
import { unpublishedPackages } from "./release-commit.mjs";

test("the version commit, not later commits that touched the package.json but kept it", () => {
  const history = [
    { commit: "c4", version: "1.1.0" },
    { commit: "c3", version: "1.1.0" },
    { commit: "c2", version: "1.1.0" },
    { commit: "c1", version: "1.0.0" },
  ];
  assert.equal(versionCommit(history), "c2");
  // A version set back to an earlier one is still a change.
  assert.equal(versionCommit([{ commit: "c3", version: "1.0.0" }, ...history.slice(2)]), "c3");
  // The commit that created the file set its version.
  assert.equal(versionCommit([{ commit: "c1", version: "1.0.0" }]), "c1");
  assert.equal(versionCommit([]), undefined);
});

test("one commit for every package not on npm; none when every version is on npm", () => {
  const pkgs = [
    { name: "turno-browser", version: "0.2.0", commit: "v1" },
    { name: "turno-core", version: "0.1.1", commit: "v1" },
  ];
  assert.equal(releaseCommit(pkgs), "v1");
  assert.equal(releaseCommit([]), undefined);
});

test("stops, naming each package and its commit, when different commits set the versions", () => {
  const pkgs = [
    { name: "turno-browser", version: "0.2.0", commit: "v2" },
    { name: "turno-core", version: "0.1.1", commit: "v1" },
  ];
  const names = (error) =>
    /different commits/.test(error.message) &&
    error.message.includes("turno-browser@0.2.0: v2") &&
    error.message.includes("turno-core@0.1.1: v1");
  assert.throws(() => releaseCommit(pkgs), names);
  const none = [{ name: "a", version: "1.0.0", commit: undefined }];
  assert.throws(() => releaseCommit(none), /a@1\.0\.0: none found/);
});

/** A git repository with packages, and the commits made in it. */
function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), "release-commit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "--quiet");
  const write = (pkg, manifest) => {
    mkdirSync(join(dir, "packages", pkg), { recursive: true });
    const json = `${JSON.stringify(manifest, null, 2)}\n`;
    writeFileSync(join(dir, "packages", pkg, "package.json"), json);
  };
  const commit = (message) => {
    git("add", "--all");
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { dir, git, write, commit };
}

test("a real repository: the version commit, past later edits, and not packages on npm", (t) => {
  const { dir, write, commit } = repo(t);
  write("core", { name: "turno-core", version: "0.1.0" });
  write("browser", { name: "turno-browser", version: "0.1.0" });
  write("site", { name: "site", version: "0.0.0", private: true });
  commit("first");
  write("core", { name: "turno-core", version: "0.2.0" });
  write("browser", { name: "turno-browser", version: "0.2.0" });
  const version = commit("chore(release): version packages");
  // After the version commit: an edit of a package.json that keeps its version, and another change.
  write("core", { name: "turno-core", version: "0.2.0", description: "new" });
  commit("docs(core): describe it");
  writeFileSync(join(dir, "README.md"), "later\n");
  commit("docs: later");
  const onNpm = (name, version) => `${name}@${version}` === "turno-browser@0.2.0";
  const core = [{ name: "turno-core", version: "0.2.0", commit: version }];
  assert.deepEqual(unpublishedPackages(dir, onNpm), core);
  assert.equal(releaseCommit(unpublishedPackages(dir, onNpm)), version);
  // Both on npm: nothing to release.
  assert.deepEqual(
    unpublishedPackages(dir, () => true),
    [],
  );
});

test("a real repository whose packages not on npm were versioned in different commits", (t) => {
  const { write, commit, dir } = repo(t);
  write("core", { name: "turno-core", version: "0.1.0" });
  write("browser", { name: "turno-browser", version: "0.1.0" });
  commit("first");
  write("core", { name: "turno-core", version: "0.2.0" });
  const core = commit("chore(release): version core");
  write("browser", { name: "turno-browser", version: "0.2.0" });
  const browser = commit("chore(release): version browser");
  const rows = [`turno-browser@0.2.0: ${browser}`, `turno-core@0.2.0: ${core}`];
  const names = (error) => rows.every((row) => error.message.includes(row));
  assert.throws(() => releaseCommit(unpublishedPackages(dir, () => false)), names);
});

test("a package.json deleted and created again: its version was set when it came back", (t) => {
  const { dir, git, write, commit } = repo(t);
  write("core", { name: "turno-core", version: "0.1.0" });
  commit("first");
  git("rm", "--quiet", "-r", "packages/core");
  commit("remove core");
  write("core", { name: "turno-core", version: "0.1.0" });
  const back = commit("core again");
  const expected = [{ name: "turno-core", version: "0.1.0", commit: back }];
  assert.deepEqual(
    unpublishedPackages(dir, () => false),
    expected,
  );
});

test("refuses a package moved with the version it already had, until a later bump", (t) => {
  const { dir, git, write, commit } = repo(t);
  write("a", { name: "turno-core", version: "0.1.0" });
  commit("first");
  write("a", { name: "turno-core", version: "0.2.0" });
  commit("chore(release): version packages");
  git("mv", "packages/a", "packages/core");
  const moved = commit("refactor: move the folder");
  const from = new RegExp(`came from packages/a/package\\.json in ${moved} with the same version`);
  assert.throws(() => unpublishedPackages(dir, () => false), from);
  // A version bump in a later commit gets past it: that commit is the version commit.
  write("core", { name: "turno-core", version: "0.3.0" });
  const bump = commit("chore(release): version packages");
  const expected = [{ name: "turno-core", version: "0.3.0", commit: bump }];
  assert.deepEqual(
    unpublishedPackages(dir, () => false),
    expected,
  );
});

test("a package created once and never changed: its creating commit set its version", (t) => {
  const { dir, write, commit } = repo(t);
  write("core", { name: "turno-core", version: "0.1.0" });
  commit("first");
  write("fonts", { name: "turno-fonts", version: "0.1.0" });
  const created = commit("feat(fonts): a new package");
  writeFileSync(join(dir, "README.md"), "later\n");
  commit("docs: later");
  const onNpm = (name) => name === "turno-core";
  const expected = [{ name: "turno-fonts", version: "0.1.0", commit: created }];
  assert.deepEqual(unpublishedPackages(dir, onNpm), expected);
});

test("a commit that moves a package folder and changes its version is its version commit", (t) => {
  const { dir, git, write, commit } = repo(t);
  write("a", { name: "turno-core", version: "0.1.0" });
  commit("first");
  git("mv", "packages/a", "packages/core");
  write("core", { name: "turno-core", version: "0.2.0" });
  const both = commit("chore(release): move core and version it");
  const expected = [{ name: "turno-core", version: "0.2.0", commit: both }];
  assert.deepEqual(
    unpublishedPackages(dir, () => false),
    expected,
  );
});

test("a new package added as another one is removed is not a move, though git pairs them", (t) => {
  const { dir, git, write, commit } = repo(t);
  const manifest = { version: "0.1.0", description: "the same long description in both" };
  write("old", { name: "turno-old", ...manifest });
  commit("first");
  git("rm", "--quiet", "-r", "packages/old");
  write("new", { name: "turno-new", ...manifest });
  const added = commit("feat: replace turno-old with turno-new");
  // git's rename detection sees a move.
  assert.match(git("show", "-M", "--name-status", "--format=", added), /^R\d+/m);
  const expected = [{ name: "turno-new", version: "0.1.0", commit: added }];
  assert.deepEqual(
    unpublishedPackages(dir, () => false),
    expected,
  );
});

test("refuses a shallow clone, where the version commit may be cut off", (t) => {
  const { dir, write, commit } = repo(t);
  write("core", { name: "turno-core", version: "0.1.0" });
  commit("first");
  write("core", { name: "turno-core", version: "0.2.0" });
  commit("chore(release): version packages");
  writeFileSync(join(dir, "README.md"), "later\n");
  commit("docs: later");
  const shallow = `${dir}-shallow`;
  t.after(() => rmSync(shallow, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const args = ["clone", "--quiet", "--depth", "1", `file://${dir}`, shallow];
  execFileSync("git", args, { env, stdio: "ignore" });
  assert.throws(() => unpublishedPackages(shallow, () => false), /shallow/);
});

test("a git command that fails for any reason but a missing file stops it", (t) => {
  const { dir, git, write, commit } = repo(t);
  write("core", { name: "turno-core", version: "0.1.0" });
  const first = commit("first");
  write("core", { name: "turno-core", version: "0.2.0" });
  commit("chore(release): version packages");
  // The first commit's package.json is in its tree, but its content is gone.
  const blob = git("rev-parse", `${first}:packages/core/package.json`);
  unlinkSync(join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  assert.throws(() => unpublishedPackages(dir, () => false), /git show/);
});

test("the job summary names the version commit, its packages and its ci run", () => {
  const base = {
    server: "https://github.com",
    repo: "owner/repo",
    sha: "a".repeat(40),
    packages: [{ name: "turno-core", version: "0.2.0" }],
    run: { id: 7, html_url: "https://example.test/run", status: "in_progress", conclusion: null },
  };
  const own = releaseSummary({ ...base, head: base.sha });
  const link = /version commit \[`a{12}`\]\(https:\/\/github\.com\/owner\/repo\/commit\/a{40}\)/;
  assert.match(own, link);
  assert.match(own, /- turno-core@0\.2\.0/);
  assert.match(own, /\[ci run 7\]\(https:\/\/example\.test\/run\), in_progress\./);
  assert.doesNotMatch(own, /later push/);
  const later = releaseSummary({ ...base, head: "b".repeat(40), run: undefined });
  assert.match(later, /no run of its push yet/);
  assert.match(later, /later push, \[`b{12}`\].*provenance names that one/);
});
