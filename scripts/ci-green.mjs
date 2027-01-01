/**
 * Is ci green on this commit? Used three ways, so the list of what must pass lives only in ci.yml.
 *
 * `node scripts/ci-green.mjs needs`: the `ci passed` job of ci.yml. It reads its jobs' results
 * (`NEEDS`, the `needs` context as JSON). Only the helper and the native core can be skipped, and
 * only when build confirmed that the skipped one was out of scope on a pull request, and the
 * arm64 addon lane under the native core's output.
 *
 * `node scripts/ci-green.mjs release --wait <minutes> [--sha <commit>]`: release.yml, before the
 * npm approval. It finds the ci run of the push of the commit to main (`--sha`, the commit the
 * release packs, or else `GITHUB_SHA`; the newest run, whatever its result) and passes once the
 * `build` job of that run's current attempt has succeeded: install, build and type check on that
 * commit, the required check. The rest of the run is not waited for: the test suites, macOS and
 * Windows are the nightly's, and release.yml's smoke jobs test the tarballs.
 * A commit older than `GITHUB_SHA` that has no such run never gets one, so that fails at once.
 * Every squash merge is a push of its own with its own run; a commit that reached main in one
 * push with later commits (as a merge queue group would push them) has none.
 * While there is no such run yet, or its build job has not ended, it asks again every 120 seconds
 * until the wait is over (release.yml gives it 240 minutes, for up to three attempts, see below).
 * An API call that fails for a while is asked again; one that will fail every time (a 4xx other
 * than a rate limit) ends the wait at once. It writes the run id to `GITHUB_OUTPUT`, for the
 * publish job to check again that its build job still passed.
 *
 * `node scripts/ci-green.mjs smoke-macos --wait-start <minutes>`: release.yml's gate on the macOS
 * smoke job of the same run (see smokeMacosVerdict): it fails when that job failed, and passes
 * when it passed or never got a runner. Its pass on a missing runner is not the last word: the
 * publish job reads that job again before it attests anything and right before each npm publish,
 * waits while it runs or has been queued less than 30 minutes, and stops if it started and failed.
 *
 * A run that failed only because GitHub gave some of its jobs no runner (macOS runners run short,
 * and GitHub cancels a job it could not place after 15 minutes to an hour) is not a failure yet:
 * ci-retry.yml runs those jobs again, up to MAX_ATTEMPTS attempts in all, and the wait goes on for
 * the new attempt. Should none start within RETRY_GRACE_MS of the run's end (ci-retry itself may
 * wait for a runner), the run counts as failed.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const PASSED_JOB = "ci passed";
/** The job that says every macOS part of a run succeeded. */
export const MACOS_JOB = "macos passed";
/** The events of ci's runs on main that run only macOS and Windows: the nightly and a run by hand. */
/** The name the windows job's parts start with: in beta, so a failure there decides nothing. */
export const WINDOWS_PART = "browser on windows (";
export const NIGHTLY_EVENTS = ["schedule", "workflow_dispatch"];
/** The macos_runner input for MACOS_RUNNER: `air` in any case, as ci.yml's runs-on compares it, or `github`. */
export const macosRunnerInput = (value) => (value?.toLowerCase() === "air" ? "air" : "github");
/** The required job of ci that the release reads on the push of the version commit. */
export const BUILD_JOB = "build";
/** release.yml's macOS smoke job, which the smoke-macos gate reads. */
export const SMOKE_MACOS_JOB = "smoke (macos-latest)";
/** Attempts a ci run on main gets in all when GitHub gives some of its jobs no runner. */
export const MAX_ATTEMPTS = 3;
const RETRY_GRACE_MS = 45 * 60_000;
// The annotation GitHub leaves on a job it cancelled because no runner took it.
const NO_RUNNER = /\bwas not acquired by Runner\b/;
const FAILED = ["failure", "cancelled", "timed_out"];

/** A clear answer that ci did not pass, as opposed to an API call that failed and is retried. */
export class NotGreen extends Error {}
const POLL_MS = 120_000;

