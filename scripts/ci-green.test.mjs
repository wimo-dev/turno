import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attemptStart, look, MACOS_JOB, NotGreen, needsProblems, PASSED_JOB, waitForGreen } from "./ci-green.mjs";
import { releaseOptions } from "./ci-green.mjs";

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
/** A nightly run on main at `tip`, a commit that contains the version commit. */
const nightly = (fields) =>
  macRun({
    id: 101,
    event: "schedule",
    head_sha: tip,
    head_branch: "main",
    head_commit: { tree_id: "e".repeat(40) },
    ...fields,
  });
const macPassed = (conclusion = "success") => [{ id: 50, name: MACOS_JOB, conclusion, steps: [{ name: "check" }] }];

/**
 * Wraps an API with the macOS side: `runs` are the ci runs that are not pushes, `jobs` the jobs
 * of each one's attempt, `contains` the commits that contain the version commit, `notes` the
 * annotations of their jobs.
 */
function withMacos(base, { runs = () => [macRun()], jobs = () => macPassed(), contains = [tip], notes = {} } = {}) {
  return (path) => {
    if (path.includes("/git/commits/")) return { tree: { sha: tree } };
    const compare = /compare\/[0-9a-f]{40}\.\.\.([0-9a-f]{40})$/.exec(path);
    if (compare) return { status: contains.includes(compare[1]) ? "ahead" : "diverged" };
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

// Jobs that run only for a pull request or a merge group, and so are skipped on a push; and the
// macOS jobs, which run on the version pull request, the nightly and by hand, never on a push.
// Every other job of ci.yml must be one the ci passed job needs, or the release would not wait
// for it.
const PULL_REQUEST_ONLY = ["macos-scope", "check", "check-macos", "pull-request"];
const MACOS_ONLY = ["macos", "macos-passed"];

/**
 * Whether a job whose `if` is `when` runs on `event`, every context but the event name read as
 * empty and every needed job as passed: enough to tell the events a job runs on. No `if` runs.
 */
function runsOn(when, event) {
  const js = (when || "success()")
    .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replace(/'([^']*)'/g, (_, text) => JSON.stringify(text))
    .replace(/\b(always|success|cancelled|failure)\(\)/g, (_, f) => String(f === "always" || f === "success"))
    .replace(/\b(github|needs|inputs|vars)\.[\w.-]+/g, (path) =>
      JSON.stringify(path === "github.event_name" ? event : ""),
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
    if (MACOS_ONLY.includes(id)) {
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
  // The nightly and a run by hand run only macOS: no other job, and no ci passed, runs then.
  for (const id of ids) {
    const when = /^ {4}if: (.*)$/m.exec(block(id))?.[1] ?? "";
    for (const event of ["schedule", "workflow_dispatch"])
      assert.equal(runsOn(when, event), MACOS_ONLY.includes(id), `${id} on ${event}`);
  }
  // The version pull request runs the macos job, not the scoped check.
  assert.match(
    /^ {4}if: (.*)$/m.exec(block("check-macos"))?.[1] ?? "",
    / && !\(github\.head_ref == 'changeset-release\/main' && github\.event\.pull_request\.head\.repo\.full_name == github\.repository\) \}\}$/,
  );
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
  assert.match(block("macos"), /\n {6}CHECKOUT_REF: \$\{\{ github\.event\.pull_request\.head\.sha \}\}\n/);
  assert.match(
    yml,
    /- uses: actions\/checkout@[0-9a-f]{40} # v\S+\n {8}with:\n(?: {10}.*\n)*? {10}ref: \$\{\{ env\.CHECKOUT_REF \}\}\n/,
  );
  // Only this repository's version pull request, never a fork's branch of the same name.
  assert.equal(
    /^ {4}if: (.*)$/m.exec(block("macos"))?.[1],
    "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || (github.event_name == 'pull_request' && github.head_ref == 'changeset-release/main' && github.event.pull_request.head.repo.full_name == github.repository)",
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
  assert.ok(lists.length >= 5, "browser and windows list a push and a pull request matrix, macos one");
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

test("macOS: a green run on a commit with the version commit's tree passes", () => {
  const seen = lookWith({});
  assert.equal(seen.pass.id, 1);
  assert.deepEqual(seen.macos, {
    id: 100,
    attempt: 1,
    url: "https://example.test/macos",
    what: `on the tree of ${sha}`,
  });
  // A run by hand on such a commit counts too; a fork's pull request on the same tree does not.
  const byHand = lookWith({ runs: () => [macRun({ id: 102, event: "workflow_dispatch", head_branch: "x" })] });
  assert.equal(byHand.macos.id, 102);
  const fork = { runs: () => [macRun({ head_repository: { full_name: "fork/repo" } })] };
  assert.throws(() => lookWith(fork), /no ci run on the tree of a{40} ran macOS/);
  // Pull request runs are those of the version pull request's branch, even when the API's own
  // branch filter lets another one through.
  const api = fakeApi(() => [run()], undefined, { runs: () => [macRun({ head_branch: "feature" })] });
  const unfiltered = (path, paginate) => api(path.replace(/&branch=changeset[^&]*/, ""), paginate);
  assert.throws(() => look({ repo, sha, api: unfiltered, now: () => NOW }), /no ci run on the tree of a{40} ran/);
});

test("macOS: a green nightly within 24 hours on a commit that contains the version commit passes", () => {
  const seen = lookWith({ runs: () => [nightly({ run_started_at: hoursAgo(23) })] });
  assert.deepEqual(seen.macos, { id: 101, attempt: 1, url: "https://example.test/macos", what: "nightly" });
  // A run by hand on main is a nightly too.
  assert.equal(lookWith({ runs: () => [nightly({ id: 103, event: "workflow_dispatch" })] }).macos.id, 103);
  // When the run on the same tree failed, a green nightly is enough.
  const both = { runs: () => [macRun(), nightly()], jobs: (id) => macPassed(id === 100 ? "failure" : "success") };
  assert.equal(lookWith(both).macos.what, "nightly");
});

test("macOS: a nightly created more than 24 hours ago does not count, even run again since", () => {
  const old = { runs: () => [nightly({ run_started_at: hoursAgo(25), created_at: hoursAgo(25) })] };
  assert.throws(
    () => lookWith(old),
    /no nightly run created within 24 hours of this release attempt.s start contains it/,
  );
  // A re-run moves run_started_at to its own start, but keeps the parts of the first attempt.
  const rerun = { runs: () => [nightly({ run_attempt: 2, created_at: hoursAgo(30), run_started_at: hoursAgo(1) })] };
  assert.throws(
    () => lookWith(rerun),
    /no nightly run created within 24 hours of this release attempt.s start contains it/,
  );
  // Created 23 hours ago and run again an hour ago: it counts.
  const recent = { runs: () => [nightly({ run_attempt: 2, created_at: hoursAgo(23), run_started_at: hoursAgo(1) })] };
  assert.equal(lookWith(recent).macos.attempt, 2);
});

test("macOS: the 24 hours end at the start of the release's attempt, not at each look", () => {
  const since = NOW;
  const at = (minutes, created) =>
    look({
      repo,
      sha,
      api: fakeApi(() => [run()], undefined, { runs: () => [nightly({ created_at: created })] }),
      now: () => NOW + minutes * 60_000,
      since,
    });
  // Created 23.9 hours before the start: it still counts 45 minutes and 4 hours into the wait.
  assert.equal(at(45, hoursAgo(23.9)).macos.id, 101);
  assert.equal(at(240, hoursAgo(23.9)).macos.id, 101);
  assert.throws(() => at(0, hoursAgo(24.1)), /no nightly run created within 24 hours/);
  // A run created after the start (the one the release started, a nightly since) counts.
  assert.equal(at(45, new Date(NOW + 10 * 60_000).toISOString()).macos.id, 101);
});

test("release: the attempt's start, from GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT", () => {
  const api = (path) => {
    assert.equal(path, `repos/${repo}/actions/runs/42/attempts/2`);
    return { run_started_at: new Date(NOW).toISOString() };
  };
  assert.equal(attemptStart({ repo, env: { GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2" }, api }), NOW);
  assert.throws(() => attemptStart({ repo, env: { GITHUB_RUN_ID: "42" }, api }), /GITHUB_RUN_ATTEMPT must be set/);
  assert.throws(
    () => attemptStart({ repo, env: { GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1" }, api: () => ({}) }),
    /no start time/,
  );
});

test("macOS: a nightly on a commit that does not contain the version commit does not count", () => {
  assert.throws(() => lookWith({ runs: () => [nightly()], contains: [] }), /no nightly run created within 24 hours/);
  // Nor one on another branch.
  const elsewhere = { runs: () => [nightly({ event: "workflow_dispatch", head_branch: "feature" })] };
  assert.throws(() => lookWith(elsewhere), NotGreen);
});

test("macOS: a failed macos job fails at once, and a newer failure hides an older success", () => {
  assert.throws(() => lookWith({ jobs: () => macPassed("failure") }), /macos passed failure/);
  const runs = () => [macRun(), macRun({ id: 104, created_at: hoursAgo(1) })];
  const newerFailed = { runs, jobs: (id) => macPassed(id === 104 ? "failure" : "success") };
  assert.throws(() => lookWith(newerFailed), /example\.test\/macos \(attempt 1\): macos passed failure/);
  const nightlyFailed = { runs: () => [nightly()], jobs: () => macPassed("cancelled") };
  assert.throws(() => lookWith(nightlyFailed), /macOS nightly.*macos passed cancelled/);
});

test("macOS: no run that ran macOS fails at once, with what to do", () => {
  // The way out that always works: a run by hand on a branch at the version commit, by its tree.
  assert.throws(
    () => lookWith({ runs: () => [] }),
    /macOS has not passed for a{40}: .*git push origin a{40}:refs\/heads\/macos-a{12}, then gh workflow run ci\.yml --ref macos-a{12}/,
  );
  const byHandOnBranch = macRun({ id: 108, event: "workflow_dispatch", head_branch: "macos-aaaaaaaaaaaa" });
  assert.equal(lookWith({ runs: () => [byHandOnBranch] }).macos.id, 108);
  // A run on the same tree in which the macos job was skipped is not one.
  const skipped = { jobs: () => macPassed("skipped") };
  assert.throws(() => lookWith(skipped), /no ci run on the tree of a{40} ran macOS/);
  assert.throws(() => lookWith({ jobs: () => [] }), NotGreen);
});

test("macOS: a run still in progress, or a nightly whose jobs got no runner, is waited for", () => {
  assert.match(
    lookWith({ runs: () => [macRun({ status: "in_progress" })] }).wait,
    /macOS on the tree .* is in_progress/,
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
  assert.throws(() => lookWith(stale), /macOS nightly.*macos passed failure/);
  // The version pull request's run is not run again by ci-retry: there it is a failure.
  const cutPr = { ...cutNightly, runs: () => [macRun({ conclusion: "failure", updated_at: hoursAgo(0.1) })] };
  assert.throws(() => lookWith(cutPr), /macos passed failure/);
});

test("Linux or Windows failing on the version commit fails, even with macOS green", () => {
  const failed = (name) => [
    [
      { name, conclusion: "failure", steps: [{ name: "Browser suite" }] },
      { name: PASSED_JOB, conclusion: "failure", steps: [{ name: "check" }] },
    ],
  ];
  for (const name of ["browser (ubuntu-latest, node 22, 1/2)", "browser on windows (node 24, 1/2)"]) {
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
  assert.throws(() => lookWith({ runs: nightlies, jobs: cancelledNightly }), /macOS nightly.*ended cancelled/);
  // A run cancelled while queued (no part started) did not run macOS: the older green run counts.
  const queued = (id) =>
    id === 104 ? [part("cancelled", []), { ...macPassed()[0], conclusion: "skipped" }] : macPassed();
  assert.equal(lookWith({ runs, jobs: queued }).macos.id, 100);
  // A run whose macOS parts were all skipped did not run macOS: the older green run counts.
  const skipped = (id) =>
    id === 104 ? [part("skipped", []), { ...macPassed()[0], conclusion: "skipped" }] : macPassed();
  assert.equal(lookWith({ runs, jobs: skipped }).macos.id, 100);
});

/** The publish job's "macOS still passed" step of release.yml, as bash runs it. */
function publishRecheck() {
  const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const start = yml.indexOf("      - name: macOS still passed\n");
  assert.notEqual(start, -1);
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

test("release.yml: the publish job's recheck takes the macOS run only from ci-green's two sources", () => {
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
        ...runFields,
      },
      [`${api}/actions/runs/100/attempts/${attempt}/jobs?per_page=100`]: { jobs: macPassed() },
      [`${api}/git/commits/${sha}`]: { tree: { sha: tree } },
      [`${api}/compare/${sha}...${tip}`]: { status: "ahead" },
      ...more,
    };
    const env = { GH_TOKEN: "x", SHA: sha, RUN: "100", ATTEMPT: String(attempt) };
    const files = { "step.sh": publishRecheck() };
    return withFakeGh("bash", ["--noprofile", "--norc", "-eo", "pipefail", "$DIR/step.sh"], { answers, env, files });
  };
  assert.equal(recheck().out, `macOS run 100 tested the tree of ${sha}\n`);
  assert.equal(recheck({ event: "workflow_dispatch", head_branch: "macos-x" }).code, 0);
  const nightlyRun = {
    event: "schedule",
    head_branch: "main",
    head_sha: tip,
    head_commit: { tree_id: "e".repeat(40) },
  };
  assert.match(recheck(nightlyRun).out, /a nightly on main, contains a{40}/);
  assert.equal(recheck({ ...nightlyRun, event: "workflow_dispatch" }).code, 0);
  // V's tree from a push is not one of the sources; nor is a run from a fork.
  assert.equal(recheck({ event: "push", head_branch: "main" }).code, 1);
  assert.match(recheck({ head_repository: { full_name: "fork/repo" } }).out, /should be: .*owner\/repo 1 completed/);
  // Not containing V, not main, a failed gate, a newer attempt, another workflow: all refused.
  const diverged = { [`${api}/compare/${sha}...${tip}`]: { status: "diverged" } };
  assert.match(recheck(nightlyRun, diverged).out, /does not contain a{40} \(diverged\)/);
  assert.equal(recheck({ ...nightlyRun, head_branch: "feature" }).code, 1);
  // A pull request on V's tree counts only from the version pull request's branch.
  assert.equal(recheck({ head_branch: "feature" }).code, 1);
  const red = { [`${api}/actions/runs/100/attempts/1/jobs?per_page=100`]: { jobs: macPassed("failure") } };
  assert.match(recheck({}, red).out, /macos passed is 'failure', not success/);
  assert.match(recheck({ run_attempt: 2 }).out, /should be: \.github\/workflows\/ci\.yml owner\/repo 1 completed/);
  assert.equal(recheck({ path: ".github/workflows/other.yml" }).code, 1);
  // The tree is compared: the version pull request's run on another tree (merged behind main) is refused.
  const otherTree = { head_commit: { tree_id: "b".repeat(40) } };
  assert.match(recheck(otherTree).out, /has another tree than a{40} and is no nightly on main/);
  // Only a completed run, and the attempt the build job named, read from that attempt's jobs.
  assert.match(
    recheck({ status: "in_progress" }).out,
    /it is now: +\.github\/workflows\/ci\.yml owner\/repo 1 in_progress/,
  );
  assert.equal(recheck({}, {}, 2).code, 0);
});

/** The ci runs of `query` in the answers of a command-line test (ci.yml has id 7 there). */
const cliRuns = (query) => `repos/${repo}/actions/workflows/7/runs?${query}`;

/**
 * Runs `ci-green.mjs <args>` with FAKE_GH, as release.yml's attempt 1 of run 42, started 2 hours
 * ago by the real clock: V's push run `run()` green, no other run, plus `answers`.
 */
function runCli(args, { answers = {}, after = {}, env = {} } = {}) {
  const empty = { workflow_runs: [] };
  const base = {
    [`repos/${repo}/actions/workflows/ci.yml`]: { id: 7, path: ".github/workflows/ci.yml" },
    [`repos/${repo}/actions/runs/42/attempts/1`]: {
      run_started_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    },
    [`repos/${repo}/git/commits/${sha}`]: { tree: { sha: tree } },
    [cliRuns(`head_sha=${sha}&event=push&branch=main&per_page=100`)]: { workflow_runs: [run()] },
    [`repos/${repo}/actions/runs/1/attempts/1/jobs?per_page=100`]: {
      jobs: [{ name: PASSED_JOB, conclusion: "success" }],
    },
    [cliRuns("event=workflow_dispatch&per_page=100")]: empty,
    [cliRuns("event=pull_request&branch=changeset-release%2Fmain&per_page=100")]: empty,
    [cliRuns("event=schedule&branch=main&per_page=100")]: empty,
  };
  const script = new URL("./ci-green.mjs", import.meta.url).pathname;
  return withFakeGh(process.execPath, [script, ...args], {
    answers: { ...base, ...answers },
    after,
    env: { GITHUB_SHA: sha, GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", ...env },
  });
}

/**
 * A nightly created 25 hours ago by the real clock: 23 hours before the attempt runCli answers
 * started, so it counts only when the window is measured from that start, not from each look.
 */
const lateNightly = () => {
  const late = nightly({ created_at: new Date(Date.now() - 25 * 3_600_000).toISOString() });
  return {
    [cliRuns("event=schedule&branch=main&per_page=100")]: { workflow_runs: [late] },
    [`repos/${repo}/actions/runs/101/attempts/1/jobs?per_page=100`]: { jobs: macPassed() },
    [`repos/${repo}/compare/${sha}...${tip}`]: { status: "ahead" },
  };
};

test("release: the command measures the 24 hours from its attempt's start, and writes the runs it checked", () => {
  const r = runCli(["release", "--wait", "0"], { answers: lateNightly() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /macOS is green nightly: https:\/\/example\.test\/macos \(attempt 1\)/);
  assert.equal(r.output, "ci-run=1\nci-attempt=1\nmacos-run=101\nmacos-attempt=1\n");
});
