import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));

/** Runs a copy of changeset-names.mjs in a folder whose path has a space, with one package. */
function check(t, changeset) {
  const dir = mkdtempSync(join(tmpdir(), "changeset names with space-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ["scripts", "packages/a", ".changeset"]) mkdirSync(join(dir, sub), { recursive: true });
  copyFileSync(join(here, "changeset-names.mjs"), join(dir, "scripts", "changeset-names.mjs"));
  writeFileSync(join(dir, "packages/a/package.json"), JSON.stringify({ name: "a", version: "1.0.0" }));
  writeFileSync(join(dir, ".changeset/one.md"), changeset);
  try {
    execFileSync(process.execPath, [join(dir, "scripts", "changeset-names.mjs")], { stdio: "pipe" });
    return { ok: true };
  } catch (error) {
    return { ok: false, stderr: String(error.stderr) };
  }
}

test("a changeset that names a workspace package passes, from a checkout whose path has a space", (t) => {
  assert.deepEqual(check(t, '---\n"a": patch\n---\n\nA fix.\n'), { ok: true });
});

test("a changeset that names an unknown package fails, from a checkout whose path has a space", (t) => {
  const { ok, stderr } = check(t, '---\n"b": patch\n---\n\nA fix.\n');
  assert.equal(ok, false);
  assert.match(stderr, /one\.md: "b" is not a workspace package/);
});

// A file URL's pathname keeps percent escapes (a space is %20), so a script that takes a path
// from it reads nothing in a checkout whose path has one. fileURLToPath gives the path.
test("no script takes a path from the pathname of its own URL", () => {
  const found = readdirSync(here)
    .filter((file) => file.endsWith(".mjs"))
    .filter((file) => /import\.meta\.url\)\.pathname/.test(readFileSync(join(here, file), "utf8")));
  assert.deepEqual(found, []);
});
