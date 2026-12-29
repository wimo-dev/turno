import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const jobs = yml.slice(yml.indexOf("\njobs:\n") + 7);
const ids = [...jobs.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)].map((m) => m[1]);
const block = (id) => jobs.slice(jobs.indexOf(`\n  ${id}:\n`) + 1).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
const runsOn = (id) => /\n {4}runs-on: (.*)\n/.exec(block(id))[1];
const LABEL = "turno-linux-self-hosted";
const HOSTED = "ubuntu-latest";
const OWN = "wimo-dev/turno-browser";

/** Where a Linux job runs: the variable, then this repository's push to main or own pull request. */
const ROUTE =
  "vars.LINUX_RUNNER_ROUTE == 'self-hosted' && github.repository == 'wimo-dev/turno-browser' && " +
  "((github.event_name == 'push' && github.ref == 'refs/heads/main') || " +
  "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && " +
  "github.event.pull_request.user.login != 'dependabot[bot]')) && 'turno-linux-self-hosted' || 'ubuntu-latest'";
const ROUTED = ["browser", "turno-input", "pull-request"];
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
    if (token === "!") return !truthy(primary());
    if (token === "(") {
      const value = or();
      assert.equal(next(), ")");
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (token === "startsWith" || token === "format") {
      assert.equal(next(), "(");
      const args = [or()];
      while (tokens[at] === ",") {
        next();
        args.push(or());
      }
      assert.equal(next(), ")");
      const [first, second] = args;
      return token === "startsWith"
        ? String(first ?? "")
            .toLowerCase()
            .startsWith(second.toLowerCase())
        : first.replace(/\{(\d+)\}/g, (_, index) => args[Number(index) + 1]);
    }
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

test("concurrency: version pushes keep their own ci passed gate and per-commit group", () => {
  const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const gateName = /\n {4}name: (.+)\n/.exec(block("ci-passed"))[1];
  assert.equal(gateName, "ci passed");
  const { jobs: releaseJobs } = parse(release);
  const ciGate = releaseJobs["ci-gate"];
  assert.equal(ciGate.needs, "build");
  assert.deepEqual(ciGate.permissions, { actions: "write", checks: "read" });
  assert.equal(releaseJobs.publish.permissions.actions, "read");
  assert.equal(releaseJobs.publish.permissions.checks, undefined);
  for (const [job, name] of [
    [ciGate, "Wait for ci passed"],
    [releaseJobs.publish, "ci still passed"],
  ]) {
    assert.ok(job.steps.find((step) => step.name === name)?.run.includes(`select(.name == "${gateName}")`), name);
  }
  const version = /commit-message: "(.*)"/.exec(release)[1];
  assert.equal(version, "chore(release): version packages");
  assert.ok(release.includes(`pr-title: "${version}"`));
  assert.ok(yml.includes(`startsWith(github.event.head_commit.message, '${version}')`));
  const [, quarantine] = /CI_SKIP_QUARANTINED: >-\n\s+\$\{\{ ([\s\S]*?) \}\}/.exec(block("browser"));
  for (const [event_name, ref, message, expected] of [
    ["push", "refs/heads/main", `${version} (#1)`, "1"],
    ["push", "refs/heads/main", "fix: ordinary change", ""],
    ["push", "refs/heads/feature", version, ""],
    ["pull_request", "refs/pull/1/merge", version, ""],
    ["schedule", "refs/heads/main", version, ""],
  ]) {
    assert.equal(evaluate(quarantine, { github: { event_name, ref, event: { head_commit: { message } } } }), expected);
  }
  const sha = "a".repeat(40);
  const versionPushes = [
    ["9cfb511c37ecb9db57684984ef7976830b353301", "chore(release): version packages (#1012)"],
    ["d6e9d3f072b6b4e9f6213415731ba700e132ae58", "chore(release): version packages (#1004)"],
  ];
  for (const name of ["ci", "install"]) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
    const [, group, cancel] = /^concurrency:\n {2}group: (.*(?:\n {4}.*)*)\n {2}cancel-in-progress: (.*)$/m.exec(
      workflow,
    );
    const groupExpression = group.replace(/^>-\n/, "").replace(/\s+/g, " ").trim();
    const run = (event, ref, message = "fix: ordinary change", head = sha) => {
      const context = {
        github: { event_name: event, ref, sha: head, run_id: "19", event: { head_commit: { message } } },
      };
      const expand = (line) => line.replace(/\$\{\{ (.*?) \}\}/g, (_, expression) => evaluate(expression, context));
      return [expand(groupExpression), expand(cancel)];
    };
    const main = "refs/heads/main";
    assert.deepEqual(run("push", main), [`${name}-main`, "false"]);
    for (const [head, title] of [[sha, version], ...versionPushes])
      assert.deepEqual(run("push", main, title, head), [
        name === "ci" ? `ci-${main}-${head}` : "install-main",
        "false",
      ]);
    assert.deepEqual(run("push", "refs/heads/other"), [`${name}-refs/heads/other-${sha}`, "false"]);
    assert.deepEqual(run("pull_request", "refs/pull/12/merge"), [`${name}-refs/pull/12/merge-`, "true"]);
    assert.deepEqual(run("merge_group", "refs/heads/queue"), [`${name}-refs/heads/queue-`, "false"]);
    for (const event of ["schedule", "workflow_dispatch"])
      assert.deepEqual(run(event, main), [`${name}-${main}-${name === "ci" ? "19" : ""}`, "false"]);
  }
});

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
  assert.match(block("ci-passed"), /\n {4}needs: \[.*\bbrowser\b.*\]\n/);
  assert.ok(!ids.includes("choose"));
  assert.doesNotMatch(yml, /needs\.choose|needs: choose|needs: \[[^\]]*\bchoose\b/);
  // matrix.os stays ubuntu-latest, so the browser job's name does not change with the runner.
  for (const list of block("browser").matchAll(/'(\[\s*\{[^']*\])'/g))
    for (const entry of JSON.parse(list[1])) assert.equal(entry.os, HOSTED);
});

