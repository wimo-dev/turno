import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUILD_JOB,
  look,
  MACOS_JOB,
  NotGreen,
  needsProblems,
  PASSED_JOB,
  releaseOptions,
  runnerCuts,
  SMOKE_MACOS_JOB,
  smokeMacosVerdict,
  waitForGreen,
  waitForMacosSmoke,
} from "./ci-green.mjs";
import { parse } from "yaml";
import { PYTHON_MANIFEST, pythonManifests, REUSE_REQUIREMENTS, reusePins } from "./python-manifests.mjs";

const repo = "owner/repo";
const sha = "a".repeat(40);
const STEPS = [{ name: "Set up job" }];
/** A build job of ci, ended with `conclusion` (or not ended, with `status`), having run its steps. */
const build = (conclusion = "success", fields = {}) => ({
  id: 3,
  name: BUILD_JOB,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  steps: STEPS,
  ...fields,
});

/** A fake API over a list of runs of pushes and the jobs of each run's attempt (pages). */
function fakeApi(runs, jobsOf = () => [[build()]], notes = {}) {
  return (path) => {
    if (path.endsWith("/workflows/ci.yml")) return { id: 7, path: ".github/workflows/ci.yml" };
    if (path.includes("/runs?")) return { workflow_runs: runs() };
    const annotations = /check-runs\/(\d+)\/annotations/.exec(path);
    if (annotations) return notes[annotations[1]] ?? [];
    const attempt = /runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(path);
    return jobsOf(Number(attempt[1]), Number(attempt[2])).map((jobs) => ({ jobs }));
  };
}
const run = (fields) => ({
  id: 1,
  run_attempt: 1,
  head_sha: sha,
  event: "push",
  head_repository: { full_name: repo },
  status: "completed",
  conclusion: "success",
  created_at: new Date(0).toISOString(),
  html_url: "https://example.test/run",
  ...fields,
});

test("the ci passed job accepts only a helper skipped by the pull request scope", () => {
  const needs = {
    build: { result: "success", outputs: { turno_input: "false" } },
    browser: { result: "success" },
    "turno-input": { result: "skipped" },
  };
  assert.deepEqual(needsProblems(needs, "pull_request"), []);
  for (const event of ["push", "merge_group", undefined]) {
    assert.deepEqual(needsProblems(needs, event), ["turno-input: skipped"]);
  }
  for (const outputs of [{ turno_input: "true" }, {}]) {
    assert.deepEqual(needsProblems({ ...needs, build: { ...needs.build, outputs } }, "pull_request"), [
      "turno-input: skipped",
    ]);
  }
  for (const id of Object.keys(needs)) {
    for (const result of ["failure", "cancelled"]) {
      assert.ok(
        needsProblems({ ...needs, [id]: { ...needs[id], result } }, "pull_request").includes(`${id}: ${result}`),
      );
    }
  }
  assert.deepEqual(needsProblems({ ...needs, browser: { result: "skipped" } }, "pull_request"), ["browser: skipped"]);
  assert.deepEqual(needsProblems({}, "push"), ["no job results to check"]);
});

test("the ci passed job accepts the native core skipped by the pull request scope, and only then", () => {
  const needs = {
    build: { result: "success", outputs: { turno_input: "true", native: "false" } },
    browser: { result: "success" },
    "turno-input": { result: "success" },
    native: { result: "skipped" },
  };
  assert.deepEqual(needsProblems(needs, "pull_request"), []);
  const inScope = { ...needs, build: { ...needs.build, outputs: { turno_input: "true", native: "true" } } };
  assert.deepEqual(needsProblems(inScope, "pull_request"), ["native: skipped"]);
  for (const event of ["push", "merge_group"]) assert.deepEqual(needsProblems(needs, event), ["native: skipped"]);
  // Each job needs its own scope output: the helper's does not excuse the native core.
  const helperOnly = { ...needs, build: { ...needs.build, outputs: { turno_input: "false", native: "true" } } };
  assert.deepEqual(needsProblems(helperOnly, "pull_request"), ["native: skipped"]);
  // A pull request that touches neither skips both.
  const neither = {
    ...needs,
    build: { ...needs.build, outputs: { turno_input: "false", native: "false" } },
    "turno-input": { result: "skipped" },
  };
  assert.deepEqual(needsProblems(neither, "pull_request"), []);
  assert.deepEqual(needsProblems({ ...needs, native: { result: "failure" } }, "pull_request"), ["native: failure"]);
});

test("the ci passed job accepts the arm64 addon lane skipped only with the native core, and only then", () => {
  const needs = {
    build: { result: "success", outputs: { turno_input: "false", native: "false" } },
    browser: { result: "success" },
    "turno-input": { result: "skipped" },
    native: { result: "skipped" },
    "native-arm": { result: "skipped" },
  };
  assert.deepEqual(needsProblems(needs, "pull_request"), []);
  // In scope, a skip is a problem, as is a failure or a cancel anywhere.
  const inScope = {
    ...needs,
    "turno-input": { result: "success" },
    build: { ...needs.build, outputs: { turno_input: "true", native: "true" } },
  };
  assert.deepEqual(needsProblems(inScope, "pull_request"), ["native: skipped", "native-arm: skipped"]);
  const ran = { ...needs, "turno-input": { result: "success" }, native: { result: "success" } };
  assert.deepEqual(needsProblems(ran, "pull_request"), []);
  assert.deepEqual(needsProblems({ ...ran, "native-arm": { result: "failure" } }, "pull_request"), [
    "native-arm: failure",
  ]);
  assert.deepEqual(needsProblems({ ...ran, "native-arm": { result: "cancelled" } }, "pull_request"), [
    "native-arm: cancelled",
  ]);
  // Out of scope is a pull request's rule: every other event runs the lane.
  const push = { ...needs, "turno-input": { result: "success" }, native: { result: "success" } };
  for (const event of ["push", "schedule", "merge_group"])
    assert.deepEqual(needsProblems(push, event), ["native-arm: skipped"], event);
  // No other job gets the excuse: a skipped browser shard still fails the gate.
  assert.deepEqual(needsProblems({ ...needs, browser: { result: "skipped" } }, "pull_request"), ["browser: skipped"]);
});

test("release: passes once the build job succeeded, across pages, whatever the rest of the run does", () => {
  const api = fakeApi(
    () => [run({ run_attempt: 3, status: "in_progress", conclusion: null })],
    () => [[{ name: "browser (ubuntu-latest, node 22, 1/2)", status: "in_progress" }], [build()]],
  );
  assert.deepEqual(look({ repo, sha, api }).pass, { id: 1, attempt: 3, url: "https://example.test/run" });
  // A red test job, a red ci passed or a failed run: not the release's gate any more.
  const red = fakeApi(
    () => [run({ conclusion: "failure" })],
    () => [[build(), { name: PASSED_JOB, status: "completed", conclusion: "failure", steps: STEPS }]],
  );
  assert.equal(look({ repo, sha, api: red }).pass.id, 1);
});

test("release: waits for the build job, and fails at once when it ran and failed", () => {
  const running = (job) =>
    fakeApi(
      () => [run({ status: "in_progress", conclusion: null })],
      () => [job],
    );
  assert.match(look({ repo, sha, api: running([]) }).wait, /has no build job yet/);
  assert.match(look({ repo, sha, api: running([build(null, { status: "queued" })]) }).wait, /build is queued/);
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped"])
    assert.throws(
      () => look({ repo, sha, api: running([build(conclusion)]) }),
      new RegExp(`build ended with ${conclusion}`),
    );
  assert.throws(
    () =>
      look({
        repo,
        sha,
        api: fakeApi(
          () => [run()],
          () => [[]],
        ),
      }),
    /ended with no "build" job/,
  );
  assert.throws(
    () =>
      look({
        repo,
        sha,
        api: fakeApi(
          () => [run()],
          () => [[build(), build()]],
        ),
      }),
    /2 "build" jobs/,
  );
});

test("release: the newest run counts, and a run of another commit, event or repository never does", () => {
  const runs = () => [run({ id: 1 }), run({ id: 2, created_at: new Date(1000).toISOString() })];
  const jobs = (id) => [[build(id === 2 ? "failure" : "success")]];
  assert.throws(() => look({ repo, sha, api: fakeApi(runs, jobs) }), /run \(attempt 1\): build ended with failure/);
  const others = () => [
    run({ head_sha: "b".repeat(40) }),
    run({ event: "pull_request" }),
    run({ head_repository: { full_name: "fork/repo" } }),
  ];
  assert.match(look({ repo, sha, api: fakeApi(others) }).wait, /no ci run/);
});

