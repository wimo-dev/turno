import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_ATTEMPTS } from "./ci-green.mjs";
import { decideStandalone } from "./standalone-retry.mjs";

const repo = "example/project";
const run = {
  id: 1,
  run_attempt: 1,
  status: "completed",
  conclusion: "failure",
  event: "workflow_dispatch",
  head_branch: "main",
  head_repository: { full_name: repo },
  path: ".github/workflows/standalone.yml",
};
const smoke = { id: 42, name: "smoke (darwin-arm64)", conclusion: "cancelled", steps: [] };
const apiFor = (job) => (path) =>
  path.includes("/annotations")
    ? [{ message: "The job was not acquired by Runner of type hosted even after multiple attempts" }]
    : [{ jobs: [job] }];
const decide = (job, changes = {}) =>
  decideStandalone({ repo, run: { ...run, ...changes }, attempt: 1, api: apiFor(job) });

test("cancelled with no steps reruns", () => assert.deepEqual(decide(smoke), { rerun: [smoke.name] }));
test("failed with steps does not", () => assert.ok(decide({ ...smoke, conclusion: "failure", steps: [{}] }).skip));
test("cancelled with steps does not", () => assert.ok(decide({ ...smoke, steps: [{}] }).skip));
test("stops at MAX_ATTEMPTS", () =>
  assert.ok(
    decideStandalone({ repo, run: { ...run, run_attempt: MAX_ATTEMPTS }, attempt: MAX_ATTEMPTS, api: apiFor(smoke) })
      .skip,
  ));

test("release smoke jobs use the caller's name", () => {
  const job = { ...smoke, name: "standalone executables / smoke (darwin-arm64)" };
  assert.deepEqual(decide(job, { path: ".github/workflows/release.yml" }), { rerun: [job.name] });
});

test("requires the runner annotation", () => {
  const api = (path) => (path.includes("/annotations") ? [] : [{ jobs: [smoke] }]);
  assert.ok(decideStandalone({ repo, run, attempt: 1, api }).skip);
});

test("a failed job beside the cut smoke: no rerun", () => {
  const api = (path) =>
    path.includes("/annotations")
      ? [{ message: "The job was not acquired by Runner of type hosted even after multiple attempts" }]
      : [{ jobs: [smoke] }, { jobs: [{ id: 43, name: "ci passed", conclusion: "failure", steps: [{}] }] }];
  assert.ok(decideStandalone({ repo, run, attempt: 1, api }).skip);
});

test("only cut smokes: rerun", () => {
  const other = { ...smoke, id: 44, name: "smoke (linux-x64)" };
  const api = (path) =>
    path.includes("/annotations")
      ? [{ message: "The job was not acquired by Runner of type hosted even after multiple attempts" }]
      : [{ jobs: [smoke] }, { jobs: [other, { name: "upload to the release", conclusion: "skipped" }] }];
  assert.deepEqual(decideStandalone({ repo, run, attempt: 1, api }), { rerun: [smoke.name, other.name] });
});
