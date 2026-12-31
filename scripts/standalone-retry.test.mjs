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
const cut = [{ message: "The job was not acquired by Runner of type hosted even after multiple attempts" }];
const apiFor =
  (job, runs = [run]) =>
  (path) =>
    path.includes("/annotations")
      ? cut
      : path.includes("/workflows/standalone.yml/runs?")
        ? { workflow_runs: runs }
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
      : path.includes("/workflows/standalone.yml/runs?")
        ? { workflow_runs: [run] }
        : [{ jobs: [smoke] }, { jobs: [other, { name: "upload to the release", conclusion: "skipped" }] }];
  assert.deepEqual(decideStandalone({ repo, run, attempt: 1, api }), { rerun: [smoke.name, other.name] });
});

test("the build cut for want of a runner reruns, in standalone.yml and under release.yml's caller", () => {
  const build = { ...smoke, name: "standalone build" };
  assert.deepEqual(decide(build), { rerun: [build.name] });
  const called = { ...build, name: "standalone executables / standalone build" };
  assert.deepEqual(decide(called, { path: ".github/workflows/release.yml", event: "push" }), {
    rerun: [called.name],
  });
});

test("the release's own macOS smoke reruns; its Linux smoke and other jobs do not", () => {
  const release = { path: ".github/workflows/release.yml", event: "push" };
  const macos = { ...smoke, name: "smoke (macos-latest)" };
  assert.deepEqual(decide(macos, release), { rerun: [macos.name] });
  for (const name of ["smoke (ubuntu-latest)", "publish to npm", "standalone executables / upload to the release"])
    assert.ok(decide({ ...smoke, name }, release).skip, name);
});

test("a newer dispatch of the same tag: no rerun beside it", () => {
  const dispatched = { ...run, head_branch: "turno-browser@1.2.3" };
  const build = { ...smoke, name: "standalone build" };
  const api = apiFor(build, [dispatched, { ...dispatched, id: 2 }]);
  assert.ok(decideStandalone({ repo, run: dispatched, attempt: 1, api }).skip);
  const otherTag = apiFor(build, [dispatched, { ...dispatched, id: 2, head_branch: "turno-browser@1.2.4" }]);
  assert.deepEqual(decideStandalone({ repo, run: dispatched, attempt: 1, api: otherTag }), { rerun: [build.name] });
});

test("the release's no runner cuts of the 0.31.1 release rerun, all together", () => {
  // Release run of 0.31.1: its macOS smoke and the standalone build both got no runner.
  const jobs = [
    { ...smoke, id: 1, name: "smoke (macos-latest)" },
    { ...smoke, id: 2, name: "standalone executables / standalone build" },
    { id: 3, name: "standalone executables / smoke (darwin-arm64)", conclusion: "skipped", steps: [] },
  ];
  const api = (path) => (path.includes("/annotations") ? cut : [{ jobs }]);
  const release = { ...run, path: ".github/workflows/release.yml", event: "push" };
  assert.deepEqual(decideStandalone({ repo, run: release, attempt: 1, api }), {
    rerun: ["smoke (macos-latest)", "standalone executables / standalone build"],
  });
});
