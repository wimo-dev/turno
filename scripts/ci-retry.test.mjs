import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_ATTEMPTS } from "./ci-green.mjs";
import {
  CANCEL_AFTER,
  decide,
  VERSION_BRANCH,
  GATE_LABEL,
  HEARTBEAT_MAX_AGE,
  LINUX_LABEL,
  readHeartbeat,
  sweep,
  sweepPlan,
} from "./ci-retry.mjs";
import { hb as beat, HEARTBEATS, IMPOSSIBLE_DAYS, UNKNOWN_STATES } from "./linux-runner-heartbeats.mjs";

const repo = "owner/repo";
const cut = { id: 5, name: "browser (macos-latest, node 22, 1/3)", conclusion: "cancelled", steps: [] };
const NO_RUNNER = { message: "The job was not acquired by Runner of type hosted even after multiple attempts" };

const sha = "a".repeat(40);

/**
 * A run of a push to main that failed, with the given jobs and annotations; main's tip is its
 * commit unless `tip` says otherwise. `releases` lists main's release runs and their jobs.
 * `newest` is the id of the newest ci run of the run's branch, and `pulls` its open pull requests.
 */
function setup(
  fields = {},
  jobs = [cut],
  notes = { 5: [NO_RUNNER] },
  { tip = sha, releases = [], newest = 1, pulls = [] } = {},
) {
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
    if (path.includes("/workflows/release.yml/runs?")) {
      assert.match(path, /event=push&branch=main&status=in_progress/);
      return [{ workflow_runs: releases.filter(({ status }) => status === "in_progress") }];
    }
    if (path.includes("/workflows/ci.yml/runs?")) {
      assert.match(path, new RegExp(`event=${run.event}&branch=${encodeURIComponent(run.head_branch)}&per_page=1$`));
      return { workflow_runs: [{ id: newest }] };
    }
    if (path.includes("/pulls?")) {
      assert.match(path, new RegExp(`state=open&head=owner%3A${encodeURIComponent(run.head_branch)}&`));
      return [pulls];
    }
    const release = releases.find(({ id }) => path.includes(`/runs/${id}/attempts/1/jobs?`));
    if (release) return [{ jobs: release.jobs }];
    const annotations = /check-runs\/(\d+)\/annotations/.exec(path);
    return annotations ? (notes[annotations[1]] ?? []) : [{ jobs }];
  };
  return { repo, run, attempt: run.run_attempt, api };
}

test("retry: runs again the jobs main's tip, or a commit a release waits on, got no runner for", () => {
  assert.deepEqual(decide(setup()), { rerun: ["browser (macos-latest, node 22, 1/3)"] });
  assert.deepEqual(decide(setup({ run_attempt: 2 })), { rerun: ["browser (macos-latest, node 22, 1/3)"] });
  const older = { tip: "b".repeat(40) };
  const version = { head_commit: { message: "chore(release): version packages (#42)" } };
  const waitingJob = (target) => ({
    name: "check and pack",
    steps: [{ status: "in_progress", name: `Wait for CI build at ${target}` }],
  });
  const replaced = { id: 17, run_attempt: 1, head_sha: sha, status: "completed", conclusion: "cancelled" };
  const successor = { id: 18, run_attempt: 1, head_sha: older.tip, status: "in_progress" };
  const releasing = { ...older, releases: [replaced, { ...successor, jobs: [waitingJob(sha)] }] };
  assert.deepEqual(decide(setup(version, [cut], { 5: [NO_RUNNER] }, releasing)), {
    rerun: ["browser (macos-latest, node 22, 1/3)"],
  });
  assert.match(decide(setup({}, [cut], { 5: [NO_RUNNER] }, releasing)).skip, /a newer push/);
  // A newer push has its own run, and the release of this commit is over (or there is none).
  assert.match(
    decide(setup(version, [cut], { 5: [NO_RUNNER] }, { ...older, releases: [replaced] })).skip,
    /a newer push/,
  );
  const unrelated = { ...older, releases: [replaced, { ...successor, jobs: [waitingJob(older.tip)] }] };
  assert.match(decide(setup(version, [cut], { 5: [NO_RUNNER] }, unrelated)).skip, /a newer push/);
  const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.match(release, /id: ci\n {8}name: Wait for CI build at \$\{\{ steps\.commit\.outputs\.sha \}\}/);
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
  assert.match(decide(setup({ event: "workflow_dispatch", display_title: `ci linux for ${sha}` })).skip, /bisect/);
  assert.ok(decide(setup({ event: "schedule", run_attempt: 3 })).skip);
  assert.ok(
    decide(setup({ event: "schedule" }, [cut], { 5: [{ message: "Process completed with exit code 1." }] })).skip,
  );
});

