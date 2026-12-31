import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

// npm checks a package's repository.url against the repository its provenance names, and rejects
// the publish when they differ. Every public package publishes from this repository, so each one
// must name the same repository as turno-browser, and its own folder in it.
const root = new URL("..", import.meta.url);
const read = (dir) => JSON.parse(readFileSync(new URL(`packages/${dir}/package.json`, root), "utf8"));

test("every public package names this repository, its own folder and its issues", () => {
  const browser = read("browser");
  assert.match(browser.repository.url, /^git\+https:\/\/github\.com\/[^/]+\/[^/]+\.git$/);
  const dirs = readdirSync(new URL("packages/", root)).filter((dir) =>
    existsSync(new URL(`packages/${dir}/package.json`, root)),
  );
  const problems = [];
  for (const dir of dirs) {
    const pkg = read(dir);
    if (pkg.private) continue;
    if (pkg.repository?.url !== browser.repository.url)
      problems.push(`${pkg.name}: repository.url is ${pkg.repository?.url}, not ${browser.repository.url}`);
    if (pkg.repository?.directory !== `packages/${dir}`)
      problems.push(`${pkg.name}: repository.directory is ${pkg.repository?.directory}, not packages/${dir}`);
    if (pkg.bugs?.url !== browser.bugs.url)
      problems.push(`${pkg.name}: bugs.url is ${pkg.bugs?.url}, not ${browser.bugs.url}`);
  }
  assert.deepEqual(problems, []);
});
