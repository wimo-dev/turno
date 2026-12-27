import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_ATTEMPTS } from "./ci-green.mjs";
import { decide } from "./ci-retry.mjs";

const repo = "owner/repo";
const cut = { id: 5, name: "browser (macos-latest, node 22, 1/3)", conclusion: "cancelled", steps: [] };
const NO_RUNNER = { message: "The job was not acquired by Runner of type hosted even after multiple attempts" };

const sha = "a".repeat(40);

/**
 * A run of a push to main that failed, with the given jobs and annotations; main's tip is its
 * commit unless `tip` says otherwise, and `releases` are the release runs of its commit.
 */
function setup(fields = {}, jobs = [cut], notes = { 5: [NO_RUNNER] }, { tip = sha, releases = [] } = {}) {
  const run = {
    id: 1,
    run_attempt: 1,
    head_sha: sha,
    event: "push",
    head_branch: "main",
    head_repository: { full_name: repo },
    status: "completed",
    conclusion: "failure",
    ...fields,
  };
  const api = (path) => {
    if (path.endsWith("/git/ref/heads/main")) return { object: { sha: tip } };
    if (path.includes("/workflows/release.yml/runs?")) return { workflow_runs: releases };
    const annotations = /check-runs\/(\d+)\/annotations/.exec(path);
    return annotations ? (notes[annotations[1]] ?? []) : [{ jobs }];
  };
  return { repo, run, attempt: run.run_attempt, api };
}

test("retry: runs again the jobs main's tip, or a commit a release waits on, got no runner for", () => {
  assert.deepEqual(decide(setup()), { rerun: ["browser (macos-latest, node 22, 1/3)"] });
  assert.deepEqual(decide(setup({ run_attempt: 2 })), { rerun: ["browser (macos-latest, node 22, 1/3)"] });
  const older = { tip: "b".repeat(40) };
  assert.deepEqual(decide(setup({}, [cut], { 5: [NO_RUNNER] }, { ...older, releases: [{ status: "in_progress" }] })), {
    rerun: ["browser (macos-latest, node 22, 1/3)"],
  });
  // A newer push has its own run, and the release of this commit is over (or there is none).
  assert.match(
    decide(setup({}, [cut], { 5: [NO_RUNNER] }, { ...older, releases: [{ status: "completed" }] })).skip,
    /a newer push/,
  );
  assert.match(decide(setup({}, [cut], { 5: [NO_RUNNER] }, older)).skip, /a newer push/);
});

test("retry: a nightly or by-hand macOS run on main is run again, even once main has moved", () => {
  const older = { tip: "b".repeat(40) };
  const passed = { id: 9, name: "macos passed", conclusion: "failure", steps: [{ name: "check" }] };
  for (const event of ["schedule", "workflow_dispatch"])
    assert.deepEqual(decide(setup({ event }, [cut, passed], { 5: [NO_RUNNER] }, older)), {
      rerun: ["browser (macos-latest, node 22, 1/3)"],
    });
  // Not off main, not at its last attempt, not for another failure.
  assert.ok(decide(setup({ event: "workflow_dispatch", head_branch: "feature" })).skip);
  assert.ok(decide(setup({ event: "schedule", run_attempt: 3 })).skip);
  assert.ok(
    decide(setup({ event: "schedule" }, [cut], { 5: [{ message: "Process completed with exit code 1." }] })).skip,
  );
});

test("retry: the usual cut, with the ci passed job that ran and failed with it", () => {
  const passed = { id: 9, name: "ci passed", conclusion: "failure", steps: [{ name: "check" }] };
  assert.deepEqual(decide(setup({}, [cut, passed])), { rerun: ["browser (macos-latest, node 22, 1/3)"] });
});

test("retry: ci-retry.yml stops at the same attempt as the scripts", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci-retry.yml", import.meta.url), "utf8");
  assert.match(yml, new RegExp(`run_attempt < ${MAX_ATTEMPTS}\\n`));
});

test("retry: ci-retry.yml acts on a push's run, the nightly and a run by hand", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci-retry.yml", import.meta.url), "utf8");
  const when = /^ {4}if: (.*)$/m.exec(yml)?.[1] ?? "";
  for (const event of ["push", "schedule", "workflow_dispatch"])
    assert.match(when, new RegExp(`github\\.event\\.workflow_run\\.event == '${event}'`), event);
});

test("retry: leaves the run alone at its last attempt, on any other failure and off main", () => {
  const skipped = [
    setup({ run_attempt: 3 }),
    setup({}, [cut], { 5: [{ message: "Process completed with exit code 1." }] }),
    setup({}, [cut, { id: 6, name: "windows", conclusion: "failure", steps: [{ name: "test" }] }]),
    setup({ conclusion: "cancelled" }),
    setup({ status: "in_progress", conclusion: null }),
    setup({ event: "pull_request" }),
    setup({ head_branch: "feature" }),
    setup({ head_repository: { full_name: "fork/repo" } }),
  ];
  for (const options of skipped) assert.ok(decide(options).skip, JSON.stringify(options.run));
  // Someone ran it again since the event: that newer attempt is not this one's to judge.
  assert.match(decide({ ...setup(), attempt: 0 }).skip, /attempt 1 now/);
});
