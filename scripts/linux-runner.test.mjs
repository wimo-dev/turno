import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const jobs = yml.slice(yml.indexOf("\njobs:\n") + 7);
const ids = [...jobs.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)].map((m) => m[1]);
const block = (id) => jobs.slice(jobs.indexOf(`\n  ${id}:\n`) + 1).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
const runsOn = (id) => /\n {4}runs-on: (.*)\n/.exec(block(id))[1];
const LABEL = "turno-linux-self-hosted";
const HOSTED = "ubuntu-latest";
const OWN = "wimo-dev/turno";

/** Where a Linux job runs: the variable, then this repository's push to main or own pull request. */
const ROUTE =
  "vars.LINUX_RUNNER_ROUTE == 'self-hosted' && (github.repository == 'wimo-dev/turno' || github.repository == 'wimo-dev/turno-browser') && " +
  "((github.event_name == 'push' && github.ref == 'refs/heads/main') || " +
  "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && " +
  "github.event.pull_request.user.login != 'dependabot[bot]')) && 'turno-linux-self-hosted' || 'ubuntu-latest'";
const ROUTED = ["macos-scope", "browser", "check", "turno-input", "pull-request"];
const want = (id) =>
  id === "browser" ? `\${{ matrix.os == 'ubuntu-latest' && (${ROUTE}) || matrix.os }}` : `\${{ ${ROUTE} }}`;

/**
 * GitHub's expression syntax, the part runs-on uses here: 'strings', null, context paths, ==, !=,
 * &&, || and parentheses. As on GitHub, && and || return an operand and == on two strings ignores
 * case. Missing values compare as null; every literal here is non-empty, where GitHub gives the
 * same.
 */
function evaluate(source, context) {
  const tokens = source.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[()]|[A-Za-z_][\w.-]*|\S/g);
  let at = 0;
  const next = () => tokens[at++];
  const primary = () => {
    const token = next();
    if (token === "(") {
      const value = or();
      assert.equal(next(), ")");
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (token === "null") return null;
    assert.match(token, /^[A-Za-z_][\w.-]*$/, `unexpected ${token}`);
    return token.split(".").reduce((value, key) => value?.[key] ?? null, context);
  };
  const equal = (a, b) =>
    typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
  const comparison = () => {
    const left = primary();
    if (tokens[at] !== "==" && tokens[at] !== "!=") return left;
    const op = next();
    return equal(left, primary()) === (op === "==");
  };
  const truthy = (value) => value !== null && value !== "" && value !== false;
  const and = () => {
    let value = comparison();
    while (tokens[at] === "&&") {
      next();
      const right = comparison();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  function or() {
    let value = and();
    while (tokens[at] === "||") {
      next();
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  }
  const value = or();
  assert.equal(at, tokens.length, `left over: ${tokens.slice(at).join(" ")}`);
  return value;
}

/** A run's contexts: the route (null: unset), the event, and for a pull request its head repository and author. */
const run = ({
  route = "self-hosted",
  event = "push",
  ref = "refs/heads/main",
  repo = OWN,
  head = OWN,
  user = "someone",
  os = HOSTED,
}) => ({
  vars: route === null ? {} : { LINUX_RUNNER_ROUTE: route },
  matrix: { os },
  github: {
    repository: repo,
    event_name: event,
    ref,
    event:
      event === "pull_request"
        ? { pull_request: { head: { repo: head && { full_name: head } }, user: { login: user } } }
        : {},
  },
});

test("route: every Linux job carries the same expression, and no choose job is left", () => {
  for (const id of ROUTED) assert.equal(runsOn(id), want(id), id);
  // The gate reads the browser job's result, so it waits for it.
  assert.match(block("check"), /\n {4}needs: browser\n/);
  assert.ok(!ids.includes("choose"));
  assert.doesNotMatch(yml, /needs\.choose|needs: choose|needs: \[[^\]]*\bchoose\b/);
  // matrix.os stays ubuntu-latest, so the browser job's name does not change with the runner.
  for (const list of block("browser").matchAll(/'(\[\s*\{[^']*\])'/g))
    for (const entry of JSON.parse(list[1])) assert.equal(entry.os, HOSTED);
});

test("route: build, ci passed, the macOS jobs and Windows stay on the hosted runners", () => {
  // build is required: a stopped self-hosted box must never hold a merge.
  for (const id of ["build", "ci-passed", "macos-commit", "macos-passed"]) assert.equal(runsOn(id), HOSTED, id);
  assert.equal(runsOn("windows"), "windows-latest");
  for (const id of ["check-macos", "macos"]) {
    assert.match(runsOn(id), /'macos-latest' \}\}$/, id);
    assert.doesNotMatch(runsOn(id), new RegExp(LABEL), id);
  }
  // Every job is one or the other: a new job has to be placed here.
  const placed = [...ROUTED, "build", "ci-passed", "macos-commit", "macos-passed", "windows", "check-macos", "macos"];
  assert.deepEqual([...ids].sort(), placed.sort());
  assert.equal(yml.split(LABEL).length - 1, ROUTED.length + 1, "the label only in the routed jobs and the comment");
});

