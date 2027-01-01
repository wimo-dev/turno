import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { sweepPlan } from "./ci-retry.mjs";

const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const jobs = yml.slice(yml.indexOf("\njobs:\n") + 7);
const ids = [...jobs.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)].map((m) => m[1]);
const block = (id) => jobs.slice(jobs.indexOf(`\n  ${id}:\n`) + 1).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
const runner = (id) => /\n {4}runs-on: (.*)\n/.exec(block(id))[1];
const runsOn = (id) => {
  const value = runner(id);
  const alias = /^\*(\S+)$/.exec(value);
  if (!alias) return value.replace(/^&\S+ /, "");
  const source = ids.find((job) => runner(job).startsWith(`&${alias[1]} `));
  assert.ok(source, `missing runner anchor: ${alias[1]}`);
  return runner(source).slice(alias[1].length + 2);
};
const LABEL = "turno-linux-self-hosted";
const GATE_LABEL = "turno-linux-gate";
const HOSTED = "ubuntu-latest";
const OWN = "wimo-dev/turno-browser";

/** Where a Linux job runs: the variable, then this repository's push to main or own pull request. */
const ROUTE =
  "vars.LINUX_RUNNER_ROUTE == 'self-hosted' && github.repository == 'wimo-dev/turno-browser' && " +
  "((github.event_name == 'push' && github.ref == 'refs/heads/main') || " +
  "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && " +
  "github.event.pull_request.user.login != 'dependabot[bot]')) && 'turno-linux-self-hosted' || 'ubuntu-latest'";
const ROUTED = ["browser", "turno-input", "native", "pull-request"];
const GATES = ["macos-scope", "macos-commit", "macos-passed", "ci-passed"];
const MACOS_MATRICES = ["check-macos", "macos"];
const LINUX_ROUTE = `\${{ ${ROUTE} }}`;
const GATE_ROUTE = LINUX_ROUTE.replace("vars.LINUX_RUNNER_ROUTE", "vars.LINUX_GATE_ROUTE").replace(LABEL, GATE_LABEL);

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
  gateRoute = route,
  event = "push",
  ref = "refs/heads/main",
  repo = OWN,
  head = OWN,
  user = "someone",
  os = HOSTED,
}) => ({
  vars: {
    ...(route === null ? {} : { LINUX_RUNNER_ROUTE: route }),
    ...(gateRoute === null ? {} : { LINUX_GATE_ROUTE: gateRoute }),
  },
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

test("route: Linux jobs share the guard and use their pool label, with no choose job", () => {
  for (const id of ROUTED) assert.equal(runsOn(id), LINUX_ROUTE, id);
  for (const id of GATES) assert.equal(runsOn(id), GATE_ROUTE, id);
  // The gate reads the browser job's result, so it waits for it.
  assert.match(block("ci-passed"), /\n {4}needs: \[.*\bbrowser\b.*\]\n/);
  assert.ok(!ids.includes("choose"));
  assert.doesNotMatch(yml, /needs\.choose|needs: choose|needs: \[[^\]]*\bchoose\b/);
  // matrix.os stays ubuntu-latest, so the browser job's name does not change with the runner.
  for (const list of block("browser").matchAll(/'(\[\s*\{[^']*\])'/g))
    for (const entry of JSON.parse(list[1])) assert.equal(entry.os, HOSTED);
});

test("route: build stays hosted and the macOS and Windows suites keep their platforms", () => {
  assert.equal(runsOn("build"), HOSTED);
  assert.equal(runsOn("windows"), "windows-latest");
  // The arm64 addon lane is on GitHub's arm runners, the ones the release builds on, not routed.
  assert.equal(runsOn("native-arm"), "ubuntu-24.04-arm");
  for (const id of MACOS_MATRICES) {
    assert.match(runsOn(id), /'macos-15-intel' \}\}$/, id);
    assert.doesNotMatch(runsOn(id), new RegExp(`${LABEL}|${GATE_LABEL}`), id);
  }
  // Every job is one or the other: a new job has to be placed here.
  const placed = [...ROUTED, ...GATES, "build", "windows", ...MACOS_MATRICES, "native-arm"];
  assert.deepEqual([...ids].sort(), placed.sort());
  for (const label of [LABEL, GATE_LABEL])
    assert.equal(yml.split(label).length - 1, 2, `${label} only in its shared route and the comment`);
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
    ["pull_request_target", { event: "pull_request_target" }, HOSTED],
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
  for (const [what, fields, expected] of cases) {
    assert.equal(evaluate(LINUX_ROUTE.slice(4, -3), run(fields)), expected, what);
    assert.equal(evaluate(GATE_ROUTE.slice(4, -3), run(fields)), expected === LABEL ? GATE_LABEL : HOSTED, what);
  }
  const mainHosted = run({ route: "hosted", gateRoute: "self-hosted" });
  assert.equal(evaluate(LINUX_ROUTE.slice(4, -3), mainHosted), HOSTED);
  assert.equal(evaluate(GATE_ROUTE.slice(4, -3), mainHosted), GATE_LABEL);

  const linuxDispatch = { ...run({ event: "workflow_dispatch" }), inputs: { linux_sha: "a".repeat(40) } };
  assert.match(yml, /^ {6}linux_sha:$/m);
  for (const id of GATES) assert.equal(evaluate(runsOn(id).slice(4, -3), linuxDispatch), HOSTED, id);
});