test("release: checks the commit of --sha, else GITHUB_SHA, and knows when it is older", () => {
  const env = { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha };
  const version = "b".repeat(40);
  assert.deepEqual(releaseOptions(["release", "--wait", "240"], env), {
    repo,
    sha,
    older: false,
    waitMs: 240 * 60_000,
  });
  assert.deepEqual(releaseOptions(["release", "--wait", "240", "--sha", version], env), {
    repo,
    sha: version,
    older: true,
    waitMs: 240 * 60_000,
  });
  assert.equal(releaseOptions(["release", "--sha", sha, "--wait", "1"], env).older, false);
  const wrong = [["release"], ["release", "--sha", version], ["release", "--wait", "x"]];
  for (const args of [...wrong, ["release", "--wait"]]) {
    assert.throws(() => releaseOptions(args, env), /usage/);
  }
  const short = ["release", "--wait", "1", "--sha", "main"];
  assert.throws(() => releaseOptions(short, env), /not a full commit id/);
  const noSha = { GITHUB_REPOSITORY: repo };
  assert.throws(() => releaseOptions(["release", "--wait", "1"], noSha), /must be set/);
});

test("an older commit with no ci run of its push fails at once: it never gets one", async () => {
  const none = fakeApi(() => []);
  assert.throws(
    () => look({ repo, sha, api: none, older: true }),
    /no ci run of a push of a{40} to main: .*on its own/,
  );
  assert.match(look({ repo, sha, api: none }).wait, /no ci run/);
  let clock = 0;
  const pause = async (ms) => {
    clock += ms;
  };
  const options = { repo, sha, older: true, waitMs: 60 * 60_000, api: none, pause };
  await assert.rejects(waitForGreen({ ...options, now: () => clock, log: () => {} }), NotGreen);
  assert.equal(clock, 0);
  // When its push has a run, an older commit is checked as any other.
  assert.equal(look({ repo, sha, api: fakeApi(() => [run()]), older: true }).pass.id, 1);
});

test("waits while the build job runs, then passes; gives up with the reason when the wait is over", async () => {
  let clock = 0;
  let calls = 0;
  const jobs = () => [[++calls < 3 ? build(null) : build()]];
  const options = {
    repo,
    sha,
    pause: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    log: () => {},
  };
  const green = await waitForGreen({ ...options, waitMs: 90 * 60_000, api: fakeApi(() => [run()], jobs) });
  assert.equal(green.id, 1);
  assert.equal(clock, 2 * 120_000);
  await assert.rejects(
    waitForGreen({ ...options, waitMs: 0, api: fakeApi(() => []) }),
    /gave up after the wait: no ci run/,
  );
});

const NO_RUNNER = { message: "The job was not acquired by Runner of type hosted even after multiple attempts" };
const ended = "2026-12-22T07:44:00Z";
const minutesAfter = (minutes) => () => Date.parse(ended) + minutes * 60_000;
const cut = build("cancelled", { steps: [] });

test("release: a build job GitHub gave no runner is waited for while ci-retry may run it again", () => {
  const cutRun = (fields, jobs = [cut]) =>
    fakeApi(
      () => [run({ conclusion: "failure", updated_at: ended, ...fields })],
      () => [jobs],
      { 3: [NO_RUNNER] },
    );
  assert.match(look({ repo, sha, api: cutRun({}), now: minutesAfter(2) }).wait, /got no runner for build; ci-retry/);
  // While the run goes on, ci-retry cannot have decided yet.
  assert.match(
    look({ repo, sha, api: cutRun({ status: "in_progress", conclusion: null }), now: minutesAfter(2) }).wait,
    /build got no runner; waiting for the run to end/,
  );
  assert.throws(() => look({ repo, sha, api: cutRun({}), now: minutesAfter(46) }), /no new attempt started within 45/);
  assert.throws(() => look({ repo, sha, api: cutRun({ run_attempt: 3 }), now: minutesAfter(2) }), NotGreen);
  // Another job that ran and failed: ci-retry leaves the run as it is.
  const other = { id: 8, name: "turno-input (linux)", status: "completed", conclusion: "failure", steps: STEPS };
  assert.throws(
    () => look({ repo, sha, api: cutRun({}, [cut, other]), now: minutesAfter(2) }),
    /build ended with cancelled/,
  );
  // A run cancelled as a whole is not ci-retry's to run again.
  assert.throws(() => look({ repo, sha, api: cutRun({ conclusion: "cancelled" }), now: minutesAfter(2) }), NotGreen);
});

// Jobs that run only for a pull request or a merge group, and so are skipped on a push;
// the full macOS matrix, which runs on the version pull request, the nightly and by hand;
// the Windows job (in beta), which runs on main's nightly and by hand and which nothing reads;
// and the build job, the required check, which the release reads by its own name. Every other job
// of ci.yml is one the ci passed job needs.
const MERGE_GROUP_ONLY = ["macos-scope"];
// The arm64 addon lane: the native core's events, on the arm runner.
const NATIVE_EVENTS = ["native-arm"];
const PULL_REQUEST_ONLY = ["check-macos", "pull-request"]; // Job IDs, including the scoped matrix.
const MACOS_ONLY = ["macos-commit", "macos", "macos-passed"];
const WINDOWS_BETA = ["windows"];
const REQUIRED = [BUILD_JOB];
// The Linux jobs the nightly runs as a push does, to run the full suite once a night.
const NIGHTLY_LINUX = [BUILD_JOB, "browser", "turno-input", "native"];

/**
 * Whether a job whose `if` is `when` runs on `event`, with `inputs`, every other context read as
 * empty and every needed job as passed: enough to tell the events a job runs on. No `if` runs.
 */
function runsOn(when, event, inputs = {}) {
  const js = (when || "success()")
    .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replace(/'([^']*)'/g, (_, text) => JSON.stringify(text))
    .replace(/\b(always|success|cancelled|failure)\(\)/g, (_, f) => String(f === "always" || f === "success"))
    .replace(/\b(github|needs|inputs|vars)\.[\w.-]+/g, (path) =>
      JSON.stringify(path === "github.event_name" ? event : (inputs[path] ?? inputs[path.slice(7)] ?? "")),
    );
  return Function(`return (${js});`)();
}