/** Why the `ci passed` job fails, one line per job, or an empty list. */
export function needsProblems(needs, event) {
  const jobs = Object.entries(needs);
  if (!jobs.length) return ["no job results to check"];
  // A pull request skips the helper, the native core and the arm64 addon lane when it changes
  // nothing of theirs; the build job's native output is the proof. Every other event runs them.
  const outOfScope = (output) =>
    event === "pull_request" && needs.build?.result === "success" && needs.build.outputs?.[output] === "false";
  const scoped = { "turno-input": "turno_input", native: "native", "native-arm": "native" };
  return jobs
    .filter(
      ([id, { result }]) =>
        result !== "success" && !(result === "skipped" && Object.hasOwn(scoped, id) && outOfScope(scoped[id])),
    )
    .map(([id, need]) => `${id}: ${need.result}`);
}

/** The `gh api` reader: JSON of one path, or of every page of it. */
export function ghApi(path, paginate = false) {
  const args = ["api", path, ...(paginate ? ["--paginate", "--slurp"] : [])];
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }));
}

/** The jobs of a run's current attempt. */
function attemptJobs({ repo, run, api }) {
  const path = `repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`;
  return api(path, true).flatMap((page) => page.jobs);
}

/**
 * The jobs of a run's current attempt that GitHub gave no runner, by name, when those are all that
 * failed in it (the ci passed job aside when it ran, since it fails with them, and the Windows
 * parts, in beta, which nothing waits for); otherwise an empty list. Such a job ran no step, and
 * GitHub's annotation on it says so. A failed build step, including any static check, rules out
 * a runner-cut retry even when another job got no runner.
 */
export function runnerCuts({ repo, run, api }) {
  const gate = (job) => [PASSED_JOB, MACOS_JOB].includes(job.name) && job.steps?.length;
  const skip = (job) => gate(job) || job.name.startsWith(WINDOWS_PART);
  const failed = attemptJobs({ repo, run, api }).filter((job) => FAILED.includes(job.conclusion) && !skip(job));
  for (const job of failed) {
    if (job.steps?.length) return [];
    const notes = api(`repos/${repo}/check-runs/${job.id}/annotations?per_page=100`);
    if (!notes.some((note) => NO_RUNNER.test(note.message ?? ""))) return [];
  }
  return failed.map((job) => job.name);
}

/**
 * One look at ci on `sha`: `{ pass }` with the push's run, `{ wait }` with the reason, or it throws
 * why it fails. `older`: `sha` is older than the push that started the release, so its push, and
 * the ci run of that push if there is one, came before.
 */
export function look({ repo, sha, api, now = Date.now, older = false }) {
  const workflow = ciWorkflow({ repo, api });
  const query = `head_sha=${sha}&event=push&branch=main&per_page=100`;
  const runs = api(`repos/${repo}/actions/workflows/${workflow}/runs?${query}`).workflow_runs.filter(
    (run) => run.head_sha === sha && run.event === "push" && run.head_repository?.full_name === repo,
  );
  if (!runs.length && older)
    throw new NotGreen(
      `no ci run of a push of ${sha} to main: it reached main in one push with later ` +
        "commits, so ci never ran on its tree alone; squash merge the version pull request, " +
        "which pushes it on its own",
    );
  if (!runs.length) return { wait: `no ci run of a push of ${sha} to main yet` };
  const run = runs.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id)[0];
  const at = `ci run ${run.html_url} (attempt ${run.run_attempt})`;
  const builds = attemptJobs({ repo, run, api }).filter((job) => job.name === BUILD_JOB);
  if (builds.length > 1) throw new NotGreen(`${at} has ${builds.length} "${BUILD_JOB}" jobs`);
  const [build] = builds;
  if (!build && run.status !== "completed") return { wait: `${at} has no ${BUILD_JOB} job yet` };
  if (!build) throw new NotGreen(`${at} ended with no "${BUILD_JOB}" job`);
  if (build.status !== "completed") return { wait: `${at}: ${BUILD_JOB} is ${build.status}` };
  if (build.conclusion === "success") return { pass: { id: run.id, attempt: run.run_attempt, url: run.html_url } };
  // A build that ran and failed fails at once. One that got no runner may run again:
  // ci-retry.yml acts only on a run that ended in failure with nothing else wrong.
  if (build.steps?.length) throw new NotGreen(`${at}: ${BUILD_JOB} ended with ${build.conclusion}`);
  if (run.status !== "completed") return { wait: `${at}: ${BUILD_JOB} got no runner; waiting for the run to end` };
  const cuts = run.conclusion === "failure" && run.run_attempt < MAX_ATTEMPTS ? runnerCuts({ repo, run, api }) : [];
  if (!cuts.includes(BUILD_JOB)) throw new NotGreen(`${at}: ${BUILD_JOB} ended with ${build.conclusion}`);
  if (now() - Date.parse(run.updated_at) < RETRY_GRACE_MS)
    return { wait: `${at} got no runner for ${cuts.join(", ")}; ci-retry runs them again` };
  const grace = `${RETRY_GRACE_MS / 60_000} minutes`;
  throw new NotGreen(
    `${at} got no runner for ${cuts.join(", ")}, and no new attempt started within ${grace}: ` +
      "rerun ci's failed jobs, then this release's",
  );
}