test("retry: the usual cut, with the ci passed job that ran and failed with it", () => {
  const passed = { id: 9, name: "ci passed", conclusion: "failure", steps: [{ name: "check" }] };
  assert.deepEqual(decide(setup({}, [cut, passed])), { rerun: ["browser (macos-latest, node 22, 1/3)"] });
});

test("retry: a static failure in build prevents retrying a run with a runner cut", () => {
  const build = {
    id: 6,
    name: "build",
    conclusion: "failure",
    steps: [{ name: "Static Biome", conclusion: "failure" }],
  };
  const passed = { id: 9, name: "ci passed", conclusion: "failure", steps: [{ name: "check" }] };
  assert.deepEqual(decide(setup({}, [cut, build, passed], { 5: [NO_RUNNER], 6: [NO_RUNNER] })), {
    skip: "a job failed for another reason than a missing runner",
  });
});

test("retry: ci-retry.yml stops at the same attempt as the scripts", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci-retry.yml", import.meta.url), "utf8");
  assert.match(yml, new RegExp(`run_attempt < ${MAX_ATTEMPTS}\\n`));
});

test("retry: ci-retry.yml acts on a push's run, the nightly, a run by hand and the version pull request's run", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci-retry.yml", import.meta.url), "utf8");
  const when = /^ {4}if: (.*)$/m.exec(yml)?.[1] ?? "";
  for (const event of ["push", "schedule", "workflow_dispatch"])
    assert.match(when, new RegExp(`github\\.event\\.workflow_run\\.event == '${event}'`), event);
  assert.ok(
    when.includes(
      `(github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.head_branch == '${VERSION_BRANCH}' && github.event.workflow_run.head_repository.full_name == github.repository)`,
    ),
  );
});

const version = { id: 7, event: "pull_request", head_branch: VERSION_BRANCH };
const versionPull = { head: { repo: { full_name: repo }, sha } };

test("retry: the version pull request's newest run, at its head, is run again when a job got no runner", () => {
  // main has moved on: a version pull request's run does not need to be main's tip.
  const state = { tip: "b".repeat(40), newest: 7, pulls: [versionPull] };
  assert.deepEqual(decide(setup(version, [cut], { 5: [NO_RUNNER] }, state)), {
    rerun: ["browser (macos-latest, node 22, 1/3)"],
  });
});

test("retry: the version pull request's run is left alone on a test failure", () => {
  const failed = {
    id: 6,
    name: "check (macos-latest, node 24, scoped, 2/3)",
    conclusion: "failure",
    steps: [{ name: "test" }],
  };
  const state = { newest: 7, pulls: [versionPull] };
  const notes = { 6: [{ message: "Process completed with exit code 1." }] };
  assert.deepEqual(decide(setup(version, [failed], notes, state)), {
    skip: "a job failed for another reason than a missing runner",
  });
});

test("retry: a superseded run of the version pull request is left alone", () => {
  assert.deepEqual(decide(setup(version, [cut], { 5: [NO_RUNNER] }, { newest: 8, pulls: [versionPull] })), {
    skip: "a newer ci run of the version pull request has replaced it",
  });
  const moved = { head: { repo: { full_name: repo }, sha: "c".repeat(40) } };
  assert.deepEqual(decide(setup(version, [cut], { 5: [NO_RUNNER] }, { newest: 7, pulls: [moved] })), {
    skip: "no open version pull request has this commit at its head",
  });
});

