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
 * that run, in its current attempt, completed with success and its `ci passed` job succeeded:
 * Linux and Windows on that commit. macOS does not run on a push; it must also have passed (its
 * `macos passed` job) in one of two places (see lookMacos): a ci run on a commit with the same
 * tree as that commit, normally the version pull request's head, or a nightly run on main, or
 * one by hand, created within 24 hours before this attempt of the release started (or after),
 * on a commit that contains it. An attempt's start is GitHub's `run_started_at` for it: on the
 * first attempt, when the release run was created, even while it waited in its concurrency
 * group; on a re-run, when the re-run started.
 * A commit older than `GITHUB_SHA` that has no such run never gets one, so that fails at once.
 * Every squash merge is a push of its own with its own run; a commit that reached main in one
 * push with later commits (as a merge queue group would push them) has none.
 * While there is no such run yet, or it is still running, it asks again every 120 seconds until
 * the wait is over (release.yml gives it 240 minutes, for a push's ci on main and up to three
 * attempts, see below). An API call that
 * fails for a while is asked again; one that will fail every time (a 4xx other than a rate
 * limit) ends the wait at once. It writes the run id and attempt of the push's run and of the
 * macOS run to `GITHUB_OUTPUT`, for the publish job to check again that they are unchanged.
 *
 * A run that failed only because GitHub gave some of its jobs no runner (macOS runners run short,
 * and GitHub cancels a job it could not place after 15 minutes to an hour) is not a failure yet:
 * ci-retry.yml runs those jobs again, up to MAX_ATTEMPTS attempts in all, and the wait goes on for
 * the new attempt. Should none start within RETRY_GRACE_MS of the run's end (ci-retry itself may
 * wait for a runner), the run counts as failed. ci-retry also runs the nightly's, so the same
 * holds for a nightly macOS run.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const PASSED_JOB = "ci passed";
/** The job that says every macOS part of a run succeeded. */
export const MACOS_JOB = "macos passed";
/** How long after it started a nightly macOS run still counts for a release. */
export const NIGHTLY_MS = 24 * 60 * 60_000;
/** The events of ci's runs on main that run only macOS: the nightly and a run by hand. */
export const NIGHTLY_EVENTS = ["schedule", "workflow_dispatch"];
/** The branch of the version pull request, the only pull request whose ci runs the macos job. */
export const VERSION_BRANCH = "changeset-release/main";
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
  const gate = (job) => [PASSED_JOB, MACOS_JOB].includes(job.name) && job.steps?.length;
  const failed = attemptJobs({ repo, run, api }).filter((job) => FAILED.includes(job.conclusion) && !gate(job));
  for (const job of failed) {
    if (job.steps?.length) return [];
    const notes = api(`repos/${repo}/check-runs/${job.id}/annotations?per_page=100`);
    if (!notes.some((note) => NO_RUNNER.test(note.message ?? ""))) return [];
  }
  return failed.map((job) => job.name);
}

/**
 * One look at ci on `sha`: `{ pass, macos }` (the push's run and the macOS run), `{ wait }` with
 * the reason, or it throws why it fails. `older`: `sha` is older than the push that started the
 * release, so its push, and the ci run of that push if there is one, came before.
 */
export function look({ repo, sha, api, now = Date.now, older = false, since = now() }) {
  const workflow = api(`repos/${repo}/actions/workflows/ci.yml`);
  if (workflow.path !== ".github/workflows/ci.yml")
    throw new NotGreen(`the ci workflow is at ${workflow.path}, not .github/workflows/ci.yml`);
  const push = lookPush({ repo, sha, api, now, older, workflow: workflow.id });
  const macos = lookMacos({ repo, sha, api, now, since, workflow: workflow.id });
  const waits = [push.wait, macos.wait].filter(Boolean);
  if (waits.length) return { wait: waits.join("; ") };
  return { pass: push.pass, macos: macos.pass };
}

