import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { MAX_ATTEMPTS } from "./ci-green.mjs";
import { decideStandalone, LATE_SMOKE, lateSmokeTitle } from "./standalone-retry.mjs";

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
const COMMIT = "c".repeat(40);
const routes =
  ({ jobs, runs = [run], notes = cut, tagJobs = [tagJob], releases = RELEASES, lateRuns = [], tags = {} }) =>
  (path) => {
    if (path.includes("/annotations")) return notes;
    if (path.includes("/workflows/release-smoke-macos.yml/runs?")) return { workflow_runs: lateRuns };
    if (path.includes("/git/ref/tags/"))
      return { object: tags[path.split("/git/ref/tags/")[1]] ?? { type: "commit", sha: COMMIT } };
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

test("the release's own macOS smoke is dispatched, not rerun; its Linux smoke and other jobs are neither", () => {
  const release = { path: ".github/workflows/release.yml", event: "push" };
  const macos = { ...smoke, name: "smoke (macos-latest)" };
  assert.deepEqual(decide(macos, release), {
    dispatch: { runId: 1, sha: COMMIT },
    why: `its macOS smoke runs outside the release concurrency group, on ${COMMIT}`,
  });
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

// #1142: a rerun of failed jobs stays in its run, so a release run's macOS smoke run again there
// holds release.yml's concurrency group, release-refs/heads/main, while it waits for a runner.
const macos = { ...smoke, name: "smoke (macos-latest)" };
const decideMacos = (options = {}, changes = {}) =>
  decideStandalone({
    repo,
    run: { ...releaseRun, ...changes },
    attempt: 1,
    api: routes({ jobs: [macos], ...options }),
  });

test("a release run whose only cut is its macOS smoke is never rerun: the smoke is dispatched outside its group", () => {
  for (const changes of [{}, { run_attempt: 2 }, { conclusion: "cancelled" }]) {
    const attempt = changes.run_attempt ?? 1;
    const api = routes({ jobs: [macos], runs: [dispatch(11)] });
    const result = decideStandalone({ repo, run: { ...releaseRun, ...changes }, attempt, api });
    assert.equal(result.rerun, undefined, JSON.stringify(changes));
    assert.deepEqual(result.dispatch, { runId: releaseRun.id, sha: COMMIT }, JSON.stringify(changes));
  }
  // Every tag the run's tag job created names the version commit; a release run that created no
  // tag, or tags on different commits, dispatches nothing and says why.
  assert.match(decideMacos({ tagJobs: [] }).skip, /cannot tell which commit this run released \(tags none/);
  const tags = { "turno-browser@1.2.3": { type: "commit", sha: "d".repeat(40) } };
  assert.match(decideMacos({ tags }).skip, /cannot tell which commit/);
  const annotated = { "turno-browser@1.2.3": { type: "tag", sha: COMMIT } };
  assert.match(decideMacos({ tags: annotated }).skip, /turno-browser@1\.2\.3 \(not a commit\)/);
});

test("the macOS smoke of a release run is dispatched once", () => {
  const late = (id, fields = {}) => ({
    id,
    path: LATE_SMOKE,
    display_title: lateSmokeTitle(releaseRun.id),
    html_url: `https://example.test/${id}`,
    status: "queued",
    ...fields,
  });
  assert.deepEqual(decideMacos({ lateRuns: [late(20), late(21, { status: "completed", conclusion: "success" })] }), {
    skip: "macOS smoke run 21 (https://example.test/21, ended success) already smokes this run's tarballs",
  });
  // Another release run's dispatch, or another workflow's run with the same title, does not count.
  const others = [late(22, { display_title: lateSmokeTitle(99) }), late(23, { path: ".github/workflows/x.yml" })];
  assert.ok(decideMacos({ lateRuns: others }).dispatch);
});

test("the dispatched macOS smoke reruns in its own run when it gets no runner", () => {
  const lateRun = { ...run, id: 30, event: "workflow_dispatch", path: LATE_SMOKE };
  const api = routes({ jobs: [macos] });
  assert.deepEqual(decideStandalone({ repo, run: lateRun, attempt: 1, api }), {
    rerun: [macos.name],
    why: "nothing it runs again uploads to a release",
  });
});

test("a release run cancelled before its tag job: no tags, so no dispatch and no rerun of its smoke", () => {
  // Cancelled (by hand, or replaced in its group) with publish and tag never run: the only cut left
  // is the macOS smoke, and the run published nothing.
  const jobs = [
    macos,
    { id: 50, name: "publish to npm", conclusion: "skipped", steps: [] },
    { id: 51, name: "git tags and releases", conclusion: "skipped", steps: [] },
  ];
  const cancelled = { ...releaseRun, conclusion: "cancelled" };
  for (const tagJobs of [[], [{ ...tagJob, conclusion: "cancelled" }], [{ ...tagJob, conclusion: "skipped" }]]) {
    const result = decideStandalone({ repo, run: cancelled, attempt: 1, api: routes({ jobs, tagJobs }) });
    assert.equal(result.dispatch, undefined, JSON.stringify(tagJobs));
    assert.equal(result.rerun, undefined, JSON.stringify(tagJobs));
    assert.match(result.skip, /cannot tell which commit this run released \(tags none/);
  }
});

test("the dispatched macOS smoke reruns at most twice: three attempts in all", () => {
  const lateRun = { ...run, id: 30, event: "workflow_dispatch", path: LATE_SMOKE };
  const decideAt = (attempt) =>
    decideStandalone({ repo, run: { ...lateRun, run_attempt: attempt }, attempt, api: routes({ jobs: [macos] }) });
  assert.equal(MAX_ATTEMPTS, 3);
  assert.deepEqual(decideAt(1).rerun, [macos.name]);
  assert.deepEqual(decideAt(2).rerun, [macos.name]);
  assert.deepEqual(decideAt(3), { skip: "the last attempt ended" });
  // A rerun of the late run never dispatches another one.
  for (const attempt of [1, 2, 3]) assert.equal(decideAt(attempt).dispatch, undefined);
  // ci-retry.yml starts the script for an attempt below MAX_ATTEMPTS only.
  const retry = parse(readFileSync(new URL("../.github/workflows/ci-retry.yml", import.meta.url), "utf8"));
  assert.ok(retry.jobs["standalone-retry"].if.endsWith(`github.event.workflow_run.run_attempt < ${MAX_ATTEMPTS}`));
});

test("ci-retry reads the dispatched macOS smoke's runs, by the names its workflow gives", () => {
  const read = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
  const late = read("release-smoke-macos.yml");
  const retry = read("ci-retry.yml");
  assert.ok(retry.on.workflow_run.workflows.includes(late.name));
  assert.ok(retry.jobs["standalone-retry"].if.includes(`github.event.workflow_run.name == '${late.name}'`));
  assert.equal(late["run-name"], lateSmokeTitle("${{ inputs.run-id }}"));
  assert.equal(late.jobs["smoke-macos"].name, macos.name);
});

test("a dispatch runs on the tag of its version, a prerelease one included", () => {
  const workflow = parse(readFileSync(new URL("../.github/workflows/standalone.yml", import.meta.url), "utf8"));
  const step = workflow.jobs.build.steps.find((each) => each.name === "Dispatched on the tag turno-browser@<version>");
  assert.equal(step.if, "github.event_name == 'workflow_dispatch'");
  // As the runner runs a step: bash -e, with no pipefail.
  const run = (version, ref = `refs/tags/turno-browser@${version}`) =>
    spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", step.run], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, VERSION: version, REF: ref },
    });
  for (const version of ["0.22.0", "1.2.0-next.0", "1.2.0-rc.1", "2.0.0-beta-2.x"])
    assert.equal(run(version).status, 0, `${version}: ${run(version).stdout}`);
  for (const version of ["1.2", "v1.2.0", "1.2.0-", "1.2.0-next..0", "1.2.0+build.1", "1.2.0-next.0 ", "", "1.2.0;x"])
    assert.match(run(version).stdout, /version must be x\.y\.z or x\.y\.z-<prerelease>/, JSON.stringify(version));
  assert.match(
    run("1.2.0-next.0", "refs/heads/main").stdout,
    /dispatch this workflow on the tag turno-browser@1\.2\.0-next\.0/,
  );
  assert.match(run("1.2.0-next.0", "refs/tags/turno-browser@1.2.0").stdout, /not refs\/tags\/turno-browser@1\.2\.0$/m);
});