test("ci.yml: the ci passed job needs every job a push runs", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const ids = [...yml.slice(yml.indexOf("\njobs:\n")).matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
  const block = (id) => {
    const header = `\n  ${id}:\n`;
    return yml.slice(yml.indexOf(header) + header.length).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
  };
  const needs = /needs: \[([^\]]*)\]/
    .exec(block("ci-passed"))?.[1]
    .split(",")
    .map((s) => s.trim());
  assert.ok(needs, "the ci-passed job lists its needs as [a, b]");
  assert.match(block("ci-passed"), new RegExp(`name: ${PASSED_JOB}\\n`));
  for (const id of ids.filter((id) => id !== "ci-passed")) {
    const when = /^ {4}if: (.*)$/m.exec(block(id))?.[1] ?? "";
    if (REQUIRED.includes(id)) {
      for (const event of ["push", "pull_request", "merge_group"]) assert.ok(runsOn(when, event), `${id} on ${event}`);
      assert.ok(needs.includes(id), `ci-passed reads the scope from ${id}`);
    } else if (MACOS_ONLY.includes(id) || WINDOWS_BETA.includes(id)) {
      assert.doesNotMatch(when, /'push'|github\.event_name != /, `${id} never runs on a push`);
      assert.ok(!needs.includes(id), `${id} never runs on a push, so ci-passed must not need it`);
    } else if (MERGE_GROUP_ONLY.includes(id)) {
      for (const event of ["push", "pull_request", "merge_group"]) {
        assert.equal(runsOn(when, event), event === "merge_group", `${id} on ${event}`);
      }
      assert.ok(!needs.includes(id), `${id} runs only on a merge group`);
    } else if (NATIVE_EVENTS.includes(id)) {
      // Needed, and on the native core's events: every one but a pull request, which runs it
      // only when native/ changes and the gate lets one without them skip it (tested above).
      for (const event of ["push", "schedule", "merge_group"]) {
        assert.equal(runsOn(when, event), true, `${id} on ${event}`);
      }
      assert.equal(runsOn(when, "pull_request", { "needs.build.outputs.native": "false" }), false, `${id} on ${when}`);
      assert.equal(runsOn(when, "pull_request", { "needs.build.outputs.native": "true" }), true, `${id} on ${when}`);
      assert.ok(needs.includes(id), `ci-passed does not need the job "${id}"`);
    } else if (PULL_REQUEST_ONLY.includes(id)) {
      const when = /^ {4}if: (.*)$/m.exec(block(id))?.[1] ?? "";
      assert.match(when, /github\.event_name == 'pull_request'/, `${id} runs only on a pull request`);
      assert.doesNotMatch(when, /'push'|github\.event_name != /, `${id} runs only on a pull request, never on a push`);
      assert.ok(!needs.includes(id), `${id} runs only on a pull request, so ci-passed must not need it`);
    } else {
      assert.ok(needs.includes(id), `ci-passed does not need the job "${id}": add it to its needs`);
      if (when) assert.match(when, /github\.event_name == 'push'/, `${id} runs on a push`);
    }
  }
  assert.match(block("macos-passed"), new RegExp(`name: ${MACOS_JOB}\\n {4}needs: macos\\n`));
  // The nightly runs the full suite: macOS, Windows, the Linux browser suite, turno-input and
  // the static checks in build. A run by hand runs only macOS and Windows.
  for (const id of ids) {
    const when = /^ {4}if: (.*)$/m.exec(block(id))?.[1] ?? "";
    const byHand = (MACOS_ONLY.includes(id) && id !== "macos-commit") || WINDOWS_BETA.includes(id);
    const nightly = byHand || NIGHTLY_LINUX.includes(id) || NATIVE_EVENTS.includes(id);
    assert.equal(runsOn(when, "schedule"), nightly, `${id} on the nightly`);
    assert.equal(runsOn(when, "workflow_dispatch"), byHand, `${id} by hand`);
    assert.equal(
      runsOn(when, "workflow_dispatch", { sha }),
      byHand || id === "macos-commit",
      `${id} by hand for a commit`,
    );
    const linux = { linux_sha: sha, "needs.macos-commit.outputs.sha": sha, "needs.macos.result": "skipped" };
    assert.equal(
      runsOn(when, "workflow_dispatch", linux),
      ["macos-commit", "build", "browser", "turno-input"].includes(id),
      `${id} for a Linux commit`,
    );
    assert.equal(
      runsOn(when, "workflow_dispatch", { linux_sha: sha, "needs.macos.result": "skipped" }),
      id === "macos-commit",
      `${id} before the Linux commit is validated`,
    );
  }
  assert.equal(runsOn(/^ {4}if: (.*)$/m.exec(block("native"))?.[1], "merge_group"), true);
  const whenNative = /^ {4}if: (.*)$/m.exec(block("native"))?.[1];
  assert.equal(runsOn(whenNative, "workflow_dispatch"), false);
  assert.equal(runsOn(whenNative, "pull_request", { "needs.build.outputs.native": "false" }), false);
  assert.equal(runsOn(whenNative, "pull_request", { "needs.build.outputs.native": "true" }), true);
  for (const event of ["push", "schedule", "merge_group"]) {
    assert.equal(runsOn(whenNative, event, { "needs.build.outputs.native": "false" }), true);
  }
  const whenArm = /^ {4}if: (.*)$/m.exec(block("native-arm"))?.[1];
  assert.equal(whenArm, whenNative, "the arm64 addon lane runs when the native core runs");
  const whenHelper = /^ {4}if: (.*)$/m.exec(block("turno-input"))?.[1];
  const outOfScope = { "needs.build.outputs.turno_input": "false" };
  assert.equal(runsOn(whenHelper, "pull_request", outOfScope), false);
  assert.equal(runsOn(whenHelper, "pull_request"), true);
  for (const event of ["push", "schedule", "merge_group"]) assert.equal(runsOn(whenHelper, event, outOfScope), true);
  // The version pull request runs the macos job instead of any scoped part.
  const whenScopedMacos = /^ {4}if: (.*)$/m.exec(block("check-macos"))?.[1] ?? "";
  for (const event of ["pull_request", "merge_group"]) assert.equal(runsOn(whenScopedMacos, event), true);
  assert.match(
    whenScopedMacos,
    / && !\(github\.head_ref == 'changeset-release\/main' && github\.event\.pull_request\.head\.repo\.full_name == github\.repository\) \}\}$/,
  );
});

test("ci.yml: Windows (in beta) runs only on main's nightly and by hand, and nothing reads it", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const block = (id) => {
    const header = `\n  ${id}:\n`;
    return yml.slice(yml.indexOf(header) + header.length).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
  };
  const when = (id) => /^ {4}if: (.*)$/m.exec(block(id))?.[1];
  assert.equal(
    when("windows"),
    "${{ !cancelled() && !failure() && (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.linux_sha == '')) }}",
  );
  // A run by hand with the sha input tests that commit, once dispatched commit checked it.
  assert.match(block("windows"), /\n {4}needs: macos-commit\n/);
  assert.match(block("windows"), /\n {10}ref: \$\{\{ needs\.macos-commit\.outputs\.sha \}\}\n/);
  assert.equal(runsOn(when("windows"), "schedule"), true, "the nightly");
  assert.equal(runsOn(when("windows"), "workflow_dispatch"), true, "a run by hand");
  assert.equal(runsOn(when("windows"), "workflow_dispatch", { sha }), true, "a run by hand for a commit");
  // Never on a pull request (this repository's version pull request included), a push or a merge group.
  const version = {
    head_ref: "changeset-release/main",
    "event.pull_request.head.repo.full_name": repo,
    repository: repo,
  };
  const head = { ...version, head_ref: "fix/thing" };
  assert.equal(runsOn(when("windows"), "pull_request", version), false, "the version pull request");
  assert.equal(runsOn(when("windows"), "pull_request", head), false, "a pull request");
  assert.equal(runsOn(when("windows"), "push"), false, "a push to main");
  assert.equal(runsOn(when("windows"), "merge_group"), false, "a merge group");
  // No job reads it: no needs and no needs.windows anywhere.
  assert.doesNotMatch(yml, /needs: \[[^\]]*\bwindows\b|needs: windows\n|needs\.windows\b/);
  // Every run that has it gets the fuller set: two parts on each of Node 22 and 24, and one
  // timeout for all of them.
  const lists = [...block("windows").matchAll(/'(\[\s*\{[^']*\])'/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(lists, [
    [
      { node: 22, part: "1/2", first: true },
      { node: 22, part: "2/2", first: false },
      { node: 24, part: "1/2", first: true },
      { node: 24, part: "2/2", first: false },
    ],
  ]);
  assert.match(block("windows"), /\n {4}timeout-minutes: 50\n/);
});

test("ci.yml: the macos job and its gate, as the release reads them", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const block = (id) => {
    const header = `\n  ${id}:\n`;
    return yml.slice(yml.indexOf(header) + header.length).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
  };
  // The gate fails unless every part of the macos job succeeded.
  assert.match(
    block("macos-passed"),
    / {8}env:\n {10}RESULT: \$\{\{ needs\.macos\.result \}\}\n {8}run: \|\n {10}echo "macos: \$RESULT"\n {10}\[ "\$RESULT" = success \]\n$/,
  );
  assert.match(block("macos-passed"), /if: \$\{\{ !cancelled\(\) && needs\.macos\.result != 'skipped' \}\}\n/);
  // On the version pull request the macos job tests the head commit's tree, the one the release
  // compares, not the merge with main.
  // A run by hand with the sha input tests that commit, once dispatched commit checked it.
  assert.match(
    block("macos"),
    /\n {6}CHECKOUT_REF: \$\{\{ needs\.macos-commit\.outputs\.sha \|\| github\.event\.pull_request\.head\.sha \}\}\n/,
  );
  assert.match(block("macos"), /\n {4}needs: macos-commit\n/);
  assert.match(
    yml,
    /- uses: actions\/checkout@[0-9a-f]{40} # v\S+\n {8}with:\n(?: {10}.*\n)*? {10}ref: \$\{\{ env\.CHECKOUT_REF \}\}\n/,
  );
  // Only this repository's version pull request, never a fork's branch of the same name.
  assert.equal(
    /^ {4}if: (.*)$/m.exec(block("macos"))?.[1],
    "${{ !cancelled() && !failure() && (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.linux_sha == '') || (github.event_name == 'pull_request' && github.head_ref == 'changeset-release/main' && github.event.pull_request.head.repo.full_name == github.repository)) }}",
  );
});