/** The ci run of the push of `sha` to main: Linux and Windows. */
function lookPush({ repo, sha, api, now, older, workflow }) {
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

const newestFirst = (a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id;

/**
 * macOS for `sha`, from ci runs other than its push's: `{ pass }` with the run, `{ wait }`, or it
 * throws. Two sources, each judged by its newest run in which the macos job ran (a run still in
 * progress is waited for, since it may be one):
 *   - same tree: a run of a pull request or by hand on a commit whose tree is `sha`'s, so it
 *     tested exactly what the release packs (the version pull request checks out its head);
 *   - nightly: a run of the schedule or by hand on main created at most NIGHTLY_MS before
 *     `since` (the start of the release run's attempt, so the window does not run out while the
 *     release waits), or after it, on a commit that contains `sha`. Created, not started: GitHub
 *     moves a run's start to the start of its newest attempt, and a re-run keeps the jobs that
 *     passed in the first one, however old.
 * Either passing is enough. When neither passes and neither is running, it fails at once.
 */
export function lookMacos({ repo, sha, api, now = Date.now, since = now(), workflow }) {
  const tree = api(`repos/${repo}/git/commits/${sha}`).tree.sha;
  const runs = (event, extra = "") =>
    api(`repos/${repo}/actions/workflows/${workflow}/runs?event=${event}${extra}&per_page=100`).workflow_runs.filter(
      (run) => run.event === event && run.head_repository?.full_name === repo,
    );
  const byHand = runs("workflow_dispatch");
  // By branch, so that the version pull request's runs stay in the page however many other pull
  // requests ran since.
  const versionPr = runs("pull_request", `&branch=${encodeURIComponent(VERSION_BRANCH)}`).filter(
    (run) => run.head_branch === VERSION_BRANCH,
  );
  const sameTree = [...versionPr, ...byHand].filter((run) => run.head_commit?.tree_id === tree);
  const created = (run) => Date.parse(run.created_at);
  const contains = (run) =>
    run.head_sha === sha ||
    ["ahead", "identical"].includes(api(`repos/${repo}/compare/${sha}...${run.head_sha}`).status);
  const nightly = [...runs("schedule", "&branch=main"), ...byHand].filter(
    (run) => run.head_branch === "main" && since - created(run) <= NIGHTLY_MS,
  );
  const seen = [
    macosVerdict({ repo, api, now, runs: sameTree.sort(newestFirst), what: `on the tree of ${sha}` }),
    macosVerdict({ repo, api, now, runs: nightly.sort(newestFirst), keep: contains, what: "nightly" }),
  ];
  const pass = seen.find((s) => s.pass);
  if (pass) return pass;
  const waits = seen.filter((s) => s.wait).map((s) => s.wait);
  if (waits.length) return { wait: waits.join("; ") };
  const none = [
    `no ci run on the tree of ${sha} ran macOS`,
    "no nightly run created within 24 hours of this release attempt's start contains it",
  ];
  const why = seen.map((s, i) => s.fail ?? none[i]).join("; ");
  const branch = `macos-${sha.slice(0, 12)}`;
  throw new NotGreen(
    `macOS has not passed for ${sha}: ${why}. When a run above failed on a flaky test, re-run its ` +
      "failed jobs. Otherwise run ci by hand on a branch at that commit, which counts by its tree " +
      `(git push origin ${sha}:refs/heads/${branch}, then gh workflow run ci.yml --ref ${branch}). ` +
      "Once its macOS jobs pass, re-run this release's failed jobs",
  );
}

/** The name the macos job's parts start with, on GitHub's runner and on the Mac alike. */
const MACOS_PART = "browser (macos-latest, ";

/**
 * The newest of `runs` (newest first) in which the macos job ran, and for which `keep` holds:
 * `{ pass }`, `{ wait }` while it runs or ci-retry may run its cut jobs again, `{ fail }`, or
 * `{}` when there is none. A run cancelled after one of its macos parts started (has steps),
 * before its gate ran, is a failure: passing over it would let an older green run count in its
 * place. One cancelled before any part started did not run macOS, and is passed over.
 */
function macosVerdict({ repo, api, now, runs, keep = () => true, what }) {
  for (const run of runs) {
    if (!keep(run)) continue;
    const at = `macOS ${what}, ci run ${run.html_url} (attempt ${run.run_attempt})`;
    if (run.status !== "completed") return { wait: `${at} is ${run.status}` };
    const jobs = attemptJobs({ repo, run, api });
    const gate = jobs.find((job) => job.name === MACOS_JOB);
    if (!gate || gate.conclusion === "skipped") {
      const parts = jobs.filter(
        (job) => job.name.startsWith(MACOS_PART) && job.steps?.length && job.conclusion !== "skipped",
      );
      if (!parts.length) continue;
      const states = parts.map((job) => `${job.name} ${job.conclusion}`).join(", ");
      return { fail: `${at} ended ${run.conclusion} before its ${MACOS_JOB} job ran (${states})` };
    }
    if (gate.conclusion === "success")
      return { pass: { id: run.id, attempt: run.run_attempt, url: run.html_url, what } };
    // ci-retry.yml runs again only the cut jobs of a run on main.
    const retried = run.head_branch === "main" && NIGHTLY_EVENTS.includes(run.event);
    const cuts =
      retried && run.conclusion === "failure" && run.run_attempt < MAX_ATTEMPTS ? runnerCuts({ repo, run, api }) : [];
    if (cuts.length && now() - Date.parse(run.updated_at) < RETRY_GRACE_MS)
      return { wait: `${at} got no runner for ${cuts.join(", ")}; ci-retry runs them again` };
    return { fail: `${at}: ${MACOS_JOB} ${gate.conclusion}` };
  }
  return {};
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
  since = now(),
  log = console.log,
}) {
  const deadline = now() + waitMs;
  for (;;) {
    let reason;
    try {
      const seen = look({ repo, sha, api, now, older, since });
      if (seen.pass) return { ...seen.pass, macos: seen.macos };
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
 * When this attempt of the workflow run started (GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT), in ms: every
 * job of the attempt measures the 24-hour window of a nightly from it. It is the attempt's
 * `run_started_at`: on the first attempt GitHub sets it to the run's creation, even when the run
 * then waits in its concurrency group; "Re-run failed jobs" is a new attempt, and measures from
 * its own start.
 */
export function attemptStart({ repo, env, api = ghApi }) {
  const { GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = env;
  if (!/^\d+$/.test(id ?? "") || !/^\d+$/.test(attempt ?? ""))
    throw new Error("GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must be set");
  const started = Date.parse(api(`repos/${repo}/actions/runs/${id}/attempts/${attempt}`).run_started_at);
  if (!Number.isFinite(started)) throw new Error(`no start time for run ${id}, attempt ${attempt}`);
  return started;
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
  const since = attemptStart({ repo: options.repo, env: process.env });
  const run = await waitForGreen({ ...options, since });
  const { macos } = run;
  console.log(`ci is green on ${options.sha}: ${run.url} (attempt ${run.attempt})`);
  console.log(`macOS is green ${macos.what}: ${macos.url} (attempt ${macos.attempt})`);
  const { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } = process.env;
  if (output)
    appendFileSync(
      output,
      `ci-run=${run.id}\nci-attempt=${run.attempt}\nmacos-run=${macos.id}\nmacos-attempt=${macos.attempt}\n`,
    );
  if (summary) appendFileSync(summary, `macOS passed ${macos.what}: [ci run ${macos.id}](${macos.url}).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`ci-green: ${error.message}`);
    process.exit(1);
  });
}
