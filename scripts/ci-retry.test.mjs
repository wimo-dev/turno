import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "./ci-retry.mjs";

const repo = "owner/repo";
const cut = { id: 5, name: "check (macos-latest, node 22)", conclusion: "cancelled", steps: [] };
const NO_RUNNER = { message: "The job was not acquired by Runner of type hosted even after multiple attempts" };

/** A run of a push to main that failed, with the given jobs and annotations. */
function setup(fields = {}, jobs = [cut], notes = { 5: [NO_RUNNER] }) {
  const run = {
    id: 1,
    run_attempt: 1,
    event: "push",
    head_branch: "main",
    head_repository: { full_name: repo },
    status: "completed",
    conclusion: "failure",
    ...fields,
  };
  const api = (path) => {
    const annotations = /check-runs\/(\d+)\/annotations/.exec(path);
    return annotations ? (notes[annotations[1]] ?? []) : [{ jobs }];
  };
  return { repo, run, attempt: run.run_attempt, api };
}

test("retry: runs again the jobs a push to main got no runner for", () => {
  assert.deepEqual(decide(setup()), { rerun: ["check (macos-latest, node 22)"] });
  assert.deepEqual(decide(setup({ run_attempt: 2 })), { rerun: ["check (macos-latest, node 22)"] });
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
