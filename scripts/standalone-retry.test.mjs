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
// A release run's tag job, and the releases it published while it ran (and one before it).
const tagJob = {
  name: "git tags and releases",
  conclusion: "success",
  started_at: "2026-01-01T10:00:00Z",
  completed_at: "2026-01-01T10:00:30Z",
};
const RELEASES = [
  { tag_name: "turno-cli@0.9.0", published_at: "2026-01-01T10:00:20Z" },
  { tag_name: "turno-browser@1.2.3", published_at: "2026-01-01T10:00:15Z" },
  { tag_name: "turno-browser-native-linux-x64@1.2.3", published_at: "2026-01-01T10:00:10Z" },
  { tag_name: "turno-browser@1.2.2", published_at: "2025-12-30T10:00:15Z" },
];
const dispatch = (id, tag = "turno-browser@1.2.3", fields = {}) => ({
  id,
  event: "workflow_dispatch",
  head_branch: tag,
  html_url: `https://github.com/${repo}/actions/runs/${id}`,
  status: "completed",
  conclusion: "success",
  ...fields,
});
/**
 * The API as the retry reads it: `jobs` for the attempt, `runs` for the standalone dispatches. Every
 * run comes back whatever the query's branch, so the retry's own check of the tag is what keeps a
 * dispatch of another version out.
 */
const routes =
  ({ jobs, runs = [run], notes = cut, tagJobs = [tagJob], releases = RELEASES }) =>
  (path) => {
    if (path.includes("/annotations")) return notes;
    if (path.includes("/workflows/standalone.yml/runs?")) return { workflow_runs: runs };
    if (path.includes("/jobs?filter=all")) return [{ jobs: [...jobs, ...tagJobs] }];
    if (path.includes("/releases?")) return releases;
    if (path.includes("/attempts/")) return [{ jobs }];
    throw new Error(`unexpected path ${path}`);
  };
const apiFor = (job, runs = [run]) => routes({ jobs: [job], runs });
const decide = (job, changes = {}) =>
  decideStandalone({ repo, run: { ...run, ...changes }, attempt: 1, api: apiFor(job) });
const rerun = (result) => result.rerun;

test("cancelled with no steps reruns", () => assert.deepEqual(rerun(decide(smoke)), [smoke.name]));
test("failed with steps does not", () => assert.ok(decide({ ...smoke, conclusion: "failure", steps: [{}] }).skip));
test("cancelled with steps does not", () => assert.ok(decide({ ...smoke, steps: [{}] }).skip));
test("stops at MAX_ATTEMPTS", () =>
  assert.ok(
    decideStandalone({ repo, run: { ...run, run_attempt: MAX_ATTEMPTS }, attempt: MAX_ATTEMPTS, api: apiFor(smoke) })
      .skip,
  ));

test("release smoke jobs use the caller's name", () => {
  const job = { ...smoke, name: "standalone executables / smoke (darwin-arm64)" };
  assert.deepEqual(rerun(decide(job, { path: ".github/workflows/release.yml" })), [job.name]);
});

test("requires the runner annotation", () => {
  const api = routes({ jobs: [smoke], notes: [] });
  assert.ok(decideStandalone({ repo, run, attempt: 1, api }).skip);
});

test("a failed job beside the cut smoke: no rerun", () => {
  const api = routes({ jobs: [smoke, { id: 43, name: "ci passed", conclusion: "failure", steps: [{}] }] });
  assert.ok(decideStandalone({ repo, run, attempt: 1, api }).skip);
});

test("only cut smokes: rerun", () => {
  const other = { ...smoke, id: 44, name: "smoke (linux-x64)" };
  const api = routes({ jobs: [smoke, other, { name: "upload to the release", conclusion: "skipped" }] });
  assert.deepEqual(rerun(decideStandalone({ repo, run, attempt: 1, api })), [smoke.name, other.name]);
});

test("the build cut for want of a runner reruns, in standalone.yml and under release.yml's caller", () => {
  const build = { ...smoke, name: "standalone build" };
  assert.deepEqual(rerun(decide(build)), [build.name]);
  const called = { ...build, name: "standalone executables / standalone build" };
  assert.deepEqual(rerun(decide(called, { path: ".github/workflows/release.yml", event: "push" })), [called.name]);
});

test("the release's own macOS smoke reruns; its Linux smoke and other jobs do not", () => {
  const release = { path: ".github/workflows/release.yml", event: "push" };
  const macos = { ...smoke, name: "smoke (macos-latest)" };
  assert.deepEqual(decide(macos, release), { rerun: [macos.name], why: "nothing it runs again uploads to a release" });
  for (const name of ["smoke (ubuntu-latest)", "publish to npm", "standalone executables / upload to the release"])
    assert.ok(decide({ ...smoke, name }, release).skip, name);
});