test("ci.yml: the scoped macOS check runs four Node 24 parts with separate cancellation groups", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = yml.split("\n  check-macos:\n")[1].split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
  assert.match(job, /^ {4}name: check \(macos-latest, node 24, scoped, \$\{\{ matrix\.part \}\}\)$/m);
  const matrix =
    /\n {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}include: >-\n {10}\$\{\{ fromJSON\('([^']+)'\) \}\}\n/.exec(
      job,
    );
  assert.ok(matrix, "the scoped check has a matrix with fail-fast disabled");
  assert.deepEqual(JSON.parse(matrix[1]), [
    { node: 24, part: "1/4", fast: true },
    { node: 24, part: "2/4", fast: false },
    { node: 24, part: "3/4", fast: false },
    { node: 24, part: "4/4", fast: false },
  ]);
  assert.match(job, /^ {4}timeout-minutes: 45$/m);
  assert.match(
    job,
    /\n {4}concurrency:\n {6}group: check-macos-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}-\$\{\{ matrix\.part \}\}\n {6}cancel-in-progress: true\n/,
  );
  assert.match(job, /^ {6}NODE_LINE: \$\{\{ matrix\.node \}\}$/m);
  assert.match(job, /^ {6}CHECK_FAST: \$\{\{ matrix\.fast \}\}$/m);
  assert.match(job, /^ {4}steps: \*check-steps$/m);
});

test("ci.yml: every split of the browser suite runs each part exactly once", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  // The matrices' JSON literals, the push one and the pull request one of each job.
  const lists = [...yml.matchAll(/'(\[\s*\{[^']*\])'/g)].map((m) => JSON.parse(m[1]));
  assert.ok(lists.length >= 5, "browser lists two matrices, check-macos, macos and windows one each");
  // Each job that splits the suite tells each part which one it is.
  for (const id of ["browser", "check-macos", "macos", "windows"]) {
    const job = yml.slice(yml.indexOf(`\n  ${id}:\n`) + 1).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
    assert.match(job, /\n {6}TURNO_BROWSER_SHARD: \$\{\{ matrix\.part \}\}\n/, id);
  }
  for (const list of lists) {
    const groups = new Map();
    // On each Node line exactly one part also runs the rest of the check (`fast`, or `first` on
    // Windows), so none of it is skipped or run twice.
    const lines = Map.groupBy(list, ({ os = "windows-latest", node }) => `${os} ${node}`);
    for (const [line, entries] of lines) {
      const extra = entries.filter((entry) => entry.fast ?? entry.first).length;
      assert.equal(extra, 1, `${line}: ${extra} parts run the rest of the check`);
    }
    for (const { os = "windows-latest", node, part } of list) {
      const [k, n] = part.split("/").map(Number);
      assert.ok(k >= 1 && k <= n, `${os} node ${node}: part ${part}`);
      const key = `${os} ${n}`;
      groups.set(key, [...(groups.get(key) ?? []), { node, k }]);
    }
    for (const [key, parts] of groups) {
      const n = Number(key.split(" ")[1]);
      const all = Array.from({ length: n }, (_, i) => i + 1);
      const sorted = (ks) => [...ks].sort((a, b) => a - b);
      const nodes = [...new Set(parts.map((p) => p.node))];
      // Either every Node line runs every part, or the lines share the parts between them.
      const perLine = nodes.every((node) => {
        const ks = parts.filter((p) => p.node === node).map((p) => p.k);
        return JSON.stringify(sorted(ks)) === JSON.stringify(all);
      });
      const shared = JSON.stringify(sorted(parts.map((p) => p.k))) === JSON.stringify(all);
      assert.ok(perLine || shared, `${key}: parts ${JSON.stringify(parts)} do not each run once`);
    }
  }
});

test("an API call that fails is asked again; a clear failure is not", async () => {
  let clock = 0;
  let calls = 0;
  const flaky = fakeApi(() => {
    if (++calls === 1) throw new Error("HTTP 502");
    return [run()];
  });
  const options = { repo, sha, waitMs: 60 * 60_000, now: () => clock, log: () => {} };
  const pause = async (ms) => {
    clock += ms;
  };
  assert.equal((await waitForGreen({ ...options, pause, api: flaky })).id, 1);
  assert.equal(clock, 120_000);
  const failed = fakeApi(
    () => [run()],
    () => [[build("failure")]],
  );
  await assert.rejects(waitForGreen({ ...options, pause, api: failed }), NotGreen);
  // A call that will fail every time ends the wait at once; a rate limit is asked again.
  const missing = fakeApi(() => {
    throw new Error("gh: Not Found (HTTP 404)");
  });
  clock = 0;
  await assert.rejects(waitForGreen({ ...options, pause, api: missing }), /^(?!gave up).*HTTP 404/s);
  assert.equal(clock, 0);
  clock = 0;
  calls = 0;
  const limited = fakeApi(() => {
    if (++calls === 1) throw new Error("gh: API rate limit exceeded (HTTP 403)");
    return [run()];
  });
  assert.equal((await waitForGreen({ ...options, pause, api: limited })).id, 1);
  assert.equal(clock, 120_000);
});

test("runner cuts: Windows (in beta) that got no runner is never run again, nor waited for", () => {
  const windows = { id: 52, name: "browser on windows (node 24, 2/2)", conclusion: "cancelled", steps: [] };
  const nightly = run({ event: "schedule", conclusion: "failure" });
  const api = fakeApi(
    () => [nightly],
    () => [[windows]],
    { 52: [NO_RUNNER] },
  );
  assert.deepEqual(runnerCuts({ repo, run: nightly, api }), []);
  // Beside a Linux job cut the same way, only the Linux one is run again.
  const linux = { id: 53, name: "browser (ubuntu-latest, node 22, 1/2)", conclusion: "cancelled", steps: [] };
  const both = fakeApi(
    () => [nightly],
    () => [[windows, linux]],
    { 52: [NO_RUNNER], 53: [NO_RUNNER] },
  );
  assert.deepEqual(runnerCuts({ repo, run: nightly, api: both }), [linux.name]);
});

/** The `run: |` script of the step named `name` in workflow `file`. */
function stepScript(file, name) {
  const yml = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
  // `- name: x`, or `- &anchor` with `name: x` on the next line.
  const start = yml.search(new RegExp(`\\n {6}- (?:&[\\w-]+\\n {8})?name: ${name.replace(/[()]/g, "\\$&")}\\n`));
  assert.notEqual(start, -1, name);
  const body = yml.slice(yml.indexOf("        run: |\n", start) + "        run: |\n".length);
  const lines = [];
  for (const line of body.split("\n")) {
    if (line !== "" && !line.startsWith("          ")) break;
    lines.push(line.slice(10));
  }
  return lines.join("\n");
}

/**
 * A fake `gh`, in a directory of its own: `gh workflow ...` and `gh run rerun ...` are recorded in `calls`; `gh api <path>`
 * answers from `answers.json`, or from `after.json` once a workflow ran, as `--slurp` pages, or
 * through jq for `--jq`, as gh does. A path without an answer fails.
 */
