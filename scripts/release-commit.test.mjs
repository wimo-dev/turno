import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { releaseCommit, unpublishedPackages, versionCommit } from "./release-commit.mjs";

test("the version commit, not the commits after it that touched the package.json without changing the version", () => {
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

test("stops, naming each package and its commit, when the versions were set by different commits", () => {
  const pkgs = [
    { name: "turno-browser", version: "0.2.0", commit: "v2" },
    { name: "turno-core", version: "0.1.1", commit: "v1" },
  ];
  assert.throws(
    () => releaseCommit(pkgs),
    (error) =>
      /different commits/.test(error.message) &&
      error.message.includes("turno-browser@0.2.0: v2") &&
      error.message.includes("turno-core@0.1.1: v1"),
  );
  assert.throws(() => releaseCommit([{ name: "a", version: "1.0.0", commit: undefined }]), /a@1\.0\.0: no commit/);
});

/** A git repository with two packages, and the commits made in it by name. */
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
    writeFileSync(join(dir, "packages", pkg, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  };
  const commit = (message) => {
    git("add", "--all");
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { dir, write, commit };
}

test("reads the commits of a real repository: the version commit, ignoring later edits and packages on npm", (t) => {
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
  assert.deepEqual(unpublishedPackages(dir, onNpm), [{ name: "turno-core", version: "0.2.0", commit: version }]);
  assert.equal(releaseCommit(unpublishedPackages(dir, onNpm)), version);
  // Both on npm: nothing to release.
  assert.deepEqual(
    unpublishedPackages(dir, () => true),
    [],
  );
});

test("stops on a real repository whose packages not on npm were versioned in different commits", (t) => {
  const { write, commit, dir } = repo(t);
  write("core", { name: "turno-core", version: "0.1.0" });
  write("browser", { name: "turno-browser", version: "0.1.0" });
  commit("first");
  write("core", { name: "turno-core", version: "0.2.0" });
  const core = commit("chore(release): version core");
  write("browser", { name: "turno-browser", version: "0.2.0" });
  const browser = commit("chore(release): version browser");
  assert.throws(
    () => releaseCommit(unpublishedPackages(dir, () => false)),
    (error) =>
      error.message.includes(`turno-browser@0.2.0: ${browser}`) && error.message.includes(`turno-core@0.2.0: ${core}`),
  );
});