test("route: the sweep retries queued gates and ci passed reports on the hosted rerun", () => {
  const now = 1_800_000_000_000;
  const event = { event: "pull_request", ref: "refs/pull/1/merge" };
  const workflowRun = {
    id: 1,
    event: event.event,
    run_attempt: 1,
    head_repository: { full_name: OWN },
    updated_at: new Date(now).toISOString(),
  };
  const sweep = (active, cancelled) =>
    sweepPlan({
      repo: OWN,
      now,
      active,
      cancelled,
      cancelLabels: [GATE_LABEL],
      recoveryLabels: [GATE_LABEL],
      newest: () => workflowRun.id,
      wasRecovered: () => false,
      notes: () => [{ message: "The run was canceled by @github-actions[bot]." }],
    });

  for (const id of ["macos-passed", "ci-passed"]) {
    const route = runsOn(id).slice(4, -3);
    const label = evaluate(route, run(event));
    assert.equal(label, GATE_LABEL, id);
    const name = /^ {4}name: (.+)$/m.exec(block(id))[1];
    const queued = {
      name,
      labels: [label],
      status: "queued",
      created_at: new Date(now - 15 * 60_000).toISOString(),
    };
    assert.deepEqual(sweep([{ run: workflowRun, jobs: [queued] }], []).cancel, [workflowRun.id], id);
    const cancelled = { ...queued, status: "completed", conclusion: "cancelled" };
    assert.deepEqual(sweep([], [{ run: workflowRun, jobs: [cancelled] }]).rerun, [workflowRun.id], id);
    // The watcher has set the route to hosted by the time GitHub evaluates the rerun.
    assert.equal(evaluate(route, run({ ...event, gateRoute: "hosted" })), HOSTED, id);
  }

  const gate = block("ci-passed");
  assert.match(gate, /if: .*always\(\)/);
  assert.match(gate, /run: node scripts\/ci-green\.mjs needs/);
  const needs = { build: { result: "success" }, browser: { result: "success" }, "turno-input": { result: "success" } };
  const report = execFileSync(process.execPath, ["scripts/ci-green.mjs", "needs"], {
    cwd: new URL("../", import.meta.url),
    encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_NAME: event.event, NEEDS: JSON.stringify(needs) },
  });
  assert.equal(report.trim(), "every job passed");
});

test("route: the required checks keep their names", () => {
  const names = [...yml.matchAll(/^ {4}name: (.*)$/gm)].map((m) => m[1]);
  for (const name of ["build", "pull request rules", "ci passed"]) assert.ok(names.includes(name), name);
  assert.ok(!ids.includes("check"));
});