/** The id of the ci workflow, checked to be ci.yml. */
function ciWorkflow({ repo, api }) {
  const workflow = api(`repos/${repo}/actions/workflows/ci.yml`);
  if (workflow.path !== ".github/workflows/ci.yml")
    throw new NotGreen(`the ci workflow is at ${workflow.path}, not .github/workflows/ci.yml`);
  return workflow.id;
}

/**
 * The gate on the macOS smoke job of this run (`job`, undefined while it does not exist), read
 * at `now`: `{ pass }` with what to report, `{ wait }`, or it throws why it fails. Only the job's
 * install and start can fail it (the rest of it is continue-on-error), so a failure, or a timeout
 * once it started, is real. A job still queued `waitStartMs` after it was created, or cancelled
 * before it ran a step (no runner took it), passes: that is a missing runner, not a
 * failure, and its result is only reported until publish, which reads the job again and stops
 * when it got a runner since and failed (release.yml, "The macOS smoke did not fail since its gate").
 */
export function smokeMacosVerdict(job, now, waitStartMs) {
  if (!job) return { wait: `no "${SMOKE_MACOS_JOB}" job in this run yet` };
  const minutes = `${waitStartMs / 60_000} minutes`;
  if (job.status !== "completed") {
    if (job.status !== "in_progress" && now - Date.parse(job.created_at) >= waitStartMs)
      return { pass: `${SMOKE_MACOS_JOB} got no runner within ${minutes}: not waited for, only reported` };
    return { wait: `${SMOKE_MACOS_JOB} is ${job.status}` };
  }
  if (job.conclusion === "success") return { pass: `${SMOKE_MACOS_JOB} passed` };
  if (job.conclusion === "cancelled" && !job.steps?.length)
    return { pass: `${SMOKE_MACOS_JOB} was cancelled before a runner took it: not waited for, only reported` };
  throw new NotGreen(`${SMOKE_MACOS_JOB} ended with ${job.conclusion}: npm installed or started nothing on macOS`);
}

/**
 * An error that asking again will not change: a 4xx answer other than a rate limit (a missing
 * permission, a wrong path), or an answer of a shape this script does not expect.
 */
function lasting(error) {
  if (error instanceof TypeError) return true;
  const status = /\bHTTP (\d{3})\b/.exec(error.message)?.[1];
  if (!status?.startsWith("4") || status === "429") return false;
  return !(status === "403" && /rate limit/i.test(error.message));
}

/** Looks until ci passes or the wait is over; throws with the last reason. */
export async function waitForGreen({
  repo,
  sha,
  waitMs,
  older = false,
  api = ghApi,
  pause = sleep,
  now = Date.now,
  log = console.log,
}) {
  const deadline = now() + waitMs;
  for (;;) {
    let reason;
    try {
      const seen = look({ repo, sha, api, now, older });
      if (seen.pass) return seen.pass;
      reason = seen.wait;
    } catch (error) {
      if (error instanceof NotGreen || lasting(error)) throw error;
      // An API call that failed for a while (the network, a server error, a rate limit) is asked
      // again at the next look.
      reason = `the API call failed: ${error.message}`;
    }
    if (now() + POLL_MS > deadline) throw new Error(`gave up after the wait: ${reason}`);
    log(`${reason}; asking again in ${POLL_MS / 1000} s`);
    await pause(POLL_MS);
  }
}