const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2).filter((a) => a !== "--paginate");
if (args[0] === "workflow" || args[0] === "run" && args[1] === "rerun") {
  appendFileSync(dir + "/calls", JSON.stringify(args) + "\\n");
  process.exit(Number(process.env.FAKE_RERUN_REFUSED ?? 0));
}
if (args[0] !== "api") process.exit(9);
const read = (name) => JSON.parse(readFileSync(dir + "/" + name, "utf8"));
const answers = { ...read("answers.json"), ...(existsSync(dir + "/calls") ? read("after.json") : {}) };
const path = args[1];
if (!(path in answers)) { console.error("fake gh: no answer for " + path); process.exit(1); }
const data = answers[path];
if (!args.includes("--jq")) { console.log(JSON.stringify(args.includes("--slurp") ? [data] : data)); process.exit(0); }
process.stdout.write(require("node:child_process").execFileSync("jq", ["-r", args[args.indexOf("--jq") + 1]], { input: JSON.stringify(data) }));
`;

/**
 * Runs `command args` with FAKE_GH first on the PATH, over `answers` (and `after`), with
 * GITHUB_REPOSITORY and `env`. Returns its status, output, and the files it wrote: the `gh
 * workflow` calls, the step summary and the step output.
 */
function withFakeGh(command, args, { answers = {}, after = {}, env = {}, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  try {
    writeFileSync(join(dir, "gh"), FAKE_GH, { mode: 0o755 });
    writeFileSync(join(dir, "answers.json"), JSON.stringify(answers));
    writeFileSync(join(dir, "after.json"), JSON.stringify(after));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const r = spawnSync(
      command,
      args.map((arg) => arg.replace("$DIR", dir)),
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          FAKE_GH_DIR: dir,
          GITHUB_REPOSITORY: repo,
          GITHUB_STEP_SUMMARY: join(dir, "summary"),
          GITHUB_OUTPUT: join(dir, "output"),
          ...env,
        },
      },
    );
    const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
    const calls = read("calls").trim().split("\n").filter(Boolean).map(JSON.parse);
    return { code: r.status, out: r.stdout + r.stderr, calls, summary: read("summary"), output: read("output") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function releaseGate({
  runFields = {},
  conclusion = "success",
  retry,
  refused = false,
  gateName = "ci passed",
  runId = "1",
  step = "Wait for ci passed",
} = {}) {
  const api = `repos/${repo}`;
  const runPath = `${api}/actions/runs/1`;
  const metadata = {
    head_sha: sha,
    event: "push",
    path: ".github/workflows/ci.yml",
    head_branch: "main",
    head_repository: { full_name: repo },
    run_attempt: 1,
    status: "completed",
    conclusion,
    ...runFields,
  };
  const jobs = (result) => ({
    jobs: [
      build(),
      { id: 21, name: "browser (linux)", conclusion: result },
      { id: 22, name: gateName, status: "completed", conclusion: result },
    ],
  });
  const answers = {
    [runPath]: metadata,
    [`${runPath}/attempts/${metadata.run_attempt}/jobs?per_page=100`]: jobs(conclusion),
    [`${api}/check-runs/21/annotations?per_page=100`]: [
      {
        annotation_level: "failure",
        path: "test/example.test.ts",
        title: "test/example.test.ts > retries\r\na\rclick",
      },
    ],
    [`${api}/check-runs/22/annotations?per_page=100`]: [],
  };
  const after = retry && {
    [runPath]: { ...metadata, run_attempt: 2, conclusion: retry },
    [`${runPath}/attempts/2/jobs?per_page=100`]: jobs(retry),
  };
  const script = stepScript("release.yml", step);
  const env = { GH_TOKEN: "x", SHA: sha, RUN: runId, EXPECTED_ATTEMPT: "1", FAKE_RERUN_REFUSED: refused ? "1" : "0" };
  const files = { "step.sh": `sleep() { [ "$1" = 120 ]; SECONDS=$((SECONDS + 240 * 60)); }\n${script}` };
  return withFakeGh("bash", ["-e", "$DIR/step.sh"], {
    answers,
    after,
    env,
    files,
  });
}

test("release.yml: ci gate requires ci passed from the exact version push", () => {
  const green = releaseGate();
  assert.equal(green.code, 0, green.out);
  assert.equal(green.output, "attempt=1\n");
  const buildOnly = releaseGate({ gateName: "other check" });
  assert.equal(buildOnly.code, 1);
  assert.match(buildOnly.out, /ci passed is ''/);
  for (const runFields of [
    { head_sha: "b".repeat(40) },
    { event: "workflow_dispatch" },
    { path: ".github/workflows/other.yml" },
    { head_branch: "feature" },
    { head_repository: { full_name: "fork/repo" } },
  ]) {
    const wrong = releaseGate({ runFields });
    assert.equal(wrong.code, 1);
    assert.match(
      wrong.out,
      /does not identify the version push: a{40} push \.github\/workflows\/ci\.yml main owner\/repo/,
    );
  }
  assert.match(releaseGate({ runId: "x" }).out, /no ci run from the build job: 'x'/);
});

test("release.yml: the ci gate job outlives its own wait, so the wait decides and not the job limit", () => {
  const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const gate = yml.slice(yml.indexOf("\n  ci-gate:\n")).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[1];
  const limit = Number(gate.match(/\n {4}timeout-minutes: (\d+)\n/)?.[1]);
  const wait = Number(gate.match(/deadline=\$\(\(SECONDS \+ (\d+) \* 60\)\)/)?.[1]);
  assert.ok(wait > 0, "the ci gate waits a known number of minutes");
  assert.ok(limit > wait && limit < 360, `job limit ${limit} vs wait ${wait}`);
});

test("release.yml: one failed-jobs retry on the same run reports the failing tests", () => {
  for (const retry of ["success", "failure", "cancelled"]) {
    const result = releaseGate({ conclusion: "failure", retry });
    assert.equal(result.code, retry === "success" ? 0 : 1, result.out);
    assert.deepEqual(result.calls, [["run", "rerun", "1", "--failed", "--repo", repo]]);
    assert.match(result.summary, /attempt 1/);
    assert.match(result.summary, /browser \(linux\) \(failure\)/);
    assert.match(result.summary, /test\/example\.test\.ts > retries a click/);
    assert.doesNotMatch(result.summary, /\r/);
    if (retry === "success") {
      assert.match(result.summary, /#665/);
      assert.equal(result.output, "attempt=2\n");
    } else {
      assert.equal(result.output, "");
    }
    if (retry === "failure") {
      assert.match(result.summary, /attempt 2/);
      assert.equal(result.summary.match(/retries a click/g)?.length, 2);
    }
  }
});

test("release.yml: a cancelled run or gate cannot pass", () => {
  for (const changed of [{ conclusion: "cancelled" }, { runFields: { conclusion: "cancelled" } }]) {
    const outcome = releaseGate(changed);
    assert.equal(outcome.code, 1);
    assert.deepEqual(outcome.calls, []);
  }
});

test("release.yml: a still-running CI run exhausts the wait even if the gate appears green", () => {
  const result = releaseGate({ runFields: { status: "in_progress", conclusion: null } });
  assert.equal(result.code, 1);
  assert.match(result.out, /did not finish the required attempt within the wait/);
  assert.deepEqual(result.calls, []);
});

test("release.yml: a refused retry can proceed only if the expected attempt started", () => {
  const intended = releaseGate({ conclusion: "failure", refused: true, retry: "success" });
  assert.equal(intended.code, 0, intended.out);
  assert.equal(intended.output, "attempt=2\n");
  assert.equal(intended.calls.length, 1);
  const refused = releaseGate({ conclusion: "failure", refused: true });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /did not start the expected attempt 2/);
  assert.equal(refused.calls.length, 1);
});

test("release.yml: publish rechecks the exact accepted attempt without retrying", () => {
  const recheck = (options) => releaseGate({ ...options, step: "ci still passed" });
  const green = recheck();
  assert.equal(green.code, 0, green.out);
  assert.deepEqual(green.calls, []);
  for (const [options, reason] of [
    [{ runFields: { head_sha: "b".repeat(40) } }, /does not identify the version push/],
    [{ runFields: { run_attempt: 2 } }, /expected completed attempt 1, found 2/],
    [{ runFields: { conclusion: "cancelled" } }, /cancelled/],
    [{ runFields: { status: "in_progress", conclusion: null } }, /in_progress/],
    [{ conclusion: "failure" }, /ci passed is 'completed failure'/],
    [{ gateName: "other check" }, /ci passed is ''/],
  ]) {
    const result = recheck(options);
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, reason);
    assert.deepEqual(result.calls, []);
  }
});

/** Runs `ci-green.mjs <args>` with FAKE_GH, over `answers`. */
function runCli(args, { answers = {}, env = {} } = {}) {
  const script = fileURLToPath(new URL("./ci-green.mjs", import.meta.url));
  return withFakeGh(process.execPath, [script, ...args], { answers, env: { GITHUB_SHA: sha, ...env } });
}

test("release: the command writes the run it checked to the output and the summary", () => {
  const answers = {
    [`repos/${repo}/actions/workflows/ci.yml`]: { id: 7, path: ".github/workflows/ci.yml" },
    [`repos/${repo}/actions/workflows/7/runs?head_sha=${sha}&event=push&branch=main&per_page=100`]: {
      workflow_runs: [run({ status: "in_progress", conclusion: null })],
    },
    [`repos/${repo}/actions/runs/1/attempts/1/jobs?per_page=100`]: { jobs: [build()] },
  };
  const r = runCli(["release", "--wait", "0"], { answers });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.output, "ci-run=1\n");
  assert.equal(r.summary, `ci's build job passed on ${sha}: [ci run 1](https://example.test/run).\n`);
});

const CREATED = 1_800_000_000_000;
const smokeJob = (fields) => ({
  name: SMOKE_MACOS_JOB,
  status: "completed",
  conclusion: "success",
  created_at: new Date(CREATED).toISOString(),
  steps: STEPS,
  ...fields,
});
const minutes = (n) => CREATED + n * 60_000;

