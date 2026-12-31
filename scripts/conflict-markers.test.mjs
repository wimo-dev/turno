// Each case builds its files in a fresh git repo at run time, so no marker line is ever
// committed here and the check never flags its own fixtures.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "conflict-markers.mjs");
const START = `${"<".repeat(7)} HEAD`;
const BASE = `${"|".repeat(7)} merged common ancestors`;
const SEPARATOR = "=".repeat(7);
const END = `${">".repeat(7)} feature`;

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// The fixture and the check read no global or system git config: a user's could change what is
// staged or how it is read. `git add` still turns autocrlf and safecrlf off, whatever config is
// left: together they refuse to stage a file with LF line ends.
const FIXTURE_ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
const FIXTURE_GIT = ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false"];

// Writes the files, stages the tracked ones and runs the check in that repo, with `env` on top of
// the fixture's for the check alone.
function check(tracked, untracked = {}, env = {}) {
  const root = mkdtempSync(join(tmpdir(), "conflict-markers-"));
  roots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root, env: FIXTURE_ENV });
  for (const [name, body] of Object.entries({ ...tracked, ...untracked })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  const names = Object.keys(tracked);
  if (names.length) execFileSync("git", [...FIXTURE_GIT, "add", "--", ...names], { cwd: root, env: FIXTURE_ENV });
  const run = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8", env: { ...FIXTURE_ENV, ...env } });
  return { status: run.status, stderr: run.stderr };
}

test("fails on a full conflict block and names each marker line", () => {
  const body = ["---", START, '"turno-browser": patch', SEPARATOR, '"turno-browser": minor', END, "---", ""];
  const { status, stderr } = check({ ".changeset/a.md": body.join("\n") });
  assert.equal(status, 1);
  assert.match(stderr, /\.changeset\/a\.md:2: conflict start marker/);
  assert.match(stderr, /\.changeset\/a\.md:4: conflict separator marker/);
  assert.match(stderr, /\.changeset\/a\.md:6: conflict end marker/);
});

test("fails on a diff3 block, CRLF line ends included", () => {
  const body = ["x", START, "ours", BASE, "base", SEPARATOR, "theirs", END, ""];
  const { status, stderr } = check({ "src/a.ts": body.join("\r\n") });
  assert.equal(status, 1);
  assert.match(stderr, /src\/a\.ts:2: conflict start marker/);
  assert.match(stderr, /src\/a\.ts:4: conflict base marker/);
  assert.match(stderr, /src\/a\.ts:6: conflict separator marker/);
  assert.match(stderr, /src\/a\.ts:8: conflict end marker/);
});

test("fails on an end marker left behind after the rest was removed", () => {
  const { status, stderr } = check({ "a.txt": `kept\n${END}\n` });
  assert.equal(status, 1);
  assert.match(stderr, /a\.txt:2: conflict end marker/);
});

test("does not report a separator after a closed block", () => {
  const body = [START, "ours", SEPARATOR, "theirs", END, "", "Title", SEPARATOR, ""];
  const { status, stderr } = check({ "a.md": body.join("\n") });
  assert.equal(status, 1);
  assert.match(stderr, /a\.md:3: conflict separator marker/);
  assert.doesNotMatch(stderr, /a\.md:8:/);
});

test("reads a start marker right after a UTF-8 BOM", () => {
  const { status, stderr } = check({ "a.txt": `\uFEFF${START}\nours\n${SEPARATOR}\ntheirs\n` });
  assert.equal(status, 1);
  assert.match(stderr, /a\.txt:1: conflict start marker/);
  assert.match(stderr, /a\.txt:3: conflict separator marker/);
});

test("takes a tab after a marker like a space", () => {
  const tab = (marker) => `${marker.repeat(7)}\t`;
  const body = [`${tab("<")}HEAD`, "ours", `${tab("|")}base`, SEPARATOR, `${tab(">")}feature`, ""];
  const { status, stderr } = check({ "a.txt": body.join("\n") });
  assert.equal(status, 1);
  assert.match(stderr, /a\.txt:1: conflict start marker/);
  assert.match(stderr, /a\.txt:3: conflict base marker/);
  assert.match(stderr, /a\.txt:4: conflict separator marker/);
  assert.match(stderr, /a\.txt:5: conflict end marker/);
});

test("passes a markdown setext heading and an empty table row", () => {
  const body = ["Title", SEPARATOR, "", "| a | b | c | d | e | f |", "|".repeat(7), ""];
  assert.deepEqual(check({ "README.md": body.join("\n") }), { status: 0, stderr: "" });
});

test("skips a binary file holding the marker bytes", () => {
  const bytes = Buffer.concat([Buffer.from([0x89, 0x00, 0x01]), Buffer.from(`\n${START}\n${SEPARATOR}\n${END}\n`)]);
  assert.deepEqual(check({ "logo.png": bytes }), { status: 0, stderr: "" });
});

test("skips a file git marks binary by attribute", () => {
  const files = { ".gitattributes": "*.dat binary\n", "blob.dat": `${START}\n${SEPARATOR}\n${END}\n` };
  assert.deepEqual(check(files), { status: 0, stderr: "" });
});

test("passes a clean tree and ignores untracked files", () => {
  const tracked = { "a.md": "# a\n", "src/b.ts": "export const b = 1;\n" };
  const untracked = { "scratch.txt": `${START}\n${END}\n` };
  assert.deepEqual(check(tracked, untracked), { status: 0, stderr: "" });
});

test("reports a separator with a trailing tab or space inside a block, as git diff --check does", () => {
  const body = [START, "ours", `${SEPARATOR}\t`, "theirs", END, "", START, "ours", `${SEPARATOR} `, "theirs", END, ""];
  const { status, stderr } = check({ "a.txt": body.join("\n") });
  assert.equal(status, 1);
  assert.match(stderr, /a\.txt:3: conflict separator marker/);
  assert.match(stderr, /a\.txt:9: conflict separator marker/);
  // Outside a block it is still a setext underline, trailing blanks or not.
  assert.deepEqual(check({ "b.md": `Title\n${SEPARATOR} \n` }), { status: 0, stderr: "" });
});

test("reads only the repository's attributes: a global attributes file cannot hide markers", () => {
  const home = mkdtempSync(join(tmpdir(), "conflict-markers-home-"));
  roots.push(home);
  mkdirSync(join(home, "git"));
  // Git reads $XDG_CONFIG_HOME/git/attributes with no config at all, and core.attributesFile
  // from a global or a system config.
  writeFileSync(join(home, "git", "attributes"), "*.txt -text\n");
  writeFileSync(join(home, "gitconfig"), `[core]\n\tattributesFile = ${join(home, "git", "attributes")}\n`);
  const conflict = { "a.txt": `${START}\nours\n${SEPARATOR}\ntheirs\n${END}\n` };
  for (const env of [
    { XDG_CONFIG_HOME: home },
    { GIT_CONFIG_GLOBAL: join(home, "gitconfig") },
    { GIT_CONFIG_SYSTEM: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "" },
  ]) {
    const { status, stderr } = check(conflict, {}, env);
    assert.equal(status, 1, JSON.stringify(env));
    assert.match(stderr, /a\.txt:1: conflict start marker/, JSON.stringify(env));
  }
});
