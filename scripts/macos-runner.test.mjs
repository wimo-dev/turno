import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

/**
 * The runner expression of ci.yml's macOS jobs, evaluated as JavaScript. GitHub compares strings
 * without case (==, !=, contains), so every string, in the context and in the expression, is
 * lower-cased first and then compared exactly; &&, || and fromJSON of a literal mean the same.
 */
function runner(expr, { event, variable, headRepo = "wimo-dev/turno", author = "someone" }) {
  const js = expr
    .replace(/'[^']*'/g, (literal) => literal.toLowerCase())
    .replace(/fromJSON\('([^']*)'\)/g, "$1")
    .replace(/contains\(/g, "has(")
    .replace(/([!=])=/g, "$1==");
  const low = (value) => value?.toLowerCase();
  const pr = { head: { repo: { full_name: low(headRepo) } }, user: { login: low(author) } };
  const github = { event_name: event, event: { pull_request: pr } };
  const has = (list, item) => list.includes(item);
  return new Function("github", "vars", "has", `return (${js});`)(github, { MACOS_RUNNER: low(variable) }, has);
}

// This routes trusted events of an unchanged ci.yml. It cannot keep a fork off the Mac: a fork's
// pull request runs its own copy of the workflows (docs/RELEASING.md, MACOS_RUNNER).
test("ci.yml: the macOS runner by variable, never the Mac for a fork's or Dependabot's pull request", () => {
  // check-macos's expression, which the browser job's macOS lines wrap.
  const expr = /\n {2}check-macos:\n(?: {4}.*\n)*? {4}runs-on: \$\{\{ (.*) \}\}\n/.exec(yml)[1];
  const lines = [...yml.matchAll(/^ {4}runs-on: \$\{\{ (.*) \}\}$/gm)]
    .map((m) => m[1])
    .filter((l) => /macos|air/i.test(l));
  assert.deepEqual(lines.sort(), [expr, `matrix.os == 'macos-latest' && (${expr}) || matrix.os`].sort());

  const air = "turno-macos-air";
  const gh = "macos-latest";
  for (const event of ["push", "merge_group", "pull_request"])
    for (const [variable, want] of [
      [undefined, gh],
      ["", gh],
      ["github", gh],
      ["air", air],
      ["Air", air],
      ["AIR", air],
      ["airr", gh],
    ])
      assert.equal(runner(expr, { event, variable }), want, `${event}, ${variable}`);
  assert.equal(runner(expr, { event: "pull_request", variable: "air", headRepo: "Wimo-Dev/Turno" }), air);
  assert.equal(runner(expr, { event: "pull_request", variable: "air", headRepo: "fork/turno" }), gh);
  for (const author of ["dependabot[bot]", "Dependabot[bot]"])
    assert.equal(runner(expr, { event: "pull_request", variable: "air", author }), gh, author);
  // Events ci.yml does not have, or may gain later, are not trusted by default.
  for (const event of ["pull_request_target", "issue_comment", "workflow_run", "schedule", "workflow_dispatch"])
    assert.equal(runner(expr, { event, variable: "air" }), gh, event);
});
