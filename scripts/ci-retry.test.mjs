import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_ATTEMPTS } from "./ci-green.mjs";
import { CANCEL_AFTER, decide, HEARTBEAT_MAX_AGE, LINUX_LABEL, readHeartbeat, sweep, sweepPlan } from "./ci-retry.mjs";
import { hb as beat, HEARTBEATS, IMPOSSIBLE_DAYS, UNKNOWN_STATES } from "./linux-runner-heartbeats.mjs";

const repo = "owner/repo";
const cut = { id: 5, name: "browser (macos-latest, node 22, 1/3)", conclusion: "cancelled", steps: [] };
const NO_RUNNER = { message: "The job was not acquired by Runner of type hosted even after multiple attempts" };

const sha = "a".repeat(40);

/**
 * A run of a push to main that failed, with the given jobs and annotations; main's tip is its
 * commit unless `tip` says otherwise. `releases` lists main's release runs and their jobs.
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
    if (path.includes("/workflows/release.yml/runs?")) {
      assert.match(path, /event=push&branch=main&status=in_progress/);
      return [{ workflow_runs: releases.filter(({ status }) => status === "in_progress") }];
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

const NOW = 1_800_000_000_000;
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const SWEPT = { message: "The run was canceled by @github-actions[bot]." };
/** A heartbeat `s` seconds old whose state is `state`, or has none when it is undefined. */
const stated = (s, state) => JSON.stringify({ ...JSON.parse(beat(s)), state });
const queued = (fields) => ({ id: 1, status: "queued", labels: [LINUX_LABEL], created_at: ago(16 * 60), ...fields });
const done = queued({ status: "completed", conclusion: "cancelled" });
const pr = { id: 7, event: "pull_request", head_branch: "fix", run_attempt: 1, head_repository: { full_name: repo } };
const main = { ...pr, event: "push", head_branch: "main" };
const bot = { run_attempt: 2, triggering_actor: { login: "github-actions[bot]" } };

test("sweep: tick one cancels a run stuck on the label, tick two runs a pull request's or main push's again", () => {
  const plan = ({ active = [], cancelled = [], note = SWEPT, notes = () => [note], newest = 7, matters = false }) =>
    sweepPlan({ repo, now: NOW, active, cancelled, notes, newest: () => newest, matters: () => matters });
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
    [{ ...pr, ...bot }, {}, /the bot started this attempt/],
    [{ ...main, ...bot }, {}, /the bot started this attempt/],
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

test("sweep: no API call while the box is up or long off; otherwise the cheap listing first, then the plan", () => {
  /** A fake gh: the runs the listing returns, then each run's jobs, notes and newest run. */
  const run = (heartbeat, { active = [], cancelled = [], jobs = [queued()], newest = 7, tip = "" } = {}) => {
    const paths = [];
    const calls = [];
    const api = (path) => {
      paths.push(path);
      if (path.includes("/jobs?")) {
        assert.match(path, /\/runs\/7\/jobs\?filter=latest&per_page=100$/);
        return [{ jobs }];
      }
      if (path.includes("/annotations?")) return [SWEPT];
      if (path.endsWith("&per_page=1")) return { workflow_runs: [{ id: newest }] };
      if (path.endsWith("/git/ref/heads/main")) return { object: { sha: tip } };
      if (path.includes("/release.yml/runs?")) return [{ workflow_runs: [] }];
      if (path.includes("status=cancelled"))
        return [{ workflow_runs: cancelled.filter((r) => path.includes(`event=${r.event}&`)) }];
      return [{ workflow_runs: path.includes("status=queued") ? active : [] }];
    };
    try {
      sweep({
        env: { GITHUB_REPOSITORY: repo, HEARTBEAT: heartbeat },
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
  // Tick one cancels, tick two reruns; a run cancelled over an hour ago is not looked at.
  const cancel = [["api", "--method", "POST", `repos/${repo}/actions/runs/7/cancel`]];
  assert.deepEqual(run(beat(CANCEL_AFTER + 1), { active: [pr] }).calls, cancel);
  for (const heartbeat of [...stopped, stated(7200, "idle"), stated(7200, undefined)])
    assert.deepEqual(run(heartbeat, { active: [pr] }).calls, cancel, heartbeat);
  const tick2 = run(beat(1200), { cancelled: [{ ...main, updated_at: ago(600) }], jobs: [done] });
  assert.deepEqual(tick2.calls, [["run", "rerun", "7", "--repo", repo]]);
  assert.ok(tick2.paths.includes(`repos/${repo}/actions/workflows/ci.yml/runs?event=push&branch=main&per_page=1`));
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
  // on GitHub's runners, never the label it clears; red when it fails; with no permission the retry
  // job lacks; and nothing in it depends on who started it or from where. The two actions are
  // pinned as the retry job pins them.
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
      "    if: (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')) && vars.LINUX_RUNNER_HEARTBEAT != ''",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 5",
      "    permissions:",
      "      actions: write # read ci's runs and jobs, cancel a stuck run and run a cancelled one again",
      "      checks: read # read the note that says this sweep cancelled a run",
      "      contents: read # check out the script, from main: a schedule's ref, or a dispatch on main",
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
      "",
    ].join("\n"),
  );
  const grants = (job) => [...job.matchAll(/^ {6}(\w[\w-]*): (read|write)/gm)].map((m) => `${m[1]}: ${m[2]}`);
  for (const grant of grants(sweep)) assert.ok(grants(retryJob).includes(grant), grant);
  // The retry job runs only on workflow_run: its condition says so first, then reads only that run.
  assert.equal(
    /\n {4}if: (.*)\n/.exec(retryJob)[1],
    "github.event_name == 'workflow_run' && github.event.workflow_run.name == 'ci' && (github.event.workflow_run.event == 'push' || " +
      "github.event.workflow_run.event == 'schedule' || github.event.workflow_run.event == 'workflow_dispatch') && " +
      `github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.run_attempt < ${MAX_ATTEMPTS}`,
  );
  assert.ok(
    ci.includes(` && '${LINUX_LABEL}' || 'ubuntu-latest' }}`),
    "ci.yml's route sends jobs to the sweep's label",
  );
});
