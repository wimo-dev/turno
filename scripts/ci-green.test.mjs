import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  dispatchMacos,
  look,
  MACOS_JOB,
  macosRunName,
  NotGreen,
  needsProblems,
  PASSED_JOB,
  runnerCuts,
  waitForGreen,
} from "./ci-green.mjs";
import { releaseOptions } from "./ci-green.mjs";
import { decide } from "./ci-retry.mjs";

const repo = "owner/repo";
const sha = "a".repeat(40);

/** A fake API over a list of runs of pushes and the jobs of each run's attempt. */
function fakeApi(runs, jobsOf = () => [[{ name: PASSED_JOB, conclusion: "success" }]], macos = {}) {
  return withMacos((path) => {
    if (path.endsWith("/workflows/ci.yml")) return { id: 7, path: ".github/workflows/ci.yml" };
    if (path.includes("/runs?")) return { workflow_runs: runs() };
    const attempt = /runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(path);
    return jobsOf(Number(attempt[1]), Number(attempt[2])).map((jobs) => ({ jobs }));
  }, macos);
}

// The macOS side: ci runs other than pushes, with ids from 100 so their jobs are told apart.
const tree = "f".repeat(40);
const prHead = "c".repeat(40);
const tip = "d".repeat(40);
const NOW = 1_800_000_000_000;
const hoursAgo = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
/** A run that ran macOS: by default the version pull request's, green, on the version commit's tree. */
const macRun = (fields) => ({
  id: 100,
  run_attempt: 1,
  event: "pull_request",
  head_sha: prHead,
  head_branch: "changeset-release/main",
  head_commit: { tree_id: tree },
  head_repository: { full_name: repo },
  status: "completed",
  conclusion: "success",
  created_at: hoursAgo(2),
  run_started_at: hoursAgo(2),
  updated_at: hoursAgo(1),
  html_url: "https://example.test/macos",
  ...fields,
});
/** A nightly run on main on the version commit. */
const nightly = (fields) => macRun({ id: 101, event: "schedule", head_sha: sha, head_branch: "main", ...fields });
/** A run by hand on main named for the version commit; its head is main's, `tip`, another tree. */
const byHand = (fields) =>
  macRun({
    id: 102,
    event: "workflow_dispatch",
    head_sha: tip,
    head_branch: "main",
    head_commit: { tree_id: "e".repeat(40) },
    display_title: macosRunName(sha),
    ...fields,
  });
const macPassed = (conclusion = "success") => [{ id: 50, name: MACOS_JOB, conclusion, steps: [{ name: "check" }] }];

/**
 * Wraps an API with the macOS side: `runs` are the ci runs that are not pushes, `jobs` the jobs
 * of each one's attempt, `notes` the annotations of their jobs, `onMain` the commits on main, whose
 * head is `tip`, and `past` commits that main is behind (on a ref past main's head).
 */
function withMacos(
  base,
  { runs = () => [macRun()], jobs = () => macPassed(), notes = {}, onMain = [sha, tip], past = [] } = {},
) {
  return (path) => {
    if (path.includes("/git/commits/")) return { tree: { sha: tree } };
    if (path.endsWith("/branches/main")) return { commit: { sha: tip } };
    const compare = /compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path);
    if (compare && past.includes(compare[1])) return { status: "behind" };
    if (compare) return { status: compare[2] === tip && onMain.includes(compare[1]) ? "ahead" : "diverged" };
    const event = /[?&]event=(pull_request|schedule|workflow_dispatch)\b/.exec(path);
    const branch = /[?&]branch=([^&]+)/.exec(path)?.[1];
    const on = (run) => branch === undefined || run.head_branch === decodeURIComponent(branch);
    if (event) return { workflow_runs: runs().filter((run) => run.event === event[1] && on(run)) };
    const attempt = /runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(path);
    if (attempt && Number(attempt[1]) >= 100) return [{ jobs: jobs(Number(attempt[1]), Number(attempt[2])) }];
    const annotations = /check-runs\/(\d+)\/annotations/.exec(path);
    if (annotations && notes[annotations[1]]) return notes[annotations[1]];
    return base(path);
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

test("the ci passed job: every result a success on a push, skipped also allowed on a pull request", () => {
  const needs = { check: { result: "success" }, windows: { result: "skipped" } };
  assert.deepEqual(needsProblems(needs, "push"), ["windows: skipped"]);
  assert.deepEqual(needsProblems(needs, "pull_request"), []);
  assert.deepEqual(needsProblems(needs, "merge_group"), []);
  for (const result of ["failure", "cancelled"])
    assert.deepEqual(needsProblems({ check: { result } }, "pull_request"), [`check: ${result}`]);
  assert.deepEqual(needsProblems({}, "push"), ["no job results to check"]);
  assert.deepEqual(needsProblems(needs, undefined), ["windows: skipped"]);
});

test("passes on a green run whose ci passed job succeeded, across pages of jobs", () => {
  const api = fakeApi(
    () => [run({ run_attempt: 3 })],
    () => [[{ name: "check", conclusion: "success" }], [{ name: PASSED_JOB, conclusion: "success" }]],
  );
  assert.deepEqual(look({ repo, sha, api }).pass, { id: 1, attempt: 3, url: "https://example.test/run" });
});

test("fails on a run that did not succeed, or whose ci passed job is missing or not a success", () => {
  assert.throws(() => look({ repo, sha, api: fakeApi(() => [run({ conclusion: "failure" })]) }), /ended with failure/);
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
    /0 "ci passed" job/,
  );
  const skipped = () => [[{ name: PASSED_JOB, conclusion: "skipped" }]];
  assert.throws(() => look({ repo, sha, api: fakeApi(() => [run()], skipped) }), /skipped/);
});

