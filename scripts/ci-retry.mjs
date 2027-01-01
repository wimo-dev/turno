/**
 * ci-retry.yml: when a ci run on main failed only because GitHub gave some of its jobs no runner
 * (macOS runners run short, and GitHub cancels a job it could not place after 15 minutes to an
 * hour, with no step run), asks GitHub to run the failed jobs again, the ci passed or macos passed
 * job with them, up to MAX_ATTEMPTS attempts in all. The runs on main are a push's (Linux) and
 * the nightly's or one by hand (macOS and Windows). A push's run is retried only while it still
 * matters: the one of main's tip, or of a commit a release is waiting on (scripts/ci-green.mjs
 * waits for the new attempt); a newer push's run covers an older commit. A nightly run is always
 * retried: a release may take its macOS from it. The version pull request's run (Changesets'
 * branch, VERSION_BRANCH, in this repository) is retried like main's, while it is the newest ci run
 * of that branch and its commit is still the open pull request's head: the release waits for that
 * pull request. Any other failure is left as it is. main-watch still reports the cut attempt.
 *
 * `node scripts/ci-retry.mjs sweep`, on the watcher's dispatch or the schedule: if a pool cannot
 * take jobs, an eligible run queued on its label for STUCK_MINUTES or more is cancelled and a
 * later sweep reruns it. The main pool uses the heartbeat's main state. The gate pool uses
 * its own state and route, even while the main pool is taking jobs.
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ghApi, MAX_ATTEMPTS, NIGHTLY_EVENTS, runnerCuts } from "./ci-green.mjs";

/** Whether the run's commit is main's tip, or a release still waits for its isolated version push. */
function stillMatters({ repo, run, api }) {
  if (api(`repos/${repo}/git/ref/heads/main`).object?.sha === run.head_sha) return true;
  // Same title as the Changesets action in release.yml and ci's concurrency group.
  if (!run.head_commit?.message?.toLowerCase().startsWith("chore(release): version packages")) return false;
  const root = `repos/${repo}/actions`;
  const query = "event=push&branch=main&status=in_progress&per_page=100";
  const releases = api(`${root}/workflows/release.yml/runs?${query}`, true).flatMap((page) => page.workflow_runs);
  const gate = `Wait for CI build at ${run.head_sha}`;
  return releases.some((release) => {
    const jobs = api(`${root}/runs/${release.id}/attempts/${release.run_attempt}/jobs?per_page=100`, true).flatMap(
      (page) => page.jobs,
    );
    return jobs.some(
      (job) =>
        job.name === "check and pack" && job.steps?.some((step) => step.name === gate && step.status === "in_progress"),
    );
  });
}

const isLinuxDispatch = (run) => run.event === "workflow_dispatch" && run.display_title?.startsWith("ci linux for ");

/** The branch of the version pull request the Changesets action opens in release.yml. */
export const VERSION_BRANCH = "changeset-release/main";

/** The id of the newest ci run of the run's event and branch. */
function newestRun({ repo, run, api }) {
  const branch = encodeURIComponent(run.head_branch);
  return api(`repos/${repo}/actions/workflows/ci.yml/runs?event=${run.event}&branch=${branch}&per_page=1`)
    .workflow_runs[0]?.id;
}

/** Whether an open pull request from this repository has the run's commit at its head. */
function isOpenPullRequestHead({ repo, run, api }) {
  const head = encodeURIComponent(`${repo.split("/")[0]}:${run.head_branch}`);
  return api(`repos/${repo}/pulls?state=open&head=${head}&per_page=100`, true)
    .flat()
    .some((pull) => pull.head.repo?.full_name === repo && pull.head.sha === run.head_sha);
}

/** `{ rerun }` with the names of the jobs to run again, or `{ skip }` with the reason. */
export function decide({ repo, run, attempt, api }) {
  const ours = run.head_repository?.full_name === repo;
  const onMain = run.head_branch === "main" && ours;
  const versionPull = run.event === "pull_request" && run.head_branch === VERSION_BRANCH && ours;
  if (!versionPull && (!onMain || !(run.event === "push" || NIGHTLY_EVENTS.includes(run.event))))
    return { skip: "not a push to main, a nightly run on main, nor the version pull request's run" };
  if (isLinuxDispatch(run)) return { skip: "the Linux bisect driver owns dispatch attempts" };
  if (run.run_attempt !== attempt) return { skip: `the run is at attempt ${run.run_attempt} now, not ${attempt}` };
  if (run.status !== "completed" || run.conclusion !== "failure")
    return { skip: `the run is ${run.status}, ${run.conclusion ?? "no conclusion"}` };
  if (run.run_attempt >= MAX_ATTEMPTS) return { skip: `the run is at its last attempt, ${MAX_ATTEMPTS}` };
  const rerun = runnerCuts({ repo, run, api });
  if (!rerun.length) return { skip: "a job failed for another reason than a missing runner" };
  if (run.event === "push" && !stillMatters({ repo, run, api }))
    return { skip: "a newer push to main has its own run, and no release waits on this one" };
  if (versionPull && newestRun({ repo, run, api }) !== run.id)
    return { skip: "a newer ci run of the version pull request has replaced it" };
  if (versionPull && !isOpenPullRequestHead({ repo, run, api }))
    return { skip: "no open version pull request has this commit at its head" };
  return { rerun };
}