test("retry: a fork's branch named like the version branch is left alone", () => {
  const fork = { ...version, head_repository: { full_name: "fork/repo" } };
  assert.deepEqual(decide(setup(fork, [cut], { 5: [NO_RUNNER] }, { newest: 7, pulls: [versionPull] })), {
    skip: "not a push to main, a nightly run on main, nor the version pull request's run",
  });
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

const NOW = 1_800_000_000_000;
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const SWEPT = { message: "The run was canceled by @github-actions[bot]." };
/** A heartbeat `s` seconds old whose state is `state`, or has none when it is undefined. */
const stated = (s, state) => JSON.stringify({ ...JSON.parse(beat(s)), state });
const queued = (fields) => ({ id: 1, status: "queued", labels: [LINUX_LABEL], created_at: ago(16 * 60), ...fields });
const done = queued({ status: "completed", conclusion: "cancelled" });
const pr = {
  id: 7,
  event: "pull_request",
  head_branch: "fix",
  head_sha: sha,
  run_attempt: 1,
  head_repository: { full_name: repo },
  updated_at: ago(600),
};
const main = { ...pr, event: "push", head_branch: "main" };
const bot = { run_attempt: 2, triggering_actor: { login: "github-actions[bot]" } };

test("sweep: tick one cancels a run stuck on the label, tick two runs a pull request's or main push's again", () => {
  const plan = ({
    active = [],
    cancelled = [],
    note = SWEPT,
    notes = () => [note],
    newest = 7,
    matters = false,
    recovered = false,
  }) =>
    sweepPlan({
      repo,
      now: NOW,
      active,
      cancelled,
      cancelLabels: [LINUX_LABEL],
      recoveryLabels: [LINUX_LABEL],
      notes,
      newest: () => newest,
      matters: () => matters,
      wasRecovered: () => recovered,
    });
  for (const run of [pr, main]) {
    assert.deepEqual(plan({ active: [{ run, jobs: [queued()] }] }), { cancel: [7], rerun: [], skipped: [] });
    assert.deepEqual(plan({ cancelled: [{ run, jobs: [done] }] }), { cancel: [], rerun: [7], skipped: [] });
  }
  // Cancel a job still queued, on the label, for 15 minutes or more; any event.
  for (const fields of [{ status: "in_progress" }, { labels: ["ubuntu-latest"] }, { created_at: ago(15 * 60 - 1) }])
    assert.deepEqual(plan({ active: [{ run: pr, jobs: [queued(fields)] }] }).cancel, [], JSON.stringify(fields));
  assert.deepEqual(plan({ active: [{ run: pr, jobs: [queued({ created_at: ago(15 * 60) })] }] }).cancel, [7]);
  assert.deepEqual(plan({ active: [{ run: { ...pr, event: "merge_group" }, jobs: [queued()] }] }).cancel, [7]);
  // A run listed twice is cancelled or run again once.
  const twice = (one) => [one, one];
  assert.deepEqual(plan({ active: twice({ run: pr, jobs: [queued()] }) }).cancel, [7]);
  assert.deepEqual(plan({ cancelled: twice({ run: pr, jobs: [done] }) }).rerun, [7]);
  // Run again once only, what the bot cancelled, this repository's pull request and main push runs,
  // and only the newest run of the branch: a rerun of an older one would cancel the newer one.
  // A main push run that is not the newest still runs again while it matters: a release waits on it.
  assert.deepEqual(plan({ cancelled: [{ run: main, jobs: [done] }], newest: 8, matters: true }).rerun, [7]);
  const sweptAt = (message) => ({ note: { message } });
  const skipped = [
    [{ ...pr, ...bot }, { recovered: true }, /the sweep already ran this run again/],
    [{ ...main, ...bot }, { recovered: true }, /the sweep already ran this run again/],
    [{ ...pr, event: "merge_group" }, {}, /only cancelled/],
    [{ ...main, head_branch: "feature" }, {}, /only cancelled/],
    [{ ...main, head_repository: { full_name: "someone/repo" } }, {}, /another repository/],
    [pr, { note: { message: "The run was canceled by @someone." } }, /notes: \["The run was canceled by @someone\."\]/],
    [pr, sweptAt("The run was canceled by @github-actions."), /not cancelled by this sweep/],
    [pr, sweptAt(`x ${SWEPT.message}`), /not cancelled by this sweep/],
    [pr, sweptAt(`${SWEPT.message} and more`), /not cancelled by this sweep/],
    [pr, { newest: 8 }, /a newer ci run/],
    [pr, { newest: 8, matters: true }, /a newer ci run/],
    [main, { newest: 8 }, /a newer push to main has its own run/],
  ];
  for (const [run, options, why] of skipped) {
    const seen = plan({ cancelled: [{ run, jobs: [done] }], ...options });
    assert.deepEqual(seen.rerun, [], JSON.stringify(run));
    assert.match(seen.skipped[0].why, why);
  }
  // A person's rerun that the sweep then cancelled still gets its one rerun; a run with no job on
  // the label is none of the sweep's business, and goes unlogged.
  const person = { ...pr, run_attempt: 2, triggering_actor: { login: "someone" } };
  assert.deepEqual(plan({ cancelled: [{ run: person, jobs: [done] }] }).rerun, [7]);
  const other = plan({ cancelled: [{ run: pr, jobs: [{ ...done, labels: ["ubuntu-latest"] }] }] });
  assert.deepEqual(other, { cancel: [], rerun: [], skipped: [] });
  // The note counts only on a label job the sweep cancelled while queued: one that ran a step could
  // print it. A label job before it that was skipped, with no step and no note, is passed over.
  const byJob = (jobs) => plan({ cancelled: [{ run: pr, jobs }], notes: (job) => (job.id === 2 ? [SWEPT] : []) }).rerun;
  assert.deepEqual(byJob([{ ...done, id: 2, steps: [{ name: "Set up job" }] }]), []);
  const skippedJob = { ...done, conclusion: "skipped" };
  assert.deepEqual(byJob([skippedJob, { ...done, id: 2 }]), [7]);
});

test("sweep: reads the heartbeat with a strict UTC timestamp", () => {
  // The fixture has the exact shape the box writes: to the second, with a Z.
  assert.match(beat(5), /^\{"ts":"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z","state":"ready","free":6,"slots":6\}$/);
  assert.deepEqual(readHeartbeat(beat(HEARTBEAT_MAX_AGE), NOW), { up: true, age: HEARTBEAT_MAX_AGE });
  for (const [what, heartbeat, up] of HEARTBEATS) assert.equal(readHeartbeat(heartbeat, NOW).up, up, what);
  // An impossible day reads as no timestamp at all; so does a state outside the five while the ts
  // is fresh. Stale past CANCEL_AFTER, it keeps its age.
  for (const ts of IMPOSSIBLE_DAYS)
    assert.equal(readHeartbeat(JSON.stringify({ ts, state: "ready", free: 6 }), NOW).age, null, ts);
  assert.equal(CANCEL_AFTER, 780);
  for (const state of UNKNOWN_STATES) {
    assert.equal(readHeartbeat(stated(CANCEL_AFTER, state), NOW).age, null, String(state));
    assert.equal(readHeartbeat(stated(CANCEL_AFTER + 1, state), NOW).age, CANCEL_AFTER + 1, String(state));
  }
});

test("sweep: lists runs for an unavailable pool and recovers eligible attempts", () => {
  /** A fake gh: the runs the listing returns, then each run's jobs, notes and newest run. */
  const run = (
    heartbeat,
    {
      active = [],
      cancelled = [],
      jobs = [queued()],
      newest = 7,
      tip = "",
      history = [],
      gateRoute = "",
      pulls = [],
      releases = [],
    } = {},
  ) => {
    const paths = [];
    const calls = [];
    const api = (path) => {
      paths.push(path);
      const release = releases.find(({ id }) => path.includes(`/runs/${id}/attempts/1/jobs?`));
      if (release) return [{ jobs: release.jobs }];
      if (path.includes("/jobs?")) {
        assert.match(path, /\/runs\/7\/jobs\?filter=latest&per_page=100$/);
        return [{ jobs }];
      }
      const attempt = /\/actions\/runs\/7\/attempts\/(\d+)$/.exec(path);
      if (attempt) {
        assert.ok(history[Number(attempt[1]) - 1], path);
        return history[Number(attempt[1]) - 1];
      }
      if (path.includes("/annotations?")) return [SWEPT];
      if (path.includes("/pulls?")) {
        assert.match(path, /\/pulls\?state=open&head=owner%3Afix&per_page=100$/);
        return [pulls];
      }
      if (path.endsWith("&per_page=1")) return { workflow_runs: [{ id: newest }] };
      if (path.endsWith("/git/ref/heads/main")) return { object: { sha: tip } };
      if (path.includes("/release.yml/runs?")) return [{ workflow_runs: releases }];
      if (path.includes("status=cancelled"))
        return [{ workflow_runs: cancelled.filter((r) => path.includes(`event=${r.event}&`)) }];
      return [{ workflow_runs: path.includes("status=queued") ? active : [] }];
    };
    try {
      sweep({
        env: { GITHUB_REPOSITORY: repo, HEARTBEAT: heartbeat, LINUX_GATE_ROUTE: gateRoute },
        now: NOW,
        api,
        gh: (...a) => calls.push(a),
        log() {},
      });
    } catch (error) {
      return { paths, calls, error: error.message };
    }
    return { paths, calls };
  };
  for (const heartbeat of [beat(10), beat(10, "busy", 0), "", beat(25 * 3600 + 1)])
    assert.deepEqual(run(heartbeat, { active: [pr] }), { paths: [], calls: [] }, heartbeat);
  // Stale for a tick more (up to 25 h), draining or stuck: four listings, and nothing more when they
  // are empty. Stale by less: the cancelled runs only, since a short gap cancels nothing.
  const at = (s) => ago(s).replace(".000Z", "Z");
  const listing = [
    `repos/${repo}/actions/workflows/ci.yml/runs?status=queued&created=<=${at(900)}&per_page=100`,
    `repos/${repo}/actions/workflows/ci.yml/runs?status=in_progress&created=<=${at(900)}&per_page=100`,
    `repos/${repo}/actions/workflows/ci.yml/runs?status=cancelled&created=>=${at(86_400)}&event=pull_request&per_page=100`,
    `repos/${repo}/actions/workflows/ci.yml/runs?status=cancelled&created=>=${at(86_400)}&event=push&branch=main&per_page=100`,
  ];
  const stopped = [beat(10, "draining", 3), beat(10, "stuck", 3), beat(10, "stopping", 3)];
  for (const heartbeat of [beat(CANCEL_AFTER + 1), beat(25 * 3600), stated(7200, "idle"), ...stopped])
    assert.deepEqual(run(heartbeat), { paths: listing, calls: [] }, heartbeat);
  // An unknown state long off is off: no API call, as with any other state.
  for (const heartbeat of [stated(30 * 86_400, "idle"), stated(25 * 3600 + 1, undefined)])
    assert.deepEqual(run(heartbeat, { active: [pr] }), { paths: [], calls: [] }, heartbeat);
  for (const heartbeat of [beat(HEARTBEAT_MAX_AGE + 1), beat(780)])
    assert.deepEqual(run(heartbeat, { active: [pr] }), { paths: listing.slice(2), calls: [] }, heartbeat);
  // Tick one cancels, tick two reruns. Shared pool cancellations expire after an hour.
  const cancel = [["api", "--method", "POST", `repos/${repo}/actions/runs/7/cancel`]];
  assert.deepEqual(run(beat(CANCEL_AFTER + 1), { active: [pr] }).calls, cancel);
  for (const heartbeat of [...stopped, stated(7200, "idle"), stated(7200, undefined)])
    assert.deepEqual(run(heartbeat, { active: [pr] }).calls, cancel, heartbeat);
  const tick2 = run(beat(1200), { cancelled: [{ ...main, updated_at: ago(600) }], jobs: [done] });
  assert.deepEqual(tick2.calls, [["run", "rerun", "7", "--repo", repo]]);
  assert.ok(tick2.paths.includes(`repos/${repo}/actions/workflows/ci.yml/runs?event=push&branch=main&per_page=1`));
  // The normal retry started this main attempt. Only the final gate is still queued.
  const gate = queued({ name: "ci passed", labels: [GATE_LABEL] });
  const retry = { ...main, ...bot, updated_at: ago(600) };
  const gateHeartbeat = (age, state) =>
    JSON.stringify({ ...JSON.parse(beat(age)), gate_slots: 2, gate_free: 0, gate_busy: 0, gate_state: state });
  const gateDown = gateHeartbeat(5, "down");
  const gateReady = gateHeartbeat(5, "ready");
  const waiting = { active: [retry], jobs: [gate] };
  for (const state of ["ready", "busy"]) {
    assert.deepEqual(run(gateHeartbeat(HEARTBEAT_MAX_AGE, state), { ...waiting, gateRoute: "hosted" }).calls, []);
  }
  assert.deepEqual(run(gateReady, { ...waiting, gateRoute: "self-hosted" }).calls, []);
  assert.deepEqual(run(gateDown, { ...waiting, gateRoute: "self-hosted" }).calls, cancel);
  assert.deepEqual(run(gateDown, { ...waiting, jobs: [queued()], gateRoute: "hosted" }).calls, []);
  assert.deepEqual(
    run(gateHeartbeat(HEARTBEAT_MAX_AGE + 1, "ready"), { ...waiting, gateRoute: "hosted" }).calls,
    cancel,
  );
  assert.deepEqual(run(gateHeartbeat(HEARTBEAT_MAX_AGE, "ready"), { ...waiting, gateRoute: "self-hosted" }).calls, []);
  for (const heartbeat of [beat(5), beat(1200), "", gateHeartbeat(HEARTBEAT_MAX_AGE + 1, "ready")])
    assert.deepEqual(run(heartbeat, { ...waiting, gateRoute: "self-hosted" }).calls, cancel, heartbeat);
  const cancelledGate = { ...gate, status: "completed", conclusion: "cancelled" };
  const afterCut = { conclusion: "failure" };
  const afterSweep = { conclusion: "cancelled" };
  const recoverGate = (history, current = retry, gateRoute = "hosted") =>
    run(gateDown, { cancelled: [current], jobs: [cancelledGate], history, gateRoute });
  assert.deepEqual(recoverGate([afterCut], retry, "self-hosted").calls, []);
  const recover = [["run", "rerun", "7", "--repo", repo]];
  const second = recoverGate([afterCut]);
  assert.deepEqual(second.calls, recover);

  // The box is gone, so only the independent watcher can change its route.
  const heldRetry = { ...retry, updated_at: ago(3600) };
  const boxGone = { cancelled: [heldRetry], jobs: [cancelledGate], history: [afterCut] };
  assert.deepEqual(run("", { ...boxGone, gateRoute: "self-hosted" }).calls, []);
  assert.deepEqual(run("", { ...boxGone, gateRoute: "hosted" }).calls, recover);
  assert.deepEqual(run("", { ...boxGone, gateRoute: "hosted-hold" }).calls, recover);
  const bisect = { ...retry, event: "workflow_dispatch", display_title: `ci linux for ${sha}` };
  assert.deepEqual(run(gateDown, { active: [bisect], jobs: [gate], gateRoute: "hosted" }).calls, []);
  const versionHold = {
    ...boxGone,
    cancelled: [{ ...heldRetry, head_sha: sha, head_commit: { message: "chore(release): version packages" } }],
    newest: 8,
    tip: "b".repeat(40),
    gateRoute: "hosted",
  };
  const releaseWaitingOn = (target) => [
    {
      id: 17,
      run_attempt: 1,
      jobs: [{ name: "check and pack", steps: [{ name: `Wait for CI build at ${target}`, status: "in_progress" }] }],
    },
  ];
  assert.deepEqual(run("", { ...versionHold, releases: releaseWaitingOn(sha) }).calls, recover);
  assert.deepEqual(run("", { ...versionHold, releases: releaseWaitingOn(versionHold.tip) }).calls, []);
  assert.deepEqual(run(beat(4000), { ...boxGone, jobs: [done], gateRoute: "hosted" }).calls, []);
  const exhaustedHold = run("", {
    ...boxGone,
    cancelled: [{ ...heldRetry, run_attempt: MAX_ATTEMPTS + 1 }],
    gateRoute: "hosted",
  });
  assert.deepEqual(exhaustedHold.calls, []);
  assert.ok(!exhaustedHold.paths.some((path) => path.includes("/attempts/")));
  const heldPr = { ...pr, updated_at: ago(3600) };
  const prHold = { ...boxGone, cancelled: [heldPr], gateRoute: "hosted" };
  const open = { head: { sha, repo: { full_name: repo } } };
  assert.deepEqual(run("", { ...prHold, pulls: [open] }).calls, recover);
  assert.deepEqual(run("", prHold).calls, []);
  assert.deepEqual(run("", { ...prHold, pulls: [{ head: { ...open.head, sha: "new" } }] }).calls, []);
  assert.deepEqual(run("", { ...prHold, pulls: [open], newest: 8 }).calls, []);
  const report = execFileSync(process.execPath, ["scripts/ci-green.mjs", "needs"], {
    cwd: new URL("../", import.meta.url),
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: retry.event,
      NEEDS: JSON.stringify({
        build: { result: "success" },
        browser: { result: "success" },
        "turno-input": { result: "success" },
      }),
    },
  });
  assert.equal(report.trim(), "every job passed");
  // The gate pool may recover between sweeps. It can then take a rerun that is already cancelled.
  assert.deepEqual(
    run(gateReady, { cancelled: [retry], jobs: [cancelledGate], history: [afterCut], gateRoute: "self-hosted" }).calls,
    recover,
  );
  assert.ok(second.paths.includes(`repos/${repo}/actions/runs/7/attempts/1`));
  assert.deepEqual(recoverGate([afterSweep]).calls, []);
  const third = { ...retry, run_attempt: MAX_ATTEMPTS };
  assert.deepEqual(recoverGate([afterCut, { ...bot, ...afterCut }], third).calls, recover);
  assert.deepEqual(recoverGate([afterSweep, { ...bot, ...afterCut }], third).calls, []);
  const exhausted = recoverGate([], { ...retry, run_attempt: MAX_ATTEMPTS + 1 });
  assert.deepEqual(exhausted.calls, []);
  assert.ok(!exhausted.paths.some((path) => path.includes("/attempts/")));
  const late = run(beat(4000), { cancelled: [{ ...main, updated_at: ago(3600) }], jobs: [done] });
  assert.deepEqual(late, { paths: listing, calls: [] });
  // A pull request's branch goes into the query encoded; a main push that is no longer the newest
  // runs again while it is main's tip (or a release waits on it), and not otherwise.
  const odd = { ...pr, head_branch: "a&b+c#d", updated_at: ago(600) };
  const encoded = run(beat(1200), { cancelled: [odd], jobs: [done] });
  assert.deepEqual(encoded.calls, [["run", "rerun", "7", "--repo", repo]]);
  assert.ok(encoded.paths.some((path) => path.endsWith("runs?event=pull_request&branch=a%26b%2Bc%23d&per_page=1")));
  const version = { ...main, head_sha: "abc", updated_at: ago(600) };
  assert.deepEqual(run(beat(1200), { cancelled: [version], jobs: [done], newest: 8, tip: "abc" }).calls, [
    ["run", "rerun", "7", "--repo", repo],
  ]);
  assert.deepEqual(run(beat(1200), { cancelled: [version], jobs: [done], newest: 8, tip: "def" }).calls, []);
  // Set but unreadable (a state outside the five included), or over 60 s ahead: no cancel, the
  // reruns still, and the sweep fails with it.
  for (const heartbeat of [
    "now",
    beat(-61),
    beat(5).replace("Z", "z"),
    beat(5).replace('"slots":6', '"slots":1e999'),
    ...UNKNOWN_STATES.map((state) => stated(5, state)),
  ]) {
    const seen = run(heartbeat, { active: [pr] });
    assert.deepEqual(seen.paths, listing.slice(2), heartbeat);
    assert.deepEqual(seen.calls, [], heartbeat);
    assert.equal(
      seen.error,
      `LINUX_RUNNER_HEARTBEAT cannot be read, or is over 60 s ahead: ${JSON.stringify(heartbeat)}`,
    );
  }
  const held = run("now", { cancelled: [{ ...main, updated_at: ago(600) }], jobs: [done] });
  assert.deepEqual(held.calls, [["run", "rerun", "7", "--repo", repo]]);
  assert.match(held.error, /cannot be read/);
});

test("sweep: ci-retry.yml runs it on a schedule and on a dispatch, with the heartbeat, and ci.yml routes to its label", () => {
  const retry = readFileSync(new URL("../.github/workflows/ci-retry.yml", import.meta.url), "utf8");
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const sweep = retry.slice(retry.indexOf("\n  sweep:\n"));
  assert.match(retry, /\n {2}schedule:\n {4}- cron: "\*\/10 \* \* \* \*" # the sweep's /);
  // Cheap: the newest sweep cancels the one before it, and each has five minutes.
  assert.match(retry, /\n {2}workflow_dispatch:\n\n/, "a dispatch takes no inputs");
  assert.match(
    retry,
    /\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch' \}\}\n/,
  );
  // A schedule's ref is main, so it shares a group with a dispatch on main; a retry has its run's id.
  assert.match(retry, /\n {2}group: ci-retry-\$\{\{ github\.event\.workflow_run\.id \|\| github\.ref \}\}\n/);
  // Nothing at the workflow's top level reaches the jobs (no env, no defaults).
  assert.deepEqual(
    [...retry.matchAll(/^(\w[\w-]*):/gm)].map((m) => m[1]),
    ["name", "on", "permissions", "concurrency", "jobs"],
  );
  // The whole sweep job, to the end of the file. It runs on a schedule, or a dispatch on main (a
  // branch's dispatch would run the branch's script), and not at all while the variable is unset;
  // on GitHub's runners, never the label it clears; red when it fails. It also reads open pull
  // requests for held gates. The two actions are pinned as the retry job pins them.
  const retryJob = retry.slice(retry.indexOf("\n  retry:\n"), retry.indexOf("\n  sweep:\n"));
  const pin = (action) => {
    const found = new RegExp(`uses: (${action}@[0-9a-f]{40} # \\S+)\\n`).exec(retryJob);
    assert.ok(found, `the retry job pins ${action} to a commit, with its version in a comment`);
    return found[1];
  };
  assert.equal(
    sweep,
    [
      "",
      "  sweep:",
      "    name: move runs off a stale self-hosted Linux runner",
      "    # Nothing here reads who started the run: its steps use this workflow's own token either way.",
      "    if: (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')) && (vars.LINUX_RUNNER_HEARTBEAT != '' || vars.LINUX_GATE_ROUTE != '')",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 5",
      "    permissions:",
      "      actions: write # read ci's runs and jobs, cancel a stuck run and run a cancelled one again",
      "      checks: read # read the note that says this sweep cancelled a run",
      "      contents: read # check out the script, from main: a schedule's ref, or a dispatch on main",
      "      pull-requests: read # check that a held gate still belongs to an open pull request head",
      "    steps:",
      `      - uses: ${pin("step-security/harden-runner")}`,
      "        with:",
      "          egress-policy: block",
      "          allowed-endpoints: >",
      "            api.github.com:443",
      "            github.com:443",
      `      - uses: ${pin("actions/checkout")}`,
      "        with:",
      "          persist-credentials: false",
      "      - run: node scripts/ci-retry.mjs sweep",
      "        env:",
      "          GH_TOKEN: ${{ github.token }}",
      "          HEARTBEAT: ${{ vars.LINUX_RUNNER_HEARTBEAT }}",
      "          LINUX_GATE_ROUTE: ${{ vars.LINUX_GATE_ROUTE }}",
      "",
    ].join("\n"),
  );
  const grants = (job) => [...job.matchAll(/^ {6}(\w[\w-]*): (read|write)/gm)].map((m) => `${m[1]}: ${m[2]}`);
  assert.deepEqual(grants(sweep), [...new Set(grants(retryJob))]);
  // The retry job runs only on workflow_run: its condition says so first, then reads only that run.
  assert.equal(
    /\n {4}if: (.*)\n/.exec(retryJob)[1],
    "github.event_name == 'workflow_run' && github.event.workflow_run.name == 'ci' && (github.event.workflow_run.event == 'push' || " +
      "github.event.workflow_run.event == 'schedule' || github.event.workflow_run.event == 'workflow_dispatch' || " +
      `(github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.head_branch == '${VERSION_BRANCH}' && ` +
      "github.event.workflow_run.head_repository.full_name == github.repository)) && " +
      `github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.run_attempt < ${MAX_ATTEMPTS}`,
  );
  for (const label of [LINUX_LABEL, GATE_LABEL])
    assert.ok(ci.includes(` && '${label}' || 'ubuntu-latest' }}`), `ci.yml routes jobs to ${label}`);
});