test("the newest run counts: a newer failure is not hidden by an older success", () => {
  const runs = () => [run({ id: 1 }), run({ id: 2, created_at: new Date(1000).toISOString(), conclusion: "failure" })];
  assert.throws(() => look({ repo, sha, api: fakeApi(runs) }), /ended with failure/);
});

test("a run of another commit, event or repository never counts", () => {
  const runs = () => [
    run({ head_sha: "b".repeat(40) }),
    run({ event: "pull_request" }),
    run({ head_repository: { full_name: "fork/repo" } }),
  ];
  assert.match(look({ repo, sha, api: fakeApi(runs) }).wait, /no ci run/);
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

test("waits while ci runs, then passes; gives up with the reason when the wait is over", async () => {
  let clock = 0;
  let calls = 0;
  const runs = () => [run(++calls < 3 ? { status: "in_progress", conclusion: null } : {})];
  const options = {
    repo,
    sha,
    pause: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    log: () => {},
  };
  const green = await waitForGreen({ ...options, waitMs: 90 * 60_000, api: fakeApi(runs) });
  assert.equal(green.id, 1);
  assert.equal(clock, 2 * 120_000);
  await assert.rejects(
    waitForGreen({ ...options, waitMs: 0, api: fakeApi(() => []) }),
    /gave up after the wait: no ci run/,
  );
});

/** An API over one failed run whose jobs and their annotations are given. */
function cutApi(fields, jobs, notes = {}) {
  return withMacos((path) => {
    if (path.endsWith("/workflows/ci.yml")) return { id: 7, path: ".github/workflows/ci.yml" };
    if (path.includes("/runs?")) return { workflow_runs: [run({ conclusion: "failure", ...fields })] };
    const annotations = /check-runs\/(\d+)\/annotations/.exec(path);
    if (annotations) return notes[annotations[1]] ?? [];
    return [{ jobs }];
  });
}
const NO_RUNNER = { message: "The job was not acquired by Runner of type hosted even after multiple attempts" };
const ended = "2026-12-22T07:44:00Z";
const minutesAfter = (minutes) => () => Date.parse(ended) + minutes * 60_000;
const macos = { id: 5, name: "browser (macos-latest, node 22, 1/3)", conclusion: "cancelled", steps: [] };

test("a run that failed only for want of a runner is waited for, as ci-retry runs it again", () => {
  const api = cutApi({ updated_at: ended }, [macos, { id: 6, name: "check (ubuntu)", conclusion: "success" }], {
    5: [NO_RUNNER],
  });
  assert.match(
    look({ repo, sha, api, now: minutesAfter(2) }).wait,
    /got no runner for browser \(macos-latest, node 22, 1\/3\)/,
  );
  // No new attempt within the grace, or the last attempt: the run failed.
  assert.throws(() => look({ repo, sha, api, now: minutesAfter(46) }), /no new attempt started within 45 minutes/);
  const last = cutApi({ updated_at: ended, run_attempt: 3 }, [macos], { 5: [NO_RUNNER] });
  assert.throws(() => look({ repo, sha, api: last, now: minutesAfter(2) }), NotGreen);
});

test("any other failure beside a missing runner fails the run at once", () => {
  const now = minutesAfter(2);
  const failing = [
    cutApi({ updated_at: ended }, [macos], { 5: [{ message: "Process completed with exit code 1." }] }),
    cutApi({ updated_at: ended }, [{ ...macos, steps: [{ name: "Set up job" }] }], { 5: [NO_RUNNER] }),
    cutApi({ updated_at: ended }, [macos, { id: 8, name: "windows", conclusion: "failure", steps: [] }], {
      5: [NO_RUNNER],
    }),
    cutApi({ updated_at: ended }, [{ id: 9, name: PASSED_JOB, conclusion: "failure", steps: [{ name: "check" }] }]),
  ];
  for (const api of failing) assert.throws(() => look({ repo, sha, api, now }), NotGreen);
  // The usual shape: the cut job, and the ci passed job that ran and failed with it.
  const usual = cutApi(
    { updated_at: ended },
    [macos, { id: 9, name: PASSED_JOB, conclusion: "failure", steps: [{ name: "check" }] }],
    { 5: [NO_RUNNER] },
  );
  assert.match(
    look({ repo, sha, api: usual, now }).wait,
    /got no runner for browser \(macos-latest, node 22, 1\/3\); ci-retry/,
  );
  // A run cancelled as a whole is not ci-retry's to run again.
  const cancelled = cutApi({ updated_at: ended, conclusion: "cancelled" }, [macos], { 5: [NO_RUNNER] });
  assert.throws(() => look({ repo, sha, api: cancelled, now }), /ended with cancelled/);
  // The ci passed job itself may be the one that got no runner.
  const passedCut = cutApi({ updated_at: ended }, [{ id: 9, name: PASSED_JOB, conclusion: "cancelled", steps: [] }], {
    9: [NO_RUNNER],
  });
  assert.match(look({ repo, sha, api: passedCut, now }).wait, /got no runner for ci passed/);
});

// Jobs that run only for a pull request or a merge group, and so are skipped on a push; the
// macOS jobs, which run on the version pull request, the nightly and by hand, never on a push;
// and the Windows job (in beta), which runs on main's nightly and by hand and which nothing reads.
// Every other job of ci.yml must be one the ci passed job needs, or the release would not wait
// for it.
const PULL_REQUEST_ONLY = ["macos-scope", "check", "check-macos", "pull-request"];
const MACOS_ONLY = ["macos-commit", "macos", "macos-passed"];
const WINDOWS_BETA = ["windows"];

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
      JSON.stringify(path === "github.event_name" ? event : (inputs[path.slice(7)] ?? "")),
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
    if (MACOS_ONLY.includes(id) || WINDOWS_BETA.includes(id)) {
      assert.doesNotMatch(when, /'push'|github\.event_name != /, `${id} never runs on a push`);
      assert.ok(!needs.includes(id), `${id} never runs on a push, so ci-passed must not need it`);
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
  // The nightly and a run by hand run only macOS and Windows: no other job, and no ci passed.
  for (const id of ids) {
    const when = /^ {4}if: (.*)$/m.exec(block(id))?.[1] ?? "";
    const nightly = (MACOS_ONLY.includes(id) && id !== "macos-commit") || WINDOWS_BETA.includes(id);
    assert.equal(runsOn(when, "schedule"), nightly, `${id} on the nightly`);
    assert.equal(runsOn(when, "workflow_dispatch"), nightly, `${id} by hand`);
    assert.equal(
      runsOn(when, "workflow_dispatch", { sha }),
      nightly || id === "macos-commit",
      `${id} by hand for a commit`,
    );
  }
  // The version pull request runs the macos job, not the scoped check.
  assert.match(
    /^ {4}if: (.*)$/m.exec(block("check-macos"))?.[1] ?? "",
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
    "${{ !cancelled() && !failure() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}",
  );
  // A run by hand with the sha input tests that commit, once macos commit checked it.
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

test("ci.yml: the macos job, its gate and the runs' concurrency, as the release reads them", () => {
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
  // A run by hand with the sha input tests that commit, once macos commit checked it.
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
    "${{ !cancelled() && !failure() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || (github.event_name == 'pull_request' && github.head_ref == 'changeset-release/main' && github.event.pull_request.head.repo.full_name == github.repository)) }}",
  );
  // A nightly and every run by hand get a group of their own: a later one never cancels them.
  assert.match(
    yml,
    /\nconcurrency:\n {2}group: ci-\$\{\{ github\.ref \}\}-\$\{\{ github\.event_name == 'push' && github\.sha \|\| \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\) && github\.run_id \|\| '' \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/,
  );
});

test("ci.yml: every split of the browser suite runs each part exactly once", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  // The matrices' JSON literals, the push one and the pull request one of each job.
  const lists = [...yml.matchAll(/'(\[\s*\{[^']*\])'/g)].map((m) => JSON.parse(m[1]));
  assert.ok(lists.length >= 4, "browser lists a push and a pull request matrix, macos and windows one each");
  // Each job that splits the suite tells each part which one it is.
  for (const id of ["browser", "macos", "windows"]) {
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
  const failed = fakeApi(() => [run({ conclusion: "failure" })]);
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

/** One look at the version commit, whose push's run is green, with the given macOS side. */
const lookWith = (macos) => look({ repo, sha, api: fakeApi(() => [run()], undefined, macos), now: () => NOW });

test("macOS: the version pull request's run on the version commit's tree passes", () => {
  const seen = lookWith({});
  assert.equal(seen.pass.id, 1);
  assert.deepEqual(seen.macos, {
    id: 100,
    attempt: 1,
    url: "https://example.test/macos",
    event: "pull_request",
    head: prHead,
  });
  // A fork's pull request on the same tree does not count, nor another branch's, even when the
  // API's own branch filter lets it through.
  const fork = { runs: () => [macRun({ head_repository: { full_name: "fork/repo" } })] };
  assert.throws(() => lookWith(fork), /no ci run that tested it ran macOS/);
  const api = fakeApi(() => [run()], undefined, { runs: () => [macRun({ head_branch: "feature" })] });
  const unfiltered = (path, paginate) => api(path.replace(/&branch=changeset[^&]*/, ""), paginate);
  assert.throws(() => look({ repo, sha, api: unfiltered, now: () => NOW }), /no ci run that tested it ran/);
  // Nor the version pull request's run on another tree (merged behind main).
  assert.throws(() => lookWith({ runs: () => [macRun({ head_commit: { tree_id: tip } })] }), NotGreen);
});

test("macOS: the nightly counts on the version commit's tree, not on a later commit", () => {
  assert.equal(lookWith({ runs: () => [nightly()] }).macos.id, 101);
  assert.throws(() => lookWith({ runs: () => [nightly({ head_sha: tip, head_commit: { tree_id: tip } })] }), NotGreen);
});

test("macOS: a run by hand counts only on main and named for the version commit, never by its head", () => {
  assert.deepEqual(lookWith({ runs: () => [byHand()] }).macos, {
    id: 102,
    attempt: 1,
    url: "https://example.test/macos",
    event: "workflow_dispatch",
    head: tip,
  });
  const other = macosRunName("b".repeat(40));
  // Named for another commit: it tested that one, even when its head is the version commit.
  assert.throws(() => lookWith({ runs: () => [byHand({ display_title: other })] }), NotGreen);
  const headIsV = byHand({ display_title: other, head_sha: sha, head_commit: { tree_id: tree } });
  assert.throws(() => lookWith({ runs: () => [headIsV] }), NotGreen);
  // Without the sha input (GitHub's own name), or on another branch, or from a fork.
  assert.throws(() => lookWith({ runs: () => [byHand({ display_title: "ci", head_sha: sha })] }), NotGreen);
  assert.throws(() => lookWith({ runs: () => [byHand({ head_branch: "macos-x" })] }), NotGreen);
  assert.throws(() => lookWith({ runs: () => [byHand({ head_repository: { full_name: "fork/repo" } })] }), NotGreen);
});

test("macOS: a run on main counts only when its head is on main, whatever its head_branch says", () => {
  // A run by hand on a tag named main reports head_branch main: its head is not on main.
  const elsewhere = "9".repeat(40);
  assert.throws(() => lookWith({ runs: () => [byHand({ head_sha: elsewhere })] }), NotGreen);
  assert.throws(() => lookWith({ runs: () => [nightly({ head_sha: elsewhere })] }), NotGreen);
  assert.throws(() => lookWith({ runs: () => [byHand({ head_sha: elsewhere })], past: [elsewhere] }), NotGreen);
  assert.equal(lookWith({ runs: () => [byHand({ head_sha: sha })] }).macos.id, 102);
  assert.equal(lookWith({ runs: () => [nightly()], onMain: [sha] }).macos.id, 101);
  assert.throws(() => lookWith({ runs: () => [nightly()], onMain: [] }), NotGreen);
  // A head that is main's head needs no compare, though the fake would answer it.
  const compared = [];
  const api = fakeApi(() => [run()], undefined, { runs: () => [byHand()] });
  const counted = (path, paginate) => {
    if (path.includes("/compare/")) compared.push(path);
    return api(path, paginate);
  };
  assert.equal(look({ repo, sha, api: counted, now: () => NOW }).macos.id, 102);
  assert.deepEqual(compared, []);
});

test("macOS: the newest run that tested the version commit decides", () => {
  const red = (redId) => (id) => macPassed(id === redId ? "failure" : "success");
  // A red version pull request run, then a green nightly or run by hand on it: green.
  const nightlyAfter = { runs: () => [macRun(), nightly({ created_at: hoursAgo(1) })], jobs: red(100) };
  assert.equal(lookWith(nightlyAfter).macos.id, 101);
  const byHandAfter = { runs: () => [macRun(), byHand({ created_at: hoursAgo(1) })], jobs: red(100) };
  assert.equal(lookWith(byHandAfter).macos.id, 102);
  // A green one, then a red one: red, with what to do.
  const redAfter = { runs: () => [macRun(), byHand({ created_at: hoursAgo(1) })], jobs: red(102) };
  assert.throws(
    () => lookWith(redAfter),
    /attempt 1\): macos passed failure\. When that run failed on a flaky test, re-run its failed jobs; otherwise run ci on it by hand \(gh workflow run ci\.yml --ref refs\/heads\/main -f sha=a{40}\)/,
  );
  // A newer run still running never hides a green one; it holds back a red one.
  const running = nightly({ created_at: hoursAgo(1), status: "in_progress" });
  assert.equal(lookWith({ runs: () => [macRun(), running] }).macos.id, 100);
  assert.match(lookWith({ runs: () => [macRun(), running], jobs: red(100) }).wait, /is in_progress$/);
});

test("macOS: no run that tested it fails at once, with the command that runs one", () => {
  assert.throws(
    () => lookWith({ runs: () => [] }),
    /macOS has not passed on a{40}: no ci run that tested it ran macOS\..*gh workflow run ci\.yml --ref refs\/heads\/main -f sha=a{40}/,
  );
  // A run in which the macos job was skipped is not one.
  assert.throws(() => lookWith({ jobs: () => macPassed("skipped") }), /no ci run that tested it ran macOS/);
  assert.throws(() => lookWith({ jobs: () => [] }), NotGreen);
});

test("macOS: a run still in progress, or a nightly whose jobs got no runner, is waited for", () => {
  assert.match(
    lookWith({ runs: () => [macRun({ status: "in_progress" })] }).wait,
    /macOS on a{40}, ci run .* is in_progress/,
  );
  const cut = { id: 51, name: "browser (macos-latest, node 22, 1/3)", conclusion: "cancelled", steps: [] };
  const cutNightly = {
    runs: () => [nightly({ conclusion: "failure", updated_at: hoursAgo(0.1) })],
    jobs: () => [cut, ...macPassed("failure")],
    notes: { 51: [NO_RUNNER] },
  };
  assert.match(lookWith(cutNightly).wait, /got no runner for browser \(macos-latest, node 22, 1\/3\)/);
  // Once 45 minutes pass with no new attempt, ci-retry is not coming: a failure.
  const stale = { ...cutNightly, runs: () => [nightly({ conclusion: "failure", updated_at: hoursAgo(1) })] };
  assert.throws(() => lookWith(stale), /macOS on a{40}.*macos passed failure/);
  // The version pull request's run is not run again by ci-retry: there it is a failure.
  const cutPr = { ...cutNightly, runs: () => [macRun({ conclusion: "failure", updated_at: hoursAgo(0.1) })] };
  assert.throws(() => lookWith(cutPr), /macos passed failure/);
});

test("macOS: a nightly whose macOS part got no runner is run again and waited for, whatever Windows did", () => {
  const cut = { id: 51, name: "browser (macos-latest, node 22, 1/3)", conclusion: "cancelled", steps: [] };
  const windows = {
    id: 52,
    name: "browser on windows (node 24, 2/2)",
    conclusion: "failure",
    steps: [{ name: "Browser suite, part 2/2", conclusion: "failure" }],
  };
  const failed = nightly({ conclusion: "failure", updated_at: hoursAgo(0.1) });
  const notes = { 51: [NO_RUNNER] };
  const jobs = () => [cut, windows, ...macPassed("failure")];
  const api = fakeApi(() => [run()], undefined, { runs: () => [failed], jobs, notes });
  assert.deepEqual(runnerCuts({ repo, run: failed, api }), [cut.name]);
  const retryApi = (path) =>
    /check-runs\/51\//.test(path) ? [NO_RUNNER] : /check-runs\//.test(path) ? [] : [{ jobs: jobs() }];
  assert.deepEqual(decide({ repo, run: failed, attempt: 1, api: retryApi }), { rerun: [cut.name] });
  assert.match(
    lookWith({ runs: () => [failed], jobs, notes }).wait,
    /got no runner for browser \(macos-latest, node 22, 1\/3\)/,
  );
  // Windows that got no runner, alone, is not run again: nothing waits for it.
  const onlyWindows = () => [{ ...windows, steps: [] }];
  assert.deepEqual(
    runnerCuts({ repo, run: failed, api: fakeApi(() => [run()], undefined, { jobs: onlyWindows }) }),
    [],
  );
});

test("Linux failing on the version commit fails, even with macOS green", () => {
  const failed = (name) => [
    [
      { name, conclusion: "failure", steps: [{ name: "Browser suite" }] },
      { name: PASSED_JOB, conclusion: "failure", steps: [{ name: "check" }] },
    ],
  ];
  for (const name of ["browser (ubuntu-latest, node 22, 1/2)", "turno-input (linux)"]) {
    const api = fakeApi(
      () => [run({ conclusion: "failure" })],
      () => failed(name),
    );
    assert.throws(() => look({ repo, sha, api, now: () => NOW }), /ended with failure/);
  }
  // Every job a success but the ci passed job's: still not green.
  const api = fakeApi(
    () => [run()],
    () => [[{ name: PASSED_JOB, conclusion: "failure" }]],
  );
  assert.throws(() => look({ repo, sha, api, now: () => NOW }), /"ci passed" job\(s\), failure/);
});

test("macOS: a newer run cancelled after its macOS jobs started fails, and does not let an older green one count", () => {
  const part = (conclusion, steps = [{ name: "check" }]) => ({
    id: 52,
    name: "browser (macos-latest, node 22, 1/3)",
    conclusion,
    steps,
  });
  const cancelled = (id) =>
    id === 104 ? [part("failure"), { ...macPassed()[0], conclusion: "skipped" }] : macPassed();
  const runs = () => [macRun(), macRun({ id: 104, created_at: hoursAgo(1), conclusion: "cancelled" })];
  assert.throws(
    () => lookWith({ runs, jobs: cancelled }),
    /attempt 1\) ended cancelled before its macos passed job ran \(browser \(macos-latest, node 22, 1\/3\) failure\)/,
  );
  const nightlies = () => [nightly(), nightly({ id: 109, created_at: hoursAgo(1), conclusion: "cancelled" })];
  const cancelledNightly = (id) => (id === 109 ? [part("cancelled")] : macPassed());
  assert.throws(() => lookWith({ runs: nightlies, jobs: cancelledNightly }), /macOS on a{40}.*ended cancelled/);
  // A run cancelled while queued (no part started) did not run macOS: the older green run counts.
  const queued = (id) =>
    id === 104 ? [part("cancelled", []), { ...macPassed()[0], conclusion: "skipped" }] : macPassed();
  assert.equal(lookWith({ runs, jobs: queued }).macos.id, 100);
  // A run whose macOS parts were all skipped did not run macOS: the older green run counts.
  const skipped = (id) =>
    id === 104 ? [part("skipped", []), { ...macPassed()[0], conclusion: "skipped" }] : macPassed();
  assert.equal(lookWith({ runs, jobs: skipped }).macos.id, 100);
});

/** The `run: |` script of the step named `name` in workflow `file`. */
function stepScript(file, name) {
  const yml = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
  const start = yml.indexOf(`      - name: ${name}\n`);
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
 * A fake `gh`, in a directory of its own: `gh workflow ...` is recorded in `calls`; `gh api <path>`
 * answers from `answers.json`, or from `after.json` once a workflow ran, as `--slurp` pages, or
 * through jq for `--jq`, as gh does. A path without an answer fails.
 */
const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2).filter((a) => a !== "--paginate");
if (args[0] === "workflow") { appendFileSync(dir + "/calls", JSON.stringify(args) + "\\n"); process.exit(0); }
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

test("release.yml: the publish job's recheck takes the macOS run only by ci-green's rule", () => {
  const api = `repos/${repo}`;
  const recheck = (runFields = {}, more = {}, attempt = 1) => {
    const answers = {
      [`${api}/actions/runs/100`]: {
        path: ".github/workflows/ci.yml",
        head_repository: { full_name: repo },
        run_attempt: attempt,
        status: "completed",
        event: "pull_request",
        head_branch: "changeset-release/main",
        head_sha: prHead,
        head_commit: { tree_id: tree },
        display_title: "Version packages",
        ...runFields,
      },
      [`${api}/actions/runs/100/attempts/${attempt}/jobs?per_page=100`]: { jobs: macPassed() },
      [`${api}/git/commits/${sha}`]: { tree: { sha: tree } },
      [`${api}/branches/main`]: { commit: { sha: tip } },
      [`${api}/compare/${sha}...${tip}`]: { status: "ahead" },
      [`${api}/compare/${tip}...${tip}`]: { status: "identical" },
      ...more,
    };
    const env = { GH_TOKEN: "x", SHA: sha, RUN: "100", ATTEMPT: String(attempt) };
    const files = { "step.sh": stepScript("release.yml", "macOS still passed") };
    return withFakeGh("bash", ["--noprofile", "--norc", "-eo", "pipefail", "$DIR/step.sh"], { answers, env, files });
  };
  assert.equal(recheck().out, `macOS run 100 (pull_request) tested the tree of ${sha}\n`);
  const nightlyOnV = { event: "schedule", head_branch: "main", head_sha: sha };
  assert.equal(recheck(nightlyOnV).code, 0);
  const named = { event: "workflow_dispatch", head_branch: "main", head_sha: tip, head_commit: { tree_id: tip } };
  assert.equal(
    recheck({ ...named, display_title: macosRunName(sha) }).out,
    `macOS run 100, by hand on main, tested ${sha}\n`,
  );
  // By hand: named for another commit (even on V's tree), or on another branch: refused.
  assert.equal(recheck({ ...named, display_title: macosRunName(tip) }).code, 1);
  assert.equal(recheck({ ...named, display_title: macosRunName(tip), head_commit: { tree_id: tree } }).code, 1);
  assert.equal(recheck({ ...named, display_title: macosRunName(sha), head_branch: "macos-x" }).code, 1);
  // On "main" but with a head that is not on main (a tag named main): refused, by hand or nightly.
  const offMain = { head_sha: "9".repeat(40) };
  const diverged = { [`${api}/compare/${"9".repeat(40)}...${tip}`]: { status: "diverged" } };
  assert.equal(recheck({ ...named, display_title: macosRunName(sha), ...offMain }, diverged).code, 1);
  assert.equal(recheck({ ...nightlyOnV, ...offMain }, diverged).code, 1);
  // A head past main (main is behind it), and a name that only starts with V's: refused.
  const past = { [`${api}/compare/${"9".repeat(40)}...${tip}`]: { status: "behind" } };
  assert.equal(recheck({ ...named, display_title: macosRunName(sha), ...offMain }, past).code, 1);
  assert.equal(recheck({ ...named, display_title: `${macosRunName(sha)}x` }).code, 1);
  // A head that is main's head needs no compare: a wrong answer there is never read.
  const neverAsked = { [`${api}/compare/${tip}...${tip}`]: { status: "diverged" } };
  assert.equal(recheck({ ...named, display_title: macosRunName(sha) }, neverAsked).code, 0);
  // V's tree from a push, another pull request's branch, the nightly on another tree, a fork.
  assert.equal(recheck({ event: "push", head_branch: "main" }).code, 1);
  assert.equal(recheck({ head_branch: "feature" }).code, 1);
  assert.match(
    recheck({ event: "schedule", head_branch: "main", head_commit: { tree_id: tip } }).out,
    /did not test a{40}/,
  );
  assert.match(recheck({ head_repository: { full_name: "fork/repo" } }).out, /should be: .*owner\/repo 1 completed/);
  const red = { [`${api}/actions/runs/100/attempts/1/jobs?per_page=100`]: { jobs: macPassed("failure") } };
  assert.match(recheck({}, red).out, /macos passed is 'failure', not success/);
  assert.match(recheck({ run_attempt: 2 }).out, /should be: \.github\/workflows\/ci\.yml owner\/repo 1 completed/);
  assert.equal(recheck({ path: ".github/workflows/other.yml" }).code, 1);
  // Only a completed run, and the attempt the build job named, read from that attempt's jobs.
  assert.match(
    recheck({ status: "in_progress" }).out,
    /it is now: +\.github\/workflows\/ci\.yml owner\/repo 1 in_progress/,
  );
  assert.equal(recheck({}, {}, 2).code, 0);
});

/** The ci runs of `query` in the answers of a command-line test (ci.yml has id 7 there). */
const cliRuns = (query) => `repos/${repo}/actions/workflows/7/runs?${query}`;

/** Runs `ci-green.mjs <args>` with FAKE_GH: V's push run `run()` green, no other run, plus `answers`. */
function runCli(args, { answers = {}, after = {}, env = {} } = {}) {
  const empty = { workflow_runs: [] };
  const base = {
    [`repos/${repo}/actions/workflows/ci.yml`]: { id: 7, path: ".github/workflows/ci.yml" },
    [`repos/${repo}/git/commits/${sha}`]: { tree: { sha: tree } },
    [`repos/${repo}/branches/main`]: { commit: { sha: tip } },
    [`repos/${repo}/compare/${sha}...${tip}`]: { status: "ahead" },
    [`repos/${repo}/compare/${tip}...${tip}`]: { status: "identical" },
    [cliRuns(`head_sha=${sha}&event=push&branch=main&per_page=100`)]: { workflow_runs: [run()] },
    [`repos/${repo}/actions/runs/1/attempts/1/jobs?per_page=100`]: {
      jobs: [{ name: PASSED_JOB, conclusion: "success" }],
    },
    [cliRuns("event=workflow_dispatch&branch=main&per_page=100")]: empty,
    [cliRuns("event=pull_request&branch=changeset-release%2Fmain&per_page=100")]: empty,
    [cliRuns("event=schedule&branch=main&per_page=100")]: empty,
  };
  const script = new URL("./ci-green.mjs", import.meta.url).pathname;
  return withFakeGh(process.execPath, [script, ...args], {
    answers: { ...base, ...answers },
    after,
    env: { GITHUB_SHA: sha, ...env },
  });
}

/** The answers for one macOS run of `query`, green. */
const cliMacos = (query, macosRun) => ({
  [cliRuns(query)]: { workflow_runs: [macosRun] },
  [`repos/${repo}/actions/runs/${macosRun.id}/attempts/1/jobs?per_page=100`]: { jobs: macPassed() },
});

test("release: the command writes the runs it checked, and the commit macOS tested", () => {
  const r = runCli(["release", "--wait", "0"], {
    answers: cliMacos("event=schedule&branch=main&per_page=100", nightly()),
  });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.output, "ci-run=1\nci-attempt=1\nmacos-run=101\nmacos-attempt=1\n");
  assert.equal(r.summary, `macOS passed on ${sha} (the nightly): [ci run 101](https://example.test/macos).\n`);
  const pr = cliMacos("event=pull_request&branch=changeset-release%2Fmain&per_page=100", macRun());
  assert.match(
    runCli(["release", "--wait", "0"], { answers: pr }).summary,
    /on c{40}, which has its tree \(the version pull request\)/,
  );
  const hand = cliMacos("event=workflow_dispatch&branch=main&per_page=100", byHand());
  assert.match(runCli(["release", "--wait", "0"], { answers: hand }).summary, /on a{40} \(a run by hand\)/);
});

test("ci.yml: a run by hand for a commit is named for it, and the commit is checked before checkout", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(yml, /\nrun-name: \$\{\{ inputs\.sha && format\('ci macos for \{0\}', inputs\.sha\) \|\| '' \}\}\n/);
  assert.equal(macosRunName(sha), `ci macos for ${sha}`);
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

test("ci.yml: macos commit refuses a short, non-hex or off-main sha, and passes one on main", (t) => {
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

/** An API for dispatchMacos: `runs` are ci's runs (as withMacos), `later` those after the dispatch. */
function dispatchApi({ runs = () => [], later = runs, jobs } = {}) {
  let dispatched = false;
  const api = withMacos(() => ({ id: 7, path: ".github/workflows/ci.yml" }), {
    runs: () => (dispatched ? later() : runs()),
    jobs,
  });
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    dispatched = true;
  };
  return { api, gh, calls };
}
const noPause = async () => {};

test("macos for V: runs ci on main by hand for the version commit only when no run tested it", async () => {
  const none = dispatchApi({ later: () => [byHand({ html_url: "https://example.test/new" })] });
  const said = await dispatchMacos({ repo, sha, api: none.api, gh: none.gh, macosRunner: "AIR", pause: noPause });
  assert.deepEqual(none.calls, [
    ["workflow", "run", "ci.yml", "--ref", "refs/heads/main", "-f", `sha=${sha}`, "-f", "macos_runner=air"],
  ]);
  assert.match(said, /ran ci on main by hand for it, https:\/\/example\.test\/new/);
  // Passed, running or failed: named, never run again.
  const cases = [
    [{ runs: () => [macRun()] }, /^macOS passed on a{40}/],
    [{ runs: () => [macRun({ status: "queued" })] }, /is queued: build waits for it$/],
    [{ runs: () => [macRun()], jobs: () => macPassed("failure") }, /not run again, so build fails on it$/],
  ];
  for (const [answers, line] of cases) {
    const { api, gh, calls } = dispatchApi(answers);
    assert.match(await dispatchMacos({ repo, sha, api, gh, pause: noPause }), line);
    assert.deepEqual(calls, []);
  }
});

test("macos for V: waits for its own run to show, not an older one of the same name", async () => {
  // An older run for V, cancelled before macOS started, does not count and is not the new one.
  const queued = byHand({ id: 103, conclusion: "cancelled" });
  const skippedParts = () => [{ ...macPassed()[0], conclusion: "skipped" }];
  let looks = 0;
  const slow = dispatchApi({
    runs: () => [queued],
    later: () => (++looks < 3 ? [queued] : [queued, byHand({ id: 104, html_url: "https://example.test/104" })]),
    jobs: skippedParts,
  });
  const said = await dispatchMacos({ repo, sha, api: slow.api, gh: slow.gh, pause: noPause });
  assert.match(said, /example\.test\/104/);
  assert.equal(slow.calls[0].at(-1), "macos_runner=github");
  // A new run by hand for another commit is not its own.
  const other = byHand({ id: 105, display_title: macosRunName(tip) });
  let tries = 0;
  const crowded = dispatchApi({
    later: () => (++tries < 2 ? [other] : [other, byHand({ id: 106, html_url: "https://example.test/106" })]),
  });
  assert.match(
    await dispatchMacos({ repo, sha, api: crowded.api, gh: crowded.gh, pause: noPause }),
    /example\.test\/106/,
  );
  const never = dispatchApi({ runs: () => [queued], jobs: skippedParts });
  await assert.rejects(
    dispatchMacos({ repo, sha, api: never.api, gh: never.gh, pause: noPause }),
    /no run named "ci macos for a{40}" showed in 2 minutes/,
  );
});

test("macos for V: the command, with nothing to release, a bad commit, and a dispatch", () => {
  assert.match(runCli(["macos-dispatch"], { env: { VERSION_SHA: "" } }).out, /nothing to release/);
  assert.equal(runCli(["macos-dispatch"], { env: { VERSION_SHA: "main" } }).code, 1);
  const after = cliMacos("event=workflow_dispatch&branch=main&per_page=100", byHand());
  const r = runCli(["macos-dispatch"], { after, env: { VERSION_SHA: sha, MACOS_RUNNER: "air" } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.calls, [
    ["workflow", "run", "ci.yml", "--ref", "refs/heads/main", "-f", `sha=${sha}`, "-f", "macos_runner=air"],
  ]);
  assert.match(r.summary, /^macos for V: no ci run had tested a{40} on macOS: ran ci on main by hand for it/);
  // When it fails, it says build does not run, and what to do.
  const moved = { [`repos/${repo}/actions/workflows/ci.yml`]: { id: 7, path: ".github/workflows/old.yml" } };
  const failed = runCli(["macos-dispatch"], { answers: moved, env: { VERSION_SHA: sha } });
  assert.equal(failed.code, 1);
  assert.match(
    failed.summary,
    /^macos for V failed: the ci workflow is at .*\. Build does not run\. Re-run this release's failed jobs, .*gh workflow run ci\.yml --ref refs\/heads\/main -f sha=a{40}\)\n$/,
  );
});

test("release.yml: macos for V runs before build, in block mode, and build does not run when it fails", () => {
  const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const job = (id) => yml.slice(yml.indexOf(`\n  ${id}:\n`) + 1).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
  assert.match(job("macos-for-v"), /\n {4}permissions:\n {6}contents: read #.*\n {6}actions: write #.*\n {4}steps:/);
  assert.match(job("macos-for-v"), /run: node scripts\/release-commit\.mjs --no-summary\n/);
  assert.match(job("macos-for-v"), /VERSION_SHA: \$\{\{ steps\.commit\.outputs\.sha \}\}\n/);
  assert.match(job("macos-for-v"), /harden-runner@[0-9a-f]{40} # v\S+\n {8}with:\n {10}egress-policy: block\n/);
  assert.match(job("macos-for-v"), /checkout@[0-9a-f]{40} # v\S+\n {8}with:\n {10}persist-credentials: false\n/);
  assert.match(
    job("build"),
    /\n {4}needs: \[version, macos-for-v\]\n {4}if: needs\.version\.outputs\.has-changesets == 'false'\n/,
  );
  assert.doesNotMatch(job("build"), /macos-for-v\.(result|outputs)/);
});