/** The devbox runner labels and the maximum heartbeat age while they take jobs. */
export const LINUX_LABEL = "turno-linux-self-hosted";
export const GATE_LABEL = "turno-linux-gate";
export const HEARTBEAT_MAX_AGE = 180;
export const STUCK_MINUTES = 15;
/** Ten minutes more, the time between sweeps: a heartbeat stale by less is a short gap, and cancels nothing. */
export const CANCEL_AFTER = HEARTBEAT_MAX_AGE + 600;
/** Shared pool recovery stops after 25 hours without a heartbeat. */
export const OFF_HOURS = 25;
const recentlyCancelled = (run, now) => now - Date.parse(run.updated_at) < 3_600_000;
/** The states the box writes: it takes jobs in the first two, and says it takes none in the rest. */
const STATES = ["ready", "busy", "stuck", "draining", "stopping"];
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * The heartbeat as the sweep reads it: `up` when the box takes jobs (one JSON object, with
 * nothing before its `{` and no number that is not finite, a strict UTC ts at most
 * HEARTBEAT_MAX_AGE seconds old and at most 60 ahead, a state of ready or busy), and `age` in
 * seconds, or null when it cannot be read: no real UTC timestamp, or a state outside the box's five
 * while the ts is CANCEL_AFTER seconds old or less (older, the box stopped writing whatever it wrote).
 * `free` does not count here: a busy box with no free slot still takes the jobs queued for it as
 * slots free up. When the heartbeat reports a gate state, gateUp records whether the gate pool
 * is healthy independently of the main state.
 */
export function readHeartbeat(heartbeat, now) {
  let beat;
  try {
    if (!heartbeat.startsWith("{")) throw new Error("not an object");
    beat = JSON.parse(heartbeat, (_, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("not finite");
      return value;
    });
  } catch {
    return { up: false, age: null };
  }
  const ms = ISO_UTC.test(beat?.ts ?? "") ? Date.parse(beat.ts) : Number.NaN;
  // Date.parse rolls an impossible day (the 31st of November, T24) over to the next; the box never writes one.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== beat.ts.slice(0, 19))
    return { up: false, age: null };
  const age = (now - ms) / 1000;
  const fresh = age >= -60 && age <= HEARTBEAT_MAX_AGE;
  return {
    up: fresh && ["ready", "busy"].includes(beat.state),
    age: STATES.includes(beat.state) || age > CANCEL_AFTER ? age : null,
    ...(["ready", "busy", "down"].includes(beat.gate_state) ? { gateUp: fresh && beat.gate_state !== "down" } : {}),
  };
}

/**
 * GitHub's note on the jobs of a run that ci-retry's own token cancelled. Unconfirmed until the
 * sweep's first real cancel: a person's cancel reads "The run was canceled by @<login>.", and the
 * token's login is github-actions[bot]. When it does not match, the sweep reruns nothing and logs
 * the note it saw.
 */
const SWEPT = /^The run was canceled by @github-actions\[bot\]\.$/;
const BOT = "github-actions[bot]";

/**
 * One sweep while the box is not up, from ci's queued or running runs (`active`) and
 * its recently cancelled ones (`cancelled`), each `{ run, jobs }` with its latest attempt's jobs.
 * `cancel`: every run with a job queued on either label for STUCK_MINUTES or more. `rerun`: every
 * pull request run of this repository, and every run of a push to main, whose latest attempt this
 * sweep cancelled (`notes(job)`: GitHub's note, on a label job that ran no step, names the bot),
 * once per run (`wasRecovered(run)` checks its attempt history). The sweep can recover a normal
 * retry, with one extra attempt beyond the normal retry limit.
 * A pull request run only while it is the newest ci run of its branch (`newest(run)`): a rerun of
 * an older one would cancel the newer one in its concurrency group. A main push can also be rerun
 * while it still matters (`matters(run)`: main's tip, or a release waits on its isolated push).
 * The rerun keeps its commit and reads the current Linux route, so the required checks can
 * report on GitHub's runners after the watcher sets the route to hosted.
 * A merge group's or a fork's run is only cancelled.
 * `skipped` says why for the rest.
 */
