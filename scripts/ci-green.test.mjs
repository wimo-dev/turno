import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { look, NotGreen, needsProblems, PASSED_JOB, waitForGreen } from "./ci-green.mjs";
import { releaseOptions } from "./ci-green.mjs";

const repo = "owner/repo";
const sha = "a".repeat(40);

/** A fake API over a list of runs and the jobs of each run's attempt. */
function fakeApi(runs, jobsOf = () => [[{ name: PASSED_JOB, conclusion: "success" }]]) {
  return (path) => {
    if (path.endsWith("/workflows/ci.yml")) return { id: 7, path: ".github/workflows/ci.yml" };
    if (path.includes("/runs?")) return { workflow_runs: runs() };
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
  return (path) => {
    if (path.endsWith("/workflows/ci.yml")) return { id: 7, path: ".github/workflows/ci.yml" };
    if (path.includes("/runs?")) return { workflow_runs: [run({ conclusion: "failure", ...fields })] };
    const annotations = /check-runs\/(\d+)\/annotations/.exec(path);
    if (annotations) return notes[annotations[1]] ?? [];
    return [{ jobs }];
  };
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

// Jobs that run only for a pull request or a merge group, and so are skipped on a push. Every
// other job of ci.yml must be one the ci passed job needs, or the release would not wait for it.
const PULL_REQUEST_ONLY = ["macos-scope", "check", "check-macos", "pull-request"];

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
    if (PULL_REQUEST_ONLY.includes(id)) {
      const when = /^ {4}if: (.*)$/m.exec(block(id))?.[1] ?? "";
      assert.match(when, /github\.event_name == 'pull_request'/, `${id} runs only on a pull request`);
      assert.doesNotMatch(when, /'push'|github\.event_name != /, `${id} runs only on a pull request, never on a push`);
      assert.ok(!needs.includes(id), `${id} runs only on a pull request, so ci-passed must not need it`);
    } else assert.ok(needs.includes(id), `ci-passed does not need the job "${id}": add it to its needs`);
  }
});

test("ci.yml: every split of the browser suite runs each part exactly once", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  // The matrices' JSON literals, the push one and the pull request one of each job.
  const lists = [...yml.matchAll(/'(\[\s*\{[^']*\])'/g)].map((m) => JSON.parse(m[1]));
  assert.ok(lists.length >= 4, "the browser and windows jobs each list a push and a pull request matrix");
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
