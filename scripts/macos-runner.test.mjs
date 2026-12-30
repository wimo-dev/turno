import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

import { INTEL_LIST, readQuarantine } from "./flake-quarantine.mjs";

const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const { jobs } = parse(yml);

test("ci.yml: the Intel quarantine requires an Intel route in check-macos", () => {
  if (readQuarantine(INTEL_LIST).length === 0) return;
  const checkRunner = jobs["check-macos"]["runs-on"];
  const expr = /^\$\{\{ (.*) \}\}$/.exec(checkRunner)?.[1];
  const routes = expr
    ? ["pull_request", "merge_group"].flatMap((event) => [
        runner(expr, { event }),
        runner(expr, { event, variable: "air" }),
        runner(expr, { event, variable: "air", headRepo: "someone/turno" }),
      ])
    : [checkRunner];
  assert.ok(routes.includes("macos-15-intel"), "Remove scripts/flake-quarantine-intel.json with #1018");
});

test("ci.yml: both macOS jobs pass their runs-on label to Vitest", () => {
  for (const job of [jobs["check-macos"], jobs.macos]) {
    assert.equal(job.env.CI_MACOS_RUNNER, job["runs-on"]);
  }
});

/**
 * The runner expression of ci.yml's macOS jobs, evaluated as JavaScript. GitHub compares strings
 * without case (==, !=, contains), so every string, in the context and in the expression, is
 * lower-cased first; ==, !=, &&, || and fromJSON of a literal then mean the same. That makes the
 * case of the expression's own strings invisible here: GitHub ignores it too.
 */
function runner(
  expr,
  { event, variable, input, repository = "wimo-dev/turno-browser", headRepo = repository, author = "someone" },
) {
  const js = expr
    .replace(/'[^']*'/g, (literal) => literal.toLowerCase())
    .replace(/fromJSON\('([^']*)'\)/g, "$1")
    .replace(/contains\(/g, "has(");
  const low = (value) => value?.toLowerCase();
  const pr = { head: { repo: { full_name: low(headRepo) } }, user: { login: low(author) } };
  const github = { repository: low(repository), event_name: event, event: { pull_request: pr } };
  const has = (list, item) => list.includes(item);
  const run = new Function("github", "vars", "inputs", "has", `return (${js});`);
  return run(github, { MACOS_RUNNER: low(variable) }, { macos_runner: low(input) }, has);
}

// This routes trusted events of an unchanged ci.yml. It cannot keep a fork off the Mac: a fork's
// pull request runs its own copy of the workflows (docs/RELEASING.md, "The self-hosted Mac").
test("ci.yml: the macOS runner by variable, by the run-by-hand input, never the Mac for a fork's or Dependabot's pull request", () => {
  const [expr, full] = ["check-macos", "macos"].map((id) => {
    const job = yml.split(`\n  ${id}:\n`)[1].split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
    const match = /^ {4}runs-on: \$\{\{ (.*) \}\}$/m.exec(job);
    assert.ok(match, `${id} routes every matrix part with one expression`);
    return match[1];
  });
  assert.equal(expr, full);
  const input = /\n {6}macos_runner:\n(?: {8}.*\n)+/.exec(yml)?.[0] ?? "";
  assert.match(input, /type: choice\n {8}options: \[github, air\]\n {8}default: github\n/);
  assert.doesNotMatch(yml.replaceAll(expr, ""), /inputs\.macos_runner/, "only runs-on reads the input");

  const air = "turno-macos-air";
  const gh = "macos-15-intel";
  const renamed = { event: "pull_request", variable: "air", repository: "wimo-dev/turno-browser" };
  assert.equal(runner(expr, renamed), air);
  assert.equal(runner(expr, { ...renamed, headRepo: "someone/turno" }), gh);
  for (const event of ["push", "merge_group", "schedule", "pull_request"]) {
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
    // The input is read on a run by hand only.
    assert.equal(runner(expr, { event, input: "air" }), gh, `${event} ignores the input`);
  }
  assert.equal(runner(expr, { event: "pull_request", variable: "air", headRepo: "Wimo-Dev/Turno-Browser" }), air);
  assert.equal(runner(expr, { event: "pull_request", variable: "air", input: "air", headRepo: "fork/turno" }), gh);
  for (const author of ["dependabot[bot]", "Dependabot[bot]"])
    assert.equal(runner(expr, { event: "pull_request", variable: "air", author }), gh, author);
  // A run by hand: the input wins over the variable, both ways.
  for (const [variable, input, want] of [
    [undefined, "air", air],
    ["air", "github", gh],
    ["air", "air", air],
    [undefined, "github", gh],
  ])
    assert.equal(runner(expr, { event: "workflow_dispatch", variable, input }), want, `${variable}, ${input}`);
  // Events ci.yml does not have, or may gain later, are not trusted by default.
  for (const event of ["pull_request_target", "issue_comment", "workflow_run"])
    assert.equal(runner(expr, { event, variable: "air", input: "air" }), gh, event);
});
