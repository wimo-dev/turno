/**
 * Is ci green on this commit? Two uses, so the list of what must pass lives only in ci.yml.
 *
 * `node scripts/ci-green.mjs needs`: the `ci passed` job of ci.yml. It reads its jobs' results
 * (`NEEDS`, the `needs` context as JSON) and fails unless each one passed. On a push every result
 * must be `success`, as on any event but a pull request or a merge group, which also accept
 * `skipped`, for the lines only main runs (Windows on Node 22) and the jobs a merge group leaves out.
 *
 * `node scripts/ci-green.mjs release --wait <minutes> [--sha <commit>]`: release.yml, before the
 * npm approval. It finds the ci run of the push of the commit to main (`--sha`, the commit the
 * release packs, or else `GITHUB_SHA`; the newest run, whatever its result) and passes only when
 * that run, in its current attempt, completed with success and its `ci passed` job succeeded.
 * A commit older than `GITHUB_SHA` that has no such run never gets one, so that fails at once.
 * Every squash merge is a push of its own with its own run; a commit that reached main in one
 * push with later commits (as a merge queue group would push them) has none.
 * While there is no such run yet, or it is still running, it asks again every 120 seconds until
 * the wait is over (release.yml gives it 240 minutes, as a push's ci on main can take over two
 * hours when macOS runners are scarce, and up to three attempts, see below). An API call that
 * fails for a while is asked again; one that will fail every time (a 4xx other than a rate
 * limit) ends the wait at once. It writes the run id and attempt to `GITHUB_OUTPUT`, for the
 * publish job to check again that they are unchanged.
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
  const ok = event === "pull_request" || event === "merge_group" ? ["success", "skipped"] : ["success"];
  const jobs = Object.entries(needs);
  if (!jobs.length) return ["no job results to check"];
  return jobs.filter(([, need]) => !ok.includes(need.result)).map(([id, need]) => `${id}: ${need.result}`);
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
 * failed in it (the ci passed job aside when it ran, since it fails with them); otherwise an empty
 * list. Such a job ran no step, and GitHub's annotation on it says so.
 */
export function runnerCuts({ repo, run, api }) {
  const failed = attemptJobs({ repo, run, api }).filter(
    (job) => FAILED.includes(job.conclusion) && !(job.name === PASSED_JOB && job.steps?.length),
  );
  for (const job of failed) {
    if (job.steps?.length) return [];
    const notes = api(`repos/${repo}/check-runs/${job.id}/annotations?per_page=100`);
    if (!notes.some((note) => NO_RUNNER.test(note.message ?? ""))) return [];
  }
  return failed.map((job) => job.name);
}

/**
 * One look at ci on `sha`: `{ pass }`, `{ wait }` with the reason, or it throws why it fails.
 * `older`: `sha` is older than the push that started the release, so its push, and the ci run of
 * that push if there is one, came before.
 */
export function look({ repo, sha, api, now = Date.now, older = false }) {
  const workflow = api(`repos/${repo}/actions/workflows/ci.yml`);
  if (workflow.path !== ".github/workflows/ci.yml")
    throw new NotGreen(`the ci workflow is at ${workflow.path}, not .github/workflows/ci.yml`);
  const query = `head_sha=${sha}&event=push&branch=main&per_page=100`;
  const runs = api(`repos/${repo}/actions/workflows/${workflow.id}/runs?${query}`).workflow_runs.filter(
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
  if (run.status !== "completed") return { wait: `${at} is ${run.status}` };
  if (run.conclusion !== "success") {
    // As ci-retry.yml, which acts only on a run that ended in failure.
    const cuts = run.conclusion === "failure" && run.run_attempt < MAX_ATTEMPTS ? runnerCuts({ repo, run, api }) : [];
    if (!cuts.length) throw new NotGreen(`${at} ended with ${run.conclusion}`);
    if (now() - Date.parse(run.updated_at) < RETRY_GRACE_MS)
      return { wait: `${at} got no runner for ${cuts.join(", ")}; ci-retry runs them again` };
    const grace = `${RETRY_GRACE_MS / 60_000} minutes`;
    throw new NotGreen(
      `${at} got no runner for ${cuts.join(", ")}, and no new attempt started within ${grace}: ` +
        "rerun ci's failed jobs, then this release's",
    );
  }
  const passed = attemptJobs({ repo, run, api }).filter((job) => job.name === PASSED_JOB);
  if (passed.length !== 1 || passed[0].conclusion !== "success")
    throw new NotGreen(
      `${at} has ${passed.length} "${PASSED_JOB}" job(s), ${passed.map((j) => j.conclusion).join(", ") || "none"}`,
    );
  return { pass: { id: run.id, attempt: run.run_attempt, url: run.html_url } };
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
 * The options of `release --wait <minutes> [--sha <commit>]`: the repository, the commit to check,
 * whether it is older than `GITHUB_SHA`, and the wait. Throws the usage on anything else.
 */
export function releaseOptions(args, env) {
  const usage = "usage: ci-green.mjs needs | ci-green.mjs release --wait <minutes> [--sha <c>]";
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
  const options = releaseOptions(args, process.env);
  const run = await waitForGreen(options);
  console.log(`ci is green on ${options.sha}: ${run.url} (attempt ${run.attempt})`);
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `ci-run=${run.id}\nci-attempt=${run.attempt}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`ci-green: ${error.message}`);
    process.exit(1);
  });
}