test("route: the measured Chrome timing budgets follow the job's own runner", () => {
  const { jobs: parsed } = parse(yml);
  // The env is the browser job's own runner, so it names the devbox label exactly when the job runs there.
  assert.equal(parsed.browser.env.CI_LINUX_RUNNER, LINUX_ROUTE);
  assert.equal(parsed.browser.env.CI_LINUX_RUNNER, parsed.browser["runs-on"]);
  for (const [id, job] of Object.entries(parsed))
    if (id !== "browser") assert.equal(job.env?.CI_LINUX_RUNNER, undefined, id);
  const source = readFileSync(new URL("../packages/browser/test/cdp-identity-chrome.test.ts", import.meta.url), "utf8");
  // The median pin wait has a budget per runner label (#1071): the measured table, the runner read
  // from the browser job's CI_LINUX_RUNNER, else the macOS jobs' CI_MACOS_RUNNER, and the median logged
  // before it is checked.
  budgetGuard(source, {
    table: "PIN_MEDIAN_BUDGET_MS",
    budgets: { [LABEL]: 50, "ubuntu-latest": 160, "macos-15-intel": 370 },
    pick: "const pinBudget = runner === undefined ? undefined : PIN_MEDIAN_BUDGET_MS[runner];\n",
    log: "`CDP pin waits: ",
    check: "if (pinBudget !== undefined) expect(reports[1].pinMedianMs).toBeLessThanOrEqual(pinBudget);\n",
  });
  const stroke = readFileSync(
    new URL("../packages/browser/test/agent-cursor-stroke-chrome.test.ts", import.meta.url),
    "utf8",
  );
  // The glide test's paired click median has a budget per CI runner label in the same way, the
  // devbox's included, and every other runner keeps 35 ms (#1071).
  budgetGuard(stroke, {
    table: "GLIDE_PAIRED_BUDGET_MS",
    budgets: { [LABEL]: 120, "ubuntu-latest": 150, "macos-15-intel": 110 },
    pick: "const glideBudget = (runner === undefined ? undefined : GLIDE_PAIRED_BUDGET_MS[runner]) ?? 35;\n",
    log: "`stroke on ${stroked.elements} elements: ",
    check: "    expect(pairedMedian).toBeLessThanOrEqual(glideBudget);\n",
  });
  // The late line drawn in time is asserted only on the devbox runner (#1074).
  assert.match(
    stroke,
    new RegExp(`if \\(process\\.env\\.CI_LINUX_RUNNER === "${LABEL}"\\) expect\\(stroke\\.drawn\\)\\.toBe\\(10\\)`),
  );
});

/**
 * A per-runner budget of a Chrome test: its table holds exactly `budgets`, every label in it is one
 * ci.yml runs on, the runner is the browser job's CI_LINUX_RUNNER, else the macOS jobs'
 * CI_MACOS_RUNNER, and the measured value is logged before its check.
 */
function budgetGuard(source, { table, budgets, pick, log, check }) {
  const body = new RegExp(`const ${table}: Record<string, number> = \\{([^}]*)\\}`).exec(source)?.[1];
  assert.ok(body, table);
  const found = Object.fromEntries([...body.matchAll(/"([^"]+)": (\d+)/g)].map((m) => [m[1], Number(m[2])]));
  assert.deepEqual(found, budgets, table);
  for (const label of Object.keys(found)) assert.ok(yml.includes(`'${label}'`), label);
  assert.ok(source.includes("const runner = process.env.CI_LINUX_RUNNER ?? process.env.CI_MACOS_RUNNER;\n"), table);
  assert.ok(source.includes(pick), pick);
  assert.ok(source.includes(check), check);
  const logged = source.indexOf(log);
  assert.ok(logged >= 0 && logged < source.indexOf(check), `${table}: the value is logged before its check`);
}