test("smoke on macOS: a failure blocks; a runner that never came, or never arrives, does not", () => {
  const wait = 30 * 60_000;
  assert.match(smokeMacosVerdict(smokeJob(), minutes(5), wait).pass, /passed/);
  // Queued, or waiting on a runner: waited for until 30 minutes, then passed and only reported.
  for (const status of ["queued", "waiting", "pending"]) {
    const job = smokeJob({ status, conclusion: null, steps: [] });
    assert.match(smokeMacosVerdict(job, minutes(29), wait).wait, new RegExp(`is ${status}`));
    assert.match(smokeMacosVerdict(job, minutes(30), wait).pass, /got no runner within 30 minutes/);
  }
  // Once it started, it decides, however long that takes (its own timeout bounds it).
  const started = smokeJob({ status: "in_progress", conclusion: null });
  assert.match(smokeMacosVerdict(started, minutes(45), wait).wait, /is in_progress/);
  // Cancelled before any step: no runner took it.
  assert.match(
    smokeMacosVerdict(smokeJob({ conclusion: "cancelled", steps: [] }), minutes(50), wait).pass,
    /cancelled before a runner/,
  );
  // It ran and failed (its install or its start), timed out, or was cancelled midway: blocks.
  for (const conclusion of ["failure", "timed_out", "cancelled", "skipped"])
    assert.throws(() => smokeMacosVerdict(smokeJob({ conclusion }), minutes(5), wait), NotGreen);
  assert.match(smokeMacosVerdict(undefined, minutes(1), wait).wait, /no "smoke \(macos-latest\)" job/);
});

/**
 * Runs publish's "The macOS smoke did not fail since its gate" step, and with `plan` its "Publish
 * the tarballs" step after it, as the job does (`bash -e`, a run step's shell with no `shell:`),
 * with a fake `gh` that answers each read of this
 * run's jobs with the next of `seen` (the last one again once they run out), a fake `npm` that
 * finds no version on npm (E404) and records each publish between those reads, and a `sleep` that
 * returns at once. Returns the status
 * of the last step run, the output, how many times it read the jobs, and the log of reads and
 * publishes in order.
 */
