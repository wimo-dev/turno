/**
 * Is ci green on this commit? Used three ways, so the list of what must pass lives only in ci.yml.
 *
 * `node scripts/ci-green.mjs needs`: the `ci passed` job of ci.yml. It reads its jobs' results
 * (`NEEDS`, the `needs` context as JSON) and fails unless each one passed. On a push every result
 * must be `success`, as on any event but a pull request or a merge group, which also accept
 * `skipped`, for the jobs a pull request or a merge group leaves out.
 *
 * `node scripts/ci-green.mjs release --wait <minutes> [--sha <commit>]`: release.yml, before the
 * npm approval. It finds the ci run of the push of the commit to main (`--sha`, the commit the
 * release packs, or else `GITHUB_SHA`; the newest run, whatever its result) and passes only when
 * that run, in its current attempt, completed with success and its `ci passed` job succeeded:
 * Linux on that commit. Windows, in beta, is not checked. macOS does not run on a push; it must also have passed (its
 * `macos passed` job) on that commit itself (see macosOnV): in the version pull request's run or
 * the nightly on a commit with its tree, or in a run by hand that tested it (the release's macos
 * for V job starts one with `macos-dispatch`, below, when there is none).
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
 * `node scripts/ci-green.mjs macos-dispatch`: release.yml's macos for V job, before build. When no
 * ci run has tested the version commit (`VERSION_SHA`) on macOS, it runs ci on main by hand for it
 * (see dispatchMacos), so that build's wait finds that run.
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
/** The events of ci's runs on main that run only macOS and Windows: the nightly and a run by hand. */
/** The name the windows job's parts start with: in beta, so a failure there decides nothing. */
export const WINDOWS_PART = "browser on windows (";
export const NIGHTLY_EVENTS = ["schedule", "workflow_dispatch"];
/** The name of a run by hand of ci that tests `sha` on macOS (ci.yml's `sha` input). */
export const macosRunName = (sha) => `ci macos for ${sha}`;
/** The macos_runner input for MACOS_RUNNER: `air` in any case, as ci.yml's runs-on compares it, or `github`. */
export const macosRunnerInput = (value) => (value?.toLowerCase() === "air" ? "air" : "github");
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
 * failed in it (the ci passed job aside when it ran, since it fails with them, and the Windows
 * parts, in beta, which nothing waits for); otherwise an empty list. Such a job ran no step, and
 * GitHub's annotation on it says so.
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
 * One look at ci on `sha`: `{ pass, macos }` (the push's run and the macOS run), `{ wait }` with
 * the reason, or it throws why it fails. `older`: `sha` is older than the push that started the
 * release, so its push, and the ci run of that push if there is one, came before.
 */
export function look({ repo, sha, api, now = Date.now, older = false }) {
  const workflow = ciWorkflow({ repo, api });
  const push = lookPush({ repo, sha, api, now, older, workflow });
  const macos = lookMacos({ repo, sha, api, now, workflow });
  const waits = [push.wait, macos.wait].filter(Boolean);
  if (waits.length) return { wait: waits.join("; ") };
  return { pass: push.pass, macos: macos.pass };
}

/** The id of the ci workflow, checked to be ci.yml. */
function ciWorkflow({ repo, api }) {
  const workflow = api(`repos/${repo}/actions/workflows/ci.yml`);
  if (workflow.path !== ".github/workflows/ci.yml")
    throw new NotGreen(`the ci workflow is at ${workflow.path}, not .github/workflows/ci.yml`);
  return workflow.id;
}

/** The ci run of the push of `sha` to main: Linux. */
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
 * macOS on `sha` itself, from ci runs other than its push's: the newest run that tested it and in
 * which the macos job ran decides (see macosVerdict). A run tested `sha` when it is
 *   - the version pull request's run or the nightly, on a commit with `sha`'s tree: both check out
 *     their head, and a commit's tree hash covers every byte of every file the job checks out, so
 *     the same tree is the same code under test, whatever the commit around it (the version pull
 *     request's head is never `sha` itself, which the squash merge made);
 *   - a run by hand on main named for `sha` (macosRunName): it checked out the commit of its `sha`
 *     input, after ci.yml checked that commit is on main. A run started by hand is never matched
 *     by its head, which is main's head when it started, only by that name. Its head must be on
 *     main (as the nightly's), so its workflow is main's.
 * So a green run on `sha` after a red one counts, and a red one after a green one fails.
 */
export function macosOnV({ repo, sha, api, now = Date.now, workflow }) {
  const tree = api(`repos/${repo}/git/commits/${sha}`).tree.sha;
  const runs = (event, branch) => ciRuns({ repo, api, workflow, event, branch });
  const onMain = commitsOnMain({ repo, api });
  const tested = [
    ...runs("pull_request", VERSION_BRANCH).filter((run) => run.head_commit?.tree_id === tree),
    ...runs("schedule", "main").filter((run) => run.head_commit?.tree_id === tree && onMain(run.head_sha)),
    ...runs("workflow_dispatch", "main").filter(
      (run) => run.display_title === macosRunName(sha) && onMain(run.head_sha),
    ),
  ];
  return macosVerdict({ repo, api, now, runs: tested.sort(newestFirst), what: `on ${sha}` });
}

/** ci's runs of `event` on `branch` in this repository, newest 100. */
function ciRuns({ repo, api, workflow, event, branch }) {
  const query = `event=${event}&branch=${encodeURIComponent(branch)}&per_page=100`;
  return api(`repos/${repo}/actions/workflows/${workflow}/runs?${query}`).workflow_runs.filter(
    (run) => run.event === event && run.head_branch === branch && run.head_repository?.full_name === repo,
  );
}

/**
 * Whether a commit is main's head or an ancestor of it. A run's head_branch alone does not say
 * where its workflow came from: a run by hand on a tag named main would report the same.
 * Main's head is read from the branch, once, and only when a run needs it.
 */
function commitsOnMain({ repo, api }) {
  let main;
  return (commit) => {
    main ??= api(`repos/${repo}/branches/main`).commit.sha;
    return commit === main || ["ahead", "identical"].includes(api(`repos/${repo}/compare/${commit}...${main}`).status);
  };
}

/** macosOnV's `{ pass }` or `{ wait }`; otherwise it throws why, with what to do. */
export function lookMacos({ repo, sha, api, now = Date.now, workflow }) {
  const seen = macosOnV({ repo, sha, api, now, workflow });
  if (seen.pass || seen.wait) return seen;
  throw new NotGreen(
    `macOS has not passed on ${sha}: ${seen.fail ?? "no ci run that tested it ran macOS"}. When that run ` +
      "failed on a flaky test, re-run its failed jobs; otherwise run ci on it by hand " +
      `(gh workflow run ci.yml --ref refs/heads/main -f sha=${sha}). Once its macOS jobs pass, re-run this ` +
      "release's failed jobs",
  );
}

/** The name the macos job's parts start with, on GitHub's runner and on the Mac alike. */
const MACOS_PART = "browser (macos-latest, ";

/**
 * The verdict of `runs` (newest first) in which the macos job ran: the newest that ended decides,
 * `{ pass }` or `{ fail }`; a newer one still running (or whose cut jobs ci-retry may run again)
 * turns a failure into `{ wait }` but never hides a pass; `{}` when there is none. A run
 * cancelled after one of its macos parts started (has steps), before its gate ran, is a failure:
 * passing over it would let an older green run count in its place. One cancelled before any part
 * started did not run macOS, and is passed over.
 */
function macosVerdict({ repo, api, now, runs, what }) {
  let pending;
  for (const run of runs) {
    const at = `macOS ${what}, ci run ${run.html_url} (attempt ${run.run_attempt})`;
    if (run.status !== "completed") {
      pending ??= { wait: `${at} is ${run.status}` };
      continue;
    }
    const jobs = attemptJobs({ repo, run, api });
    const gate = jobs.find((job) => job.name === MACOS_JOB);
    if (!gate || gate.conclusion === "skipped") {
      const parts = jobs.filter(
        (job) => job.name.startsWith(MACOS_PART) && job.steps?.length && job.conclusion !== "skipped",
      );
      if (!parts.length) continue;
      const states = parts.map((job) => `${job.name} ${job.conclusion}`).join(", ");
      return pending ?? { fail: `${at} ended ${run.conclusion} before its ${MACOS_JOB} job ran (${states})` };
    }
    if (gate.conclusion === "success")
      return {
        pass: { id: run.id, attempt: run.run_attempt, url: run.html_url, event: run.event, head: run.head_sha },
      };
    // ci-retry.yml runs again only the cut jobs of a run on main.
    const retried = run.head_branch === "main" && NIGHTLY_EVENTS.includes(run.event);
    const cuts =
      retried && run.conclusion === "failure" && run.run_attempt < MAX_ATTEMPTS ? runnerCuts({ repo, run, api }) : [];
    if (cuts.length && now() - Date.parse(run.updated_at) < RETRY_GRACE_MS) {
      pending ??= { wait: `${at} got no runner for ${cuts.join(", ")}; ci-retry runs them again` };
      continue;
    }
    return pending ?? { fail: `${at}: ${MACOS_JOB} ${gate.conclusion}` };
  }
  return pending ?? {};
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
 * `macos-dispatch`: when no ci run has tested `sha` on macOS (macosOnV finds none), runs ci on main
 * by hand for it, on the runner `macosRunner` names (MACOS_RUNNER), and waits until that run
 * shows, so that build's wait finds it. A run that passed or is running is only named, and a
 * failed one stands: build fails on it at once and a person decides. Returns what it found or
 * did; throws when an API call or the dispatch fails or the run does not show, and then build,
 * which needs this job, does not run.
 */
export async function dispatchMacos({ repo, sha, api = ghApi, gh, macosRunner, pause = sleep, now = Date.now }) {
  const workflow = ciWorkflow({ repo, api });
  const seen = macosOnV({ repo, sha, api, now, workflow });
  if (seen.pass) return `macOS passed on ${sha}: ${seen.pass.url}`;
  if (seen.wait) return `${seen.wait}: build waits for it`;
  if (seen.fail) return `${seen.fail}: not run again, so build fails on it`;
  const named = () =>
    ciRuns({ repo, api, workflow, event: "workflow_dispatch", branch: "main" }).filter(
      (run) => run.display_title === macosRunName(sha),
    );
  const before = new Set(named().map((run) => run.id));
  const runner = macosRunnerInput(macosRunner);
  gh(["workflow", "run", "ci.yml", "--ref", "refs/heads/main", "-f", `sha=${sha}`, "-f", `macos_runner=${runner}`]);
  for (let tries = 0; tries < 24; tries++) {
    const run = named().find((run) => !before.has(run.id));
    if (run) return `no ci run had tested ${sha} on macOS: ran ci on main by hand for it, ${run.html_url}`;
    await pause(5_000);
  }
  throw new Error(`ran ci on main by hand for ${sha}, but no run named "${macosRunName(sha)}" showed in 2 minutes`);
}

/**
 * The options of `release --wait <minutes> [--sha <commit>]`: the repository, the commit to check,
 * whether it is older than `GITHUB_SHA`, and the wait. Throws the usage on anything else.
 */
export function releaseOptions(args, env) {
  const usage = "usage: ci-green.mjs needs | macos-dispatch | release --wait <minutes> [--sha <c>]";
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
  if (mode === "macos-dispatch") {
    const { GITHUB_REPOSITORY: repo, VERSION_SHA: sha, MACOS_RUNNER, GITHUB_STEP_SUMMARY: summary } = process.env;
    if (!repo) throw new Error("GITHUB_REPOSITORY must be set");
    if (!sha) return console.log("nothing to release");
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`VERSION_SHA is not a full commit id: '${sha}'`);
    const gh = (ghArgs) => execFileSync("gh", ghArgs, { stdio: "inherit" });
    let said;
    try {
      said = await dispatchMacos({ repo, sha, gh, macosRunner: MACOS_RUNNER });
    } catch (error) {
      said =
        `${error.message}. Build does not run. Re-run this release's failed jobs, which runs this job ` +
        `again, or first run ci for ${sha} by hand (gh workflow run ci.yml --ref refs/heads/main -f sha=${sha})`;
      if (summary) appendFileSync(summary, `macos for V failed: ${said}\n`);
      throw new Error(said);
    }
    console.log(said);
    if (summary) appendFileSync(summary, `macos for V: ${said}\n`);
    return;
  }
  const options = releaseOptions(args, process.env);
  const run = await waitForGreen(options);
  const { macos } = run;
  // The commit macOS tested: the version commit, or the version pull request's head or the
  // nightly's commit, which has its tree.
  const source = { pull_request: "the version pull request", schedule: "the nightly" }[macos.event] ?? "a run by hand";
  const on =
    macos.event === "workflow_dispatch" || macos.head === options.sha
      ? options.sha
      : `${macos.head}, which has its tree`;
  console.log(`ci is green on ${options.sha}: ${run.url} (attempt ${run.attempt})`);
  console.log(`macOS is green on ${on} (${source}): ${macos.url} (attempt ${macos.attempt})`);
  const { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } = process.env;
  if (output)
    appendFileSync(
      output,
      `ci-run=${run.id}\nci-attempt=${run.attempt}\nmacos-run=${macos.id}\nmacos-attempt=${macos.attempt}\n`,
    );
  if (summary) appendFileSync(summary, `macOS passed on ${on} (${source}): [ci run ${macos.id}](${macos.url}).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`ci-green: ${error.message}`);
    process.exit(1);
  });
}