/**
 * `smoke-macos`: asks every 30 seconds for the macOS smoke job of run `run` (attempt `attempt`)
 * until smokeMacosVerdict decides, for up to `waitStartMs` plus that job's own 20-minute limit.
 */
export async function waitForMacosSmoke({
  repo,
  run,
  attempt,
  waitStartMs,
  api = ghApi,
  pause = sleep,
  now = Date.now,
  log = console.log,
}) {
  const deadline = now() + waitStartMs + 25 * 60_000;
  for (;;) {
    let reason;
    try {
      const jobs = attemptJobs({ repo, run: { id: run, run_attempt: attempt }, api });
      const seen = smokeMacosVerdict(
        jobs.find((job) => job.name === SMOKE_MACOS_JOB),
        now(),
        waitStartMs,
      );
      if (seen.pass) return seen.pass;
      reason = seen.wait;
    } catch (error) {
      if (error instanceof NotGreen || lasting(error)) throw error;
      reason = `the API call failed: ${error.message}`;
    }
    if (now() + 30_000 > deadline) throw new Error(`gave up after the wait: ${reason}`);
    log(`${reason}; asking again in 30 s`);
    await pause(30_000);
  }
}

/**
 * The options of `release --wait <minutes> [--sha <commit>]`: the repository, the commit to check,
 * whether it is older than `GITHUB_SHA`, and the wait. Throws the usage on anything else.
 */
export function releaseOptions(args, env) {
  const usage = "usage: ci-green.mjs needs | smoke-macos --wait-start <minutes> | release --wait <minutes> [--sha <c>]";
  const [mode, ...rest] = args;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    const known = ["--wait", "--sha"].includes(flag);
    if (!known || value === undefined || flag in flags) throw new Error(usage);
    flags[flag] = value;
  }
  const minutes = Number(flags["--wait"]);
  if (mode !== "release" || !Number.isFinite(minutes) || minutes < 0) throw new Error(usage);
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: head } = env;
  if (!repo || !head) throw new Error("GITHUB_REPOSITORY and GITHUB_SHA must be set");
  const sha = flags["--sha"] ?? head;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a full commit id: '${sha}'`);
  return { repo, sha, older: sha !== head, waitMs: minutes * 60_000 };
}

async function main(args) {
  const [mode] = args;
  if (mode === "needs") {
    const problems = needsProblems(JSON.parse(process.env.NEEDS ?? "{}"), process.env.GITHUB_EVENT_NAME);
    if (problems.length) throw new Error(`not every job passed:\n${problems.join("\n")}`);
    console.log("every job passed");
    return;
  }
  const { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } = process.env;
  if (mode === "smoke-macos") {
    const minutes = Number(args[2]);
    if (args[1] !== "--wait-start" || args.length !== 3 || !(minutes >= 0))
      throw new Error("usage: ci-green.mjs smoke-macos --wait-start <minutes>");
    const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
    if (!repo || !run || !attempt)
      throw new Error("GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must be set");
    const said = await waitForMacosSmoke({ repo, run, attempt, waitStartMs: minutes * 60_000 });
    console.log(said);
    if (summary) appendFileSync(summary, `macOS smoke: ${said}.\n`);
    return;
  }
  const options = releaseOptions(args, process.env);
  const run = await waitForGreen(options);
  console.log(`ci's ${BUILD_JOB} job passed on ${options.sha}: ${run.url} (attempt ${run.attempt})`);
  if (output) appendFileSync(output, `ci-run=${run.id}\n`);
  if (summary)
    appendFileSync(summary, `ci's ${BUILD_JOB} job passed on ${options.sha}: [ci run ${run.id}](${run.url}).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`ci-green: ${error.message}`);
    process.exit(1);
  });
}