export function sweepPlan({
  repo,
  now,
  active,
  cancelled,
  notes,
  newest,
  matters,
  wasRecovered,
  isOpenPullRequestHead,
  cancelLabels,
  recoveryLabels,
  gateBlocked,
}) {
  const onLabel = (job, labels) => job.labels?.some((label) => labels.includes(label));
  const stuck = (job) =>
    onLabel(job, cancelLabels) && job.status === "queued" && now - Date.parse(job.created_at) >= STUCK_MINUTES * 60_000;
  const why = ({ run, jobs }, labels, recent) => {
    if (!(run.event === "pull_request" || (run.event === "push" && run.head_branch === "main")))
      return "a merge group's run, or a push to another branch, is only cancelled";
    if (run.head_repository?.full_name !== repo) return "another repository's run is only cancelled";
    if (run.run_attempt > MAX_ATTEMPTS) return "the run has reached the sweep's attempt limit";
    // Only GitHub writes on a job that ran no step: a step's ::notice:: cannot pose as the note.
    const queued = jobs.filter((job) => onLabel(job, labels) && job.conclusion === "cancelled" && !job.steps?.length);
    const seen = queued.flatMap((job) => notes(job).map((note) => note.message));
    if (!seen.some((message) => SWEPT.test(message ?? "")))
      return `not cancelled by this sweep, notes: ${JSON.stringify(seen)}`;
    if (gateBlocked && queued.some((job) => onLabel(job, [GATE_LABEL]))) return "the gate route still says self-hosted";
    if (newest(run) !== run.id && !(run.event === "push" && matters(run)))
      return run.event === "push"
        ? "a newer push to main has its own run, and no release waits on this one"
        : "a newer ci run of its branch has replaced it";
    if (!recent && run.event === "pull_request" && !isOpenPullRequestHead(run))
      return "no open pull request has this commit at its head";
    if (run.run_attempt > 1 && wasRecovered(run)) return "the sweep already ran this run again";
    return "";
  };
  const plan = { cancel: [], rerun: [], skipped: [] };
  // A run the listing returned twice (it can grow while it pages) is cancelled or run again once.
  const ids = new Set();
  for (const { run, jobs } of active) {
    if (isLinuxDispatch(run) || !jobs.some(stuck) || ids.has(run.id)) continue;
    ids.add(run.id);
    plan.cancel.push(run.id);
  }
  // Only gate cancellations can outlast the one-hour recovery window while they wait for the route.
  const heldLabels = recoveryLabels.includes(GATE_LABEL) ? [GATE_LABEL] : [];
  for (const one of cancelled) {
    const recent = recentlyCancelled(one.run, now);
    const labels = recent ? recoveryLabels : heldLabels;
    if (ids.has(one.run.id) || !one.jobs.some((job) => onLabel(job, labels))) continue;
    ids.add(one.run.id);
    const reason = why(one, labels, recent);
    if (reason) plan.skipped.push({ id: one.run.id, why: reason });
    else plan.rerun.push(one.run.id);
  }
  return plan;
}

/** The normal retry follows a failure. A bot rerun after a cancellation is sweep recovery. */
function wasRecovered({ repo, run, api }) {
  let next = run;
  for (let attempt = run.run_attempt - 1; attempt >= 1; attempt--) {
    const previous = api(`repos/${repo}/actions/runs/${run.id}/attempts/${attempt}`);
    if (previous.conclusion === "cancelled" && next.triggering_actor?.login === BOT) return true;
    next = previous;
  }
  return false;
}