test("a newer dispatch of the same tag: no rerun beside it, and the log names it", () => {
  const dispatched = { ...run, head_branch: "turno-browser@1.2.3" };
  const build = { ...smoke, name: "standalone build" };
  const api = apiFor(build, [
    dispatched,
    dispatch(2, undefined, { html_url: "https://example.test/2", status: "queued" }),
  ]);
  assert.deepEqual(decideStandalone({ repo, run: dispatched, attempt: 1, api }), {
    skip: "standalone run 2 (https://example.test/2, queued), a newer dispatch of turno-browser@1.2.3, wins: no rerun here",
  });
  const otherTag = apiFor(build, [dispatched, dispatch(2, "turno-browser@1.2.4")]);
  assert.deepEqual(decideStandalone({ repo, run: dispatched, attempt: 1, api: otherTag }), {
    rerun: [build.name],
    why: "no newer dispatch of turno-browser@1.2.3: this run uploads",
  });
});

test("the release's no runner cuts of the 0.31.1 release rerun, all together", () => {
  // Release run of 0.31.1: its macOS smoke and the standalone build both got no runner.
  const jobs = [
    { ...smoke, id: 1, name: "smoke (macos-latest)" },
    { ...smoke, id: 2, name: "standalone executables / standalone build" },
    { id: 3, name: "standalone executables / smoke (darwin-arm64)", conclusion: "skipped", steps: [] },
  ];
  const release = { ...run, path: ".github/workflows/release.yml", event: "push" };
  assert.deepEqual(rerun(decideStandalone({ repo, run: release, attempt: 1, api: routes({ jobs }) })), [
    "smoke (macos-latest)",
    "standalone executables / standalone build",
  ]);
});

// #1176: a release run's standalone retry and a standalone dispatch of the same version both
// upload to its GitHub release with --clobber.
const releaseRun = { ...run, id: 10, path: ".github/workflows/release.yml", event: "push", head_branch: "main" };
const calledBuild = { ...smoke, name: "standalone executables / standalone build" };
const decideRelease = (options) =>
  decideStandalone({ repo, run: releaseRun, attempt: 1, api: routes({ jobs: [calledBuild], ...options }) });

test("a release run's standalone jobs with no dispatch of the version: they rerun, and the log says this run uploads", () =>
  assert.deepEqual(decideRelease({ runs: [dispatch(3, "turno-browser@1.2.2")] }), {
    rerun: [calledBuild.name],
    why: "no standalone dispatch of turno-browser@1.2.3: this run uploads",
  }));

test("a standalone dispatch of the version the release run released wins: no rerun, and the log names it", () => {
  const url = (id) => `https://github.com/${repo}/actions/runs/${id}`;
  const runs = [dispatch(11), dispatch(12, undefined, { conclusion: "failure" }), dispatch(13, "turno-browser@1.2.2")];
  assert.deepEqual(decideRelease({ runs }), {
    skip: `standalone run 12 (${url(12)}, ended failure), dispatched for turno-browser@1.2.3, wins: no rerun here`,
  });
  const running = [dispatch(11, undefined, { status: "in_progress", conclusion: null })];
  assert.deepEqual(decideRelease({ runs: running }), {
    skip: `standalone run 11 (${url(11)}, in_progress), dispatched for turno-browser@1.2.3, wins: no rerun here`,
  });
});

test("the version is the turno-browser release published while the run's tag job ran", () => {
  // Read from every attempt: a rerun of failed jobs keeps the first attempt's tag job.
  const rerunTag = { ...tagJob, started_at: "2026-01-02T10:00:00Z", completed_at: "2026-01-02T10:00:30Z" };
  const later = [{ tag_name: "turno-browser@1.3.0", published_at: "2026-01-02T10:00:15Z" }, ...RELEASES];
  assert.deepEqual(decideRelease({ tagJobs: [rerunTag], releases: later, runs: [dispatch(11)] }), {
    rerun: [calledBuild.name],
    why: "no standalone dispatch of turno-browser@1.3.0: this run uploads",
  });
});

test("no single turno-browser release in the tag job's window: no rerun, and the log says why", () => {
  assert.match(decideRelease({ tagJobs: [] }).skip, /cannot tell which turno-browser release.*found none/);
  assert.match(decideRelease({ tagJobs: [{ ...tagJob, conclusion: "failure" }] }).skip, /found none/);
  const two = [{ tag_name: "turno-browser@1.2.4", published_at: "2026-01-01T10:00:25Z" }, ...RELEASES];
  assert.match(decideRelease({ releases: two }).skip, /found turno-browser@1\.2\.4, turno-browser@1\.2\.3\)/);
});

test("a release run whose only cut is its macOS smoke reads no dispatch", () => {
  const macos = { ...smoke, name: "smoke (macos-latest)" };
  const api = routes({ jobs: [macos], runs: [dispatch(11)] });
  assert.deepEqual(rerun(decideStandalone({ repo, run: releaseRun, attempt: 1, api })), [macos.name]);
});