function macosRecheck(seen, plan) {
  const dir = mkdtempSync(join(tmpdir(), "macos-recheck-"));
  try {
    const gh = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = ${JSON.stringify(dir)};
const want = "repos/owner/repo/actions/runs/7/attempts/2/jobs?per_page=100";
if (process.argv[3] !== want) { console.error("fake gh: no answer for " + process.argv[3]); process.exit(1); }
const n = fs.existsSync(dir + "/n") ? Number(fs.readFileSync(dir + "/n", "utf8")) : 0;
fs.writeFileSync(dir + "/n", String(n + 1));
fs.appendFileSync(dir + "/log", "read\\n");
const seen = ${JSON.stringify(seen)};
const jobs = { jobs: seen[Math.min(n, seen.length - 1)] };
const jq = process.argv[process.argv.indexOf("--jq") + 1];
process.stdout.write(require("node:child_process").execFileSync("jq", ["-r", jq], { input: JSON.stringify(jobs) }));
`;
    writeFileSync(join(dir, "gh"), gh, { mode: 0o755 });
    const npm = `#!/bin/sh\nif [ "$1" = view ]; then echo "npm error code E404" >&2; exit 1; fi\necho "publish $2" >> "${dir}/log"\n`;
    writeFileSync(join(dir, "npm"), npm, { mode: 0o755 });
    writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(dir, "check.sh"), stepScript("release.yml", "The macOS smoke did not fail since its gate"));
    writeFileSync(join(dir, "publish.sh"), stepScript("release.yml", "Publish the tarballs (dependencies first)"));
    mkdirSync(join(dir, "release"));
    writeFileSync(join(dir, "release", "plan.json"), JSON.stringify(plan ?? []));
    const env = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      RUNNER_TEMP: dir,
      GITHUB_REPOSITORY: repo,
      GITHUB_RUN_ID: "7",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
    };
    const step = (file) =>
      spawnSync("bash", ["-e", join(dir, file)], {
        cwd: join(dir, file === "publish.sh" ? "release" : ""),
        encoding: "utf8",
        env,
      });
    let r = step("check.sh");
    let out = r.stdout + r.stderr;
    if (r.status === 0 && plan) {
      r = step("publish.sh");
      out += r.stdout + r.stderr;
    }
    const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
    return { code: r.status, out, reads: Number(read("n") || 0), log: read("log").trim().split("\n").filter(Boolean) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A macOS smoke job created `ago` minutes before now (real time: jq's `now` reads the clock). */
const macosJob = (ago, fields) =>
  smokeJob({
    created_at: new Date(Date.now() - ago * 60_000).toISOString().replace(/\.\d+Z$/, "Z"),
    html_url: "u",
    ...fields,
  });
const other = { name: "smoke (ubuntu-latest)", status: "completed", conclusion: "success", steps: STEPS };

test("smoke on macOS: queued, the gate passed, then it started and failed: publish stops", () => {
  const wait = 30 * 60_000;
  // The gate passes on a job with no runner after 30 minutes...
  const gateSaw = smokeJob({ status: "queued", conclusion: null, steps: [] });
  assert.match(smokeMacosVerdict(gateSaw, minutes(31), wait).pass, /got no runner within 30 minutes/);
  // ...then the job gets a runner and its install fails while the release waits for approval.
  const running = macosJob(32, { status: "in_progress", conclusion: null });
  const failed = macosJob(32, { conclusion: "failure" });
  const late = macosRecheck([
    [other, running],
    [other, running],
    [other, failed],
  ]);
  assert.equal(late.code, 1, late.out);
  assert.match(late.out, /The macOS smoke is completed \(failure\) since its gate passed: u/);
  assert.equal(late.reads, 3);
  // Failed already, timed out, or cancelled once started: stops at the first read.
  for (const conclusion of ["failure", "timed_out", "cancelled"]) {
    const r = macosRecheck([[macosJob(32, { conclusion })]]);
    assert.equal(r.code, 1, conclusion);
    assert.equal(r.reads, 1);
  }
  // Passed, cancelled before a runner took it, or queued for the gate's 30 minutes: goes on.
  const pass = (job, said) => {
    const r = macosRecheck([[other, job]]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, said);
  };
  pass(
    macosJob(40, { status: "queued", conclusion: null, steps: [] }),
    /has had no runner for 40 minutes, only reported: u/,
  );
  pass(macosJob(10), /passed: u/);
  pass(macosJob(40, { conclusion: "cancelled", steps: [] }), /cancelled before a runner took it/);
  // No such job, or two of them: stops.
  assert.equal(macosRecheck([[other]]).code, 1);
  assert.equal(macosRecheck([[running, running]]).code, 1);
});

test("smoke on macOS: a job queued for less than 30 minutes is waited for, as a running one is, up to 25 minutes", () => {
  const young = macosJob(5, { status: "queued", conclusion: null, steps: [] });
  // Queued young, then it starts and fails: stops, never passed as "no runner".
  const r = macosRecheck([[young], [young], [macosJob(6, { conclusion: "failure" })]]);
  assert.equal(r.code, 1, r.out);
  assert.equal(r.reads, 3);
  // Queued young, then it starts and passes: goes on.
  assert.equal(
    macosRecheck([[young], [macosJob(6, { status: "in_progress", conclusion: null })], [macosJob(6)]]).code,
    0,
  );
  for (const job of [young, macosJob(5, { status: "in_progress", conclusion: null })]) {
    const stuck = macosRecheck([[job]]);
    assert.equal(stuck.code, 1);
    assert.equal(stuck.reads, 50);
    assert.match(stuck.out, new RegExp(`is still ${job.status} after 25 minutes: u`));
  }
});

test("smoke on macOS: queued at the first read, failed at the read right before publish: nothing is published", () => {
  const queued = macosJob(31, { status: "queued", conclusion: null, steps: [] });
  const failed = macosJob(33, { conclusion: "failure" });
  const plan = [
    { name: "turno-core", version: "1.0.0", tarball: "turno-core-1.0.0.tgz", tag: "latest" },
    { name: "turno-browser", version: "1.0.0", tarball: "turno-browser-1.0.0.tgz", tag: "latest" },
  ];
  const stopped = macosRecheck([[queued], [failed]], plan);
  assert.equal(stopped.code, 1, stopped.out);
  assert.deepEqual(stopped.log, ["read", "read"]);
  assert.match(stopped.out, /is completed \(failure\) since its gate passed/);
  // Between two packages: the first went out, the second does not.
  const between = macosRecheck([[queued], [queued], [failed]], plan);
  assert.equal(between.code, 1);
  assert.deepEqual(between.log, ["read", "read", "publish ./turno-core-1.0.0.tgz", "read"]);
  // Still no runner each time: each package is published right after its read.
  const reported = macosRecheck([[queued]], plan);
  assert.equal(reported.code, 0, reported.out);
  assert.deepEqual(reported.log, [
    "read",
    "read",
    "publish ./turno-core-1.0.0.tgz",
    "read",
    "publish ./turno-browser-1.0.0.tgz",
  ]);
});

/** Runs "The tarballs are the ones the build job packed" in a folder of `tarballs` with `plan` and FILES `files`. */
function verifyRelease({ tarballs, plan, files }) {
  const dir = mkdtempSync(join(tmpdir(), "verify-release-"));
  try {
    for (const [name, text] of Object.entries(tarballs)) writeFileSync(join(dir, name), text);
    writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
    const r = spawnSync(
      "bash",
      ["-e", "-c", stepScript("release.yml", "The tarballs are the ones the build job packed")],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          FILES: files === undefined ? JSON.stringify(plan.map(({ tarball, sha256 }) => ({ tarball, sha256 }))) : files,
        },
      },
    );
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("release.yml: the smoke and publish install and publish exactly the files the build job packed", () => {
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  const tarballs = { "turno-core-1.0.0.tgz": "core", "turno-browser-1.0.0.tgz": "browser" };
  const entry = (name, tarball) => ({
    name,
    version: "1.0.0",
    tag: "latest",
    tarball,
    sha256: digest(tarballs[tarball]),
  });
  const plan = [entry("turno-core", "turno-core-1.0.0.tgz"), entry("turno-browser", "turno-browser-1.0.0.tgz")];
  const ok = verifyRelease({ tarballs, plan });
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /2 tarball\(s\), each the file the build job packed/);
  // A second tarball of a package, beside the one the plan names: refused.
  const extra = verifyRelease({ tarballs: { ...tarballs, "turno-core-1.0.0-b.tgz": "other core" }, plan });
  assert.equal(extra.code, 1);
  assert.match(extra.out, /not exactly plan\.json's/);
  // A tarball whose bytes changed after packing: refused.
  const changed = verifyRelease({ tarballs: { ...tarballs, "turno-core-1.0.0.tgz": "changed" }, plan });
  assert.equal(changed.code, 1);
  assert.match(changed.out, /turno-core-1\.0\.0\.tgz: sha256 \w+, the build job packed/);
  // plan.json and its tarball both changed, but not the build job's output: refused.
  const swapped = [{ ...plan[0], sha256: digest("changed") }, plan[1]];
  const both = verifyRelease({
    tarballs: { ...tarballs, "turno-core-1.0.0.tgz": "changed" },
    plan: swapped,
    files: JSON.stringify(plan.map(({ tarball, sha256 }) => ({ tarball, sha256 }))),
  });
  assert.equal(both.code, 1);
  assert.match(both.out, /the build job packed/);
  // One package twice in the plan, a missing tarball, no output from the build job: refused.
  const twice = [plan[0], { ...plan[1], name: "turno-core" }];
  assert.match(verifyRelease({ tarballs, plan: twice }).out, /lists a package twice/);
  assert.equal(verifyRelease({ tarballs: { "turno-core-1.0.0.tgz": "core" }, plan }).code, 1);
  assert.equal(verifyRelease({ tarballs, plan, files: "" }).code, 1);
  // A name that npm would read as an option: refused.
  const dash = { name: "x", version: "1.0.0", tag: "latest", tarball: "-x.tgz", sha256: digest("x") };
  assert.match(verifyRelease({ tarballs: { "-x.tgz": "x" }, plan: [dash] }).out, /not a tarball name/);
});

test("smoke on macOS: the wait asks again, and gives up on a job that never shows", async () => {
  let clock = minutes(0);
  let calls = 0;
  const api = (path) => {
    assert.match(path, /runs\/9\/attempts\/2\/jobs/);
    calls++;
    const job = calls < 3 ? smokeJob({ status: "in_progress", conclusion: null }) : smokeJob();
    return [{ jobs: [{ name: "smoke (ubuntu-latest)" }, job] }];
  };
  const options = { repo, run: "9", attempt: "2", waitStartMs: 30 * 60_000, now: () => clock, log: () => {} };
  const pause = async (ms) => {
    clock += ms;
  };
  assert.match(await waitForMacosSmoke({ ...options, api, pause }), /passed/);
  assert.equal(clock, minutes(1));
  await assert.rejects(waitForMacosSmoke({ ...options, api: () => [{ jobs: [] }], pause }), /gave up after the wait/);
  const red = () => [{ jobs: [smokeJob({ conclusion: "failure" })] }];
  await assert.rejects(waitForMacosSmoke({ ...options, api: red, pause }), NotGreen);
});

test("smoke-macos: the command reads this run's attempt and writes its verdict to the summary", () => {
  const answers = { [`repos/${repo}/actions/runs/9/attempts/2/jobs?per_page=100`]: { jobs: [smokeJob()] } };
  const env = { GITHUB_RUN_ID: "9", GITHUB_RUN_ATTEMPT: "2" };
  const r = runCli(["smoke-macos", "--wait-start", "30"], { answers, env });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.summary, "macOS smoke: smoke (macos-latest) passed.\n");
  for (const args of [["smoke-macos"], ["smoke-macos", "--wait-start", "x"], ["smoke-macos", "--wait", "1"]])
    assert.match(runCli(args, { answers, env }).out, /usage: ci-green\.mjs smoke-macos --wait-start <minutes>/);
});

test("release.yml: publish needs the Linux smoke, the macOS gate and the CI gate", () => {
  const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const block = (id) => {
    const header = `\n  ${id}:\n`;
    assert.notEqual(yml.indexOf(header), -1, id);
    return yml.slice(yml.indexOf(header) + header.length).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
  };
  assert.match(block("publish"), /\n {4}needs: \[build, smoke, smoke-macos-gate, ci-gate\]\n/);
  assert.doesNotMatch(yml, /macos-for-v|macos-dispatch|macOS still passed/);
  // The same steps on both runners, on the build job's artifact and the version commit.
  assert.match(block("smoke"), /^ {4}name: smoke \(ubuntu-latest\)\n(?:.*\n)*? {4}runs-on: ubuntu-latest\n/);
  assert.match(block("smoke"), /\n {4}steps: &smoke-steps\n/);
  assert.match(block("smoke-macos"), new RegExp(`^ {4}name: ${SMOKE_MACOS_JOB.replace(/[()]/g, "\\$&")}\\n`));
  assert.match(block("smoke-macos"), /\n {4}runs-on: macos-latest\n(?:.*\n)*? {4}steps: \*smoke-steps\n/);
  assert.match(block("smoke"), /\n {10}name: release\n/);
  assert.match(block("smoke"), /\n {10}ref: \$\{\{ needs\.build\.outputs\.sha \}\}\n/);
  // Only the last step may fail on macOS without failing the job: install and start never.
  const steps = block("smoke").split("\n      - ").slice(1);
  const lenient = steps.filter((step) => /continue-on-error/.test(step));
  assert.equal(lenient.length, 1);
  assert.match(
    lenient[0],
    /^name: Navigate, snapshot, read, type, click and log in\n {8}continue-on-error: \$\{\{ runner\.os == 'macOS' \}\}\n {8}timeout-minutes: 10\n/,
  );
  assert.equal(steps.at(-1), lenient[0]);
  // The gate runs on the hosted Linux runner and reads only this run.
  assert.match(block("smoke-macos-gate"), /\n {4}runs-on: ubuntu-latest\n/);
  assert.match(block("smoke-macos-gate"), /\n {6}- run: node scripts\/ci-green\.mjs smoke-macos --wait-start 30\n/);
});

test("ci.yml: the hosted build job runs the REUSE lint, installs, builds and requires the static checks", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = yml.slice(yml.indexOf("\n  build:\n")).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[1];
  assert.match(job, /^ {4}name: build\n/);
  assert.match(job, /\n {4}runs-on: ubuntu-latest\n/);
  assert.match(job, /\n {4}needs: macos-commit\n/);
  assert.match(job, /\n {10}ref: \$\{\{ needs\.macos-commit\.outputs\.sha \}\}\n/);
  assert.doesNotMatch(job, /LINUX_RUNNER_ROUTE|turno-linux-self-hosted/);
  assert.doesNotMatch(job, /continue-on-error|always\(\)/);
  const runs = [...job.matchAll(/\n {6}- (?:name: Static [^\n]+\n {8})?run: (.*)/g)].map((m) => m[1]);
  assert.deepEqual(runs, [
    "pnpm install --frozen-lockfile",
    "pnpm build",
    "pnpm typecheck",
    "pnpm exec biome check",
    "pnpm exec knip",
    "pnpm check:guards",
  ]);
  const reuse = [
    'python3 -m venv "$RUNNER_TEMP/reuse"',
    '"$RUNNER_TEMP/reuse/bin/pip" install --quiet --require-hashes --only-binary :all: -r scripts/reuse-requirements.txt',
    '"$RUNNER_TEMP/reuse/bin/reuse" lint',
  ];
  assert.ok(
    job.includes(
      `\n      - name: REUSE lint\n        run: |\n${reuse.map((line) => `          ${line}\n`).join("")}      - `,
    ),
  );
  // Every requirement is pinned to one version, with its hashes, and reuse among them.
  const requirements = readFileSync(new URL("reuse-requirements.txt", import.meta.url), "utf8");
  const pins = [...requirements.matchAll(/^([a-z0-9-]+)==\S+ \\\n((?: {4}--hash=sha256:[0-9a-f]{64}(?: \\)?\n)+)/gm)];
  assert.equal(pins.length, requirements.match(/^[a-z0-9-]+==/gm).length);
  assert.ok(pins.some((m) => m[1] === "reuse"));
  // Those tools stay CI-only: dependency review allows their licenses by exact name, no other
  // Python manifest exists in the repository, and pack-check keeps every one out of a tarball.
  // The whole with: block, so a config-file or another license input cannot join it unseen.
  const reviews = Object.values(parse(yml, { merge: true }).jobs)
    .flatMap((each) => each.steps ?? [])
    .filter((step) => String(step?.uses).startsWith("actions/dependency-review-action@"));
  assert.equal(reviews.length, 1, "one dependency review step");
  assert.deepEqual(reviews[0].with, {
    "fail-on-severity": "moderate",
    "deny-licenses":
      "GPL-2.0-only, GPL-2.0-or-later, GPL-3.0-only, GPL-3.0-or-later, AGPL-3.0-only, AGPL-3.0-or-later, SSPL-1.0",
    "allow-dependencies-licenses": "pkg:pypi/reuse, pkg:pypi/python-debian",
  });
  const root = new URL("..", import.meta.url);
  const python = pythonManifests(
    spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).stdout.split("\0").filter(Boolean),
    (file) => readFileSync(new URL(file, root), "utf8"),
  );
  assert.deepEqual(python.sort(), REUSE_REQUIREMENTS);
  // The input and its compile pin the same reuse.
  assert.equal(
    reusePins(readFileSync(new URL("reuse-requirements.in", import.meta.url), "utf8"), requirements),
    "6.3.0",
  );
  // After the scope step, with no condition of its own, so a failing lint keeps the scope outputs.
  assert.ok(job.indexOf("- name: REUSE lint") > job.indexOf("id: scope"));
  assert.ok(job.indexOf("id: scope") > 0);
});