/** `node scripts/ci-retry.mjs sweep`: query CI only when there is a pool to sweep. */
export function sweep({ env = process.env, now = Date.now(), api = ghApi, gh, log = console.log } = {}) {
  const { GITHUB_REPOSITORY: repo, HEARTBEAT: heartbeat = "" } = env;
  if (!repo) throw new Error("GITHUB_REPOSITORY must be set");
  const beat = readHeartbeat(heartbeat, now);
  const gateRoute = (env.LINUX_GATE_ROUTE ?? "").toLowerCase();
  const gateConfigured = gateRoute !== "" || beat.gateUp !== undefined;
  // A fresh ready or busy gate heartbeat wins over the route. Missing health also counts as down.
  const gateDown = gateConfigured && !beat.gateUp;
  const mainDown = Boolean(heartbeat) && !beat.up && !(beat.age > OFF_HOURS * 3600);
  if (!mainDown && !gateConfigured) return log("neither devbox pool needs a sweep");
  // The shared pool has a grace period for missed writes on a busy box. An unreadable or future
  // heartbeat also stops shared pool cancellations. These checks do not block gate recovery.
  const unreadable = mainDown && (beat.age === null || beat.age < -60);
  const gap = mainDown && beat.age > HEARTBEAT_MAX_AGE && beat.age <= CANCEL_AFTER;
  if (gap) log(`the heartbeat is ${beat.age} s old: no shared pool cancel before it is ${CANCEL_AFTER} s old`);
  const cancelLabels = [];
  const recoveryLabels = [];
  if (mainDown) {
    if (!unreadable && !gap) cancelLabels.push(LINUX_LABEL);
    recoveryLabels.push(LINUX_LABEL);
  }
  if (gateDown) cancelLabels.push(GATE_LABEL);
  if (gateConfigured) recoveryLabels.push(GATE_LABEL);
  // Limit cancellation discovery to runs from the last day. Only an enabled gate pool needs
  // older cancellations inspected, since a held gate may outlast the shared pool's hour.
  const iso = (ms) => new Date(now - ms).toISOString().replace(/\.\d+Z$/, "Z");
  const pages = (path, key) => api(`repos/${repo}/actions/${path}&per_page=100`, true).flatMap((page) => page[key]);
  const runs = (query) => pages(`workflows/ci.yml/runs?${query}`, "workflow_runs");
  const old = `created=<=${iso(STUCK_MINUTES * 60_000)}`;
  const active = cancelLabels.length ? [...runs(`status=queued&${old}`), ...runs(`status=in_progress&${old}`)] : [];
  const day = `status=cancelled&created=>=${iso(86_400_000)}`;
  const cancelled = [...runs(`${day}&event=pull_request`), ...runs(`${day}&event=push&branch=main`)].filter(
    (run) => gateConfigured || recentlyCancelled(run, now),
  );
  if (!active.length && !cancelled.length) log("nothing waits for the devbox runners");
  else {
    const withJobs = (run) => ({ run, jobs: pages(`runs/${run.id}/jobs?filter=latest`, "jobs") });
    const plan = sweepPlan({
      repo,
      now,
      active: active.map(withJobs),
      cancelled: cancelled.map(withJobs),
      cancelLabels,
      recoveryLabels,
      gateBlocked: gateDown && gateRoute === "self-hosted",
      notes: (job) => api(`repos/${repo}/check-runs/${job.id}/annotations?per_page=100`),
      newest: (run) => newestRun({ repo, run, api }),
      matters: (run) => stillMatters({ repo, run, api }),
      wasRecovered: (run) => wasRecovered({ repo, run, api }),
      isOpenPullRequestHead: (run) => isOpenPullRequestHead({ repo, run, api }),
    });
    // A push between newest() and the rerun can still be cancelled by it in the shared group.
    for (const id of plan.cancel) {
      gh("api", "--method", "POST", `repos/${repo}/actions/runs/${id}/cancel`);
      log(`ci run ${id}: cancelled after a job waited at least ${STUCK_MINUTES} minutes for a devbox runner`);
    }
    for (const id of plan.rerun) {
      gh("run", "rerun", String(id), "--repo", repo);
      log(
        `ci run ${id}: cancelled by this sweep; run again (on GitHub's runners only if the route no longer says self-hosted)`,
      );
    }
    for (const { id, why } of plan.skipped) log(`ci run ${id}: not run again, ${why}`);
  }
  // This run goes red on every sweep until the host writes a heartbeat the sweep can read.
  if (unreadable)
    throw new Error(`LINUX_RUNNER_HEARTBEAT cannot be read, or is over 60 s ahead: ${JSON.stringify(heartbeat)}`);
}

function main() {
  const { GITHUB_REPOSITORY: repo, RUN_ID: id, RUN_ATTEMPT: attempt } = process.env;
  if (!repo || !/^\d+$/.test(id ?? "") || !/^\d+$/.test(attempt ?? ""))
    throw new Error("GITHUB_REPOSITORY, RUN_ID and RUN_ATTEMPT must be set");
  const run = ghApi(`repos/${repo}/actions/runs/${id}`);
  const seen = decide({ repo, run, attempt: Number(attempt), api: ghApi });
  if (seen.skip) {
    console.log(`ci run ${run.html_url}: nothing to run again, ${seen.skip}`);
    return;
  }
  execFileSync("gh", ["api", "--method", "POST", `repos/${repo}/actions/runs/${id}/rerun-failed-jobs`], {
    stdio: "inherit",
  });
  console.log(`ci run ${run.html_url}: GitHub gave no runner to ${seen.rerun.join(", ")}; running them again`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "sweep") sweep({ gh: (...args) => execFileSync("gh", args, { stdio: "inherit" }) });
    else main();
  } catch (error) {
    console.error(`ci-retry: ${error.message}`);
    process.exit(1);
  }
}