test("route: build, ci passed, the macOS jobs and Windows stay on the hosted runners", () => {
  // build is required: a stopped self-hosted box must never hold a merge.
  for (const id of ["build", "ci-passed", "macos-scope", "macos-commit", "macos-passed"])
    assert.equal(runsOn(id), HOSTED, id);
  assert.equal(runsOn("windows"), "windows-latest");
  for (const id of ["check-macos", "macos"]) {
    assert.match(runsOn(id), /'macos-15-intel' \}\}$/, id);
    assert.doesNotMatch(runsOn(id), new RegExp(LABEL), id);
  }
  // Every job is one or the other: a new job has to be placed here.
  const placed = [
    ...ROUTED,
    "build",
    "ci-passed",
    "macos-scope",
    "macos-commit",
    "macos-passed",
    "windows",
    "check-macos",
    "macos",
  ];
  assert.deepEqual([...ids].sort(), placed.sort());
  assert.equal(yml.split(LABEL).length - 1, ROUTED.length + 1, "the label only in the routed jobs and the comment");
});

test("route: the expression sends only this repository's push to main and own pull request", () => {
  const cases = [
    ["different repository", { event: "pull_request", repo: "someone/turno" }, HOSTED],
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
    for (const id of ["turno-input", "browser"])
      assert.equal(evaluate(want(id).slice(4, -3), run(fields)), runner, `${id}: ${what}`);
  }
  assert.equal(evaluate(want("browser").slice(4, -3), run({ os: "macos-latest" })), "macos-latest");
});

test("route: the required checks keep their names", () => {
  const names = [...yml.matchAll(/^ {4}name: (.*)$/gm)].map((m) => m[1]);
  for (const name of ["build", "pull request rules", "ci passed"]) assert.ok(names.includes(name), name);
  assert.ok(!ids.includes("check"));
});