test("route: the expression sends only this repository's push to main and own pull request", () => {
  const cases = [
    [
      "renamed repository",
      { event: "pull_request", repo: "wimo-dev/turno-browser", head: "wimo-dev/turno-browser" },
      LABEL,
    ],
    ["different repository", { event: "pull_request", repo: "wimo-dev/turno-browser" }, HOSTED],
    ["own push to main", {}, LABEL],
    ["push to another branch", { ref: "refs/heads/other" }, HOSTED],
    ["a fork's own push to its main", { repo: "someone/turno" }, HOSTED],
    ["same-repo pull request", { event: "pull_request", ref: "refs/pull/1/merge" }, LABEL],
    ["fork pull request", { event: "pull_request", head: "someone/turno" }, HOSTED],
    ["pull request whose head repository is gone", { event: "pull_request", head: null }, HOSTED],
    ["dependabot pull request", { event: "pull_request", user: "dependabot[bot]" }, HOSTED],
    ["Dependabot pull request", { event: "pull_request", user: "Dependabot[bot]" }, HOSTED],
    ["merge_group", { event: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-1" }, HOSTED],
    ["workflow_dispatch", { event: "workflow_dispatch" }, HOSTED],
    ["schedule", { event: "schedule" }, HOSTED],
    ["route unset", { route: null }, HOSTED],
    ["route empty", { route: "" }, HOSTED],
    ["route hosted", { route: "hosted" }, HOSTED],
    // The manual hold (docs/RELEASING.md): hosted in any case, as any value but self-hosted.
    ["route hosted-hold", { route: "hosted-hold" }, HOSTED],
    ['route " Hosted-Hold ", mixed case with spaces around', { route: " Hosted-Hold " }, HOSTED],
    // GitHub's == ignores case: a mixed-case value routes as self-hosted does (docs/RELEASING.md).
    ["route Self-Hosted", { route: "Self-Hosted" }, LABEL],
    ["route self-hosted with a space", { route: "self-hosted " }, HOSTED],
  ];
  for (const [what, fields, runner] of cases) {
    for (const id of ["check", "browser"])
      assert.equal(evaluate(want(id).slice(4, -3), run(fields)), runner, `${id}: ${what}`);
  }
  assert.equal(evaluate(want("browser").slice(4, -3), run({ os: "macos-latest" })), "macos-latest");
});

test("route: the required checks keep their names", () => {
  const names = [...yml.matchAll(/^ {4}name: (.*)$/gm)].map((m) => m[1]);
  for (const name of [
    "build",
    "check (ubuntu-latest, node ${{ matrix.node }})",
    "turno-input (linux)",
    "pull request rules",
  ])
    assert.ok(names.includes(name), name);
  assert.match(block("check"), /\n {8}node: \[22, 24, 26\]\n/);
});