test("ci.yml: a run by hand for a commit is named for it, and the commit is checked before checkout", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(
    yml,
    /\nrun-name: >-\n {2}\$\{\{ inputs\.linux_sha && format\('ci linux for \{0\}\{1\}', inputs\.linux_sha, inputs\.bisect_head && format\(' \(\{0\}\)', inputs\.bisect_head\) \|\| ''\) \|\|\n {6}inputs\.sha && format\('ci macos for \{0\}', inputs\.sha\) \|\| '' \}\}\n/,
  );
  assert.match(yml, /\n {6}sha:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/);
  const job = yml.slice(yml.indexOf("\n  macos-commit:\n"), yml.indexOf("\n  macos:\n"));
  const order = ["- name: A full commit id", "- uses: actions/checkout@", "- name: On main"].map((s) => job.indexOf(s));
  assert.ok(
    order.every((at, n) => at > (order[n - 1] ?? 0)),
    `checked, then main fetched, then checked on main: ${order}`,
  );
  assert.match(job, /\n {10}ref: refs\/heads\/main\n {10}fetch-depth: 0\n/);
  assert.match(job, /\n {6}sha: \$\{\{ steps\.on-main\.outputs\.sha \}\}\n/);
});

test("ci.yml: dispatched commit refuses a short, non-hex or off-main sha, and passes one on main", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "macos-commit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  const commit = (message) => {
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const onMain = commit("one");
  git("update-ref", "refs/remotes/origin/main", commit("two"));
  git("checkout", "-q", "-b", "side", onMain);
  const offMain = commit("side");
  const script = `${stepScript("ci.yml", "A full commit id")}\n${stepScript("ci.yml", "On main")}`;
  const check = (value) => {
    const output = join(dir, "output");
    rmSync(output, { force: true });
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, SHA: value, GITHUB_OUTPUT: output },
    });
    return { code: r.status, err: r.stderr, output: existsSync(output) ? readFileSync(output, "utf8") : "" };
  };
  assert.deepEqual(check(onMain), { code: 0, err: "", output: `sha=${onMain}\n` });
  for (const bad of [
    onMain.slice(0, 12),
    onMain.toUpperCase(),
    `${onMain.slice(0, 39)}g`,
    `${onMain}0`,
    `${onMain}~1`,
    "",
  ])
    assert.match(check(bad).err, /not a full commit id/, bad);
  assert.match(check(offMain).err, /is not a commit on main/);
  // A tag named origin/main would win over the bare name: the check names the remote branch.
  git("tag", "origin/main", offMain);
  assert.match(check(offMain).err, /is not a commit on main/);
  assert.equal(check("b".repeat(40)).code, 1);
});

test("PYTHON_MANIFEST names the Python manifests GitHub documents, and the requirements/ folder", () => {
  for (const file of [
    "requirements.txt",
    "requirements/base.txt",
    "requirements/dev/test.in",
    "docs/requirements/prod.txt",
    "packages/browser/extension/dev-requirements.txt",
    "requirements-dev.in",
    "docs/reuse-requirements.txt",
    "constraints.txt",
    "reqs.pip",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "Pipfile",
    "Pipfile.lock",
    "poetry.lock",
    "uv.lock",
    "pylock.toml",
    "pylock.ci.toml",
    "environment.yml",
    "a/b/Requirements.TXT",
  ])
    assert.ok(PYTHON_MANIFEST.test(file), file);
  for (const file of [
    "package.json",
    "pnpm-lock.yaml",
    "scripts/requirements.mjs",
    "docs/requirements.md",
    "requirements/README.md",
  ])
    assert.ok(!PYTHON_MANIFEST.test(file), file);
});

test("a .txt or .in file whose every line is a requirement counts as a Python manifest, whatever its name", () => {
  const files = {
    "deps.txt": "requests\nDjango>=4,<5  # web\n",
    "tools.in": "-r base.txt\nflask[async]==3.0 ; python_version < '3.13'\n",
    "pinned.txt": "attrs==26.1.0 \\\n    --hash=sha256:00\npkg @ https://example.com/pkg.whl\n",
    "notes.txt": "Read the docs first.\n",
    "fixture.txt": "proxy: http://192.0.2.1:8080\n",
    "empty.txt": "# nothing\n\n",
    "README.md": "requests\n",
  };
  assert.deepEqual(
    pythonManifests(Object.keys(files), (file) => files[file]),
    ["deps.txt", "tools.in", "pinned.txt"],
  );
});

test("the REUSE lint's .in and .txt must pin the same reuse", () => {
  const compiled = "attrs==26.1.0 \\\n    --hash=sha256:00\nreuse==6.3.0 \\\n    --hash=sha256:11\n";
  assert.equal(reusePins("reuse==6.3.0\n", compiled), "6.3.0");
  for (const input of ["reuse==6.4.0\n", "reuse\n", "reuse==6.3.0\nreuse==6.4.0\n", ""])
    assert.throws(() => reusePins(input, compiled), /compile the \.txt again from the \.in/, input);
  assert.throws(() => reusePins("reuse==6.3.0\n", "attrs==26.1.0\n"), /pins reuse 6\.3\.0, \S+ nowhere/);
});

test("ci.yml: main's Linux parts and the nightly's macOS parts keep their timings, and the upload matches", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const when =
    "((github.event_name == 'push' && runner.os == 'Linux') || (github.event_name == 'schedule' && runner.os == 'macOS'))";
  assert.ok(
    yml.includes(`TURNO_BROWSER_TIMINGS: \${{ ${when} && format('{0}/timings.json', runner.temp) || '' }}`),
    "the browser suite keeps its timings on main's Linux parts and the nightly's macOS parts",
  );
  assert.ok(
    yml.includes(`if: \${{ !cancelled() && ${when} && steps.build.outcome == 'success' }}`),
    "the timings are uploaded where they are kept",
  );
});
