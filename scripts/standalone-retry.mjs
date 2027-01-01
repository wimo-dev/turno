import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ghApi, MAX_ATTEMPTS, runnerCuts } from "./ci-green.mjs";

/**
 * The jobs a missing runner may cancel and that run again: the standalone build and its smokes,
 * under release.yml's caller name too, and the release's own macOS smoke, which LATE_SMOKE runs
 * under the same name.
 */
const RETRIED =
  /^((standalone executables \/ )?(standalone build|smoke \((darwin-arm64|darwin-x64|linux-x64|win-x64)\))|smoke \(macos-latest\))$/;

/** The prefix release.yml's call gives the standalone jobs, and the release job that tags. */
const CALLED = "standalone executables / ";
const TAG_JOB = "git tags and releases";
const RELEASE = ".github/workflows/release.yml";
const MACOS_SMOKE = "smoke (macos-latest)";

/**
 * The workflow that runs a release run's macOS smoke again outside the release concurrency group,
 * and the title its run-name gives a dispatch for the release run `id`.
 */
export const LATE_SMOKE = ".github/workflows/release-smoke-macos.yml";
const LATE_SMOKE_FILE = "release-smoke-macos.yml";
export const lateSmokeTitle = (id) => `release smoke on macOS for run ${id}`;

/**
 * The newest of `runs`, as the log names it, with where it stands: queued or in_progress, or how it
 * ended. A dispatch that ended in success uploaded unless it was a dry run, which the run does not
 * say; any other end uploaded nothing complete, so the maintainer dispatches again.
 */
function newest(runs, kind = "standalone") {
  const run = runs.reduce((a, b) => (b.id > a.id ? b : a));
  const state = run.status === "completed" ? `ended ${run.conclusion}` : run.status;
  return `${kind} run ${run.id} (${run.html_url}, ${state})`;
}

/**
 * The standalone dispatches of `tag`, which a maintainer starts by hand on the tag
 * turno-browser@<version> (RELEASING.md), other than `run` itself.
 */
function dispatches({ repo, tag, api, not }) {
  const query = `branch=${encodeURIComponent(tag)}&event=workflow_dispatch&per_page=100`;
  return api(`repos/${repo}/actions/workflows/standalone.yml/runs?${query}`).workflow_runs.filter(
    (other) => other.head_branch === tag && other.event === "workflow_dispatch" && other.id !== not,
  );
}

/**
 * The turno-browser release a release run created: its tag job creates the GitHub release
 * turno-browser@<version> that the run's standalone jobs upload to, so that release was published
 * while the job ran. `{ tag }`, or `{ skip }` when that is not exactly one release.
 */
function releasedTag({ repo, run, api }) {
  const tags = taggedDuringRun({ repo, run, api }).filter((tag) => tag.startsWith("turno-browser@"));
  if (tags.length !== 1)
    return { skip: `cannot tell which turno-browser release this run created (found ${tags.join(", ") || "none"})` };
  return { tag: tags[0] };
}

/** The tags of every release published while one of the run's tag jobs that succeeded ran. */
function taggedDuringRun({ repo, run, api }) {
  const tagJobs = api(`repos/${repo}/actions/runs/${run.id}/jobs?filter=all&per_page=100`, true)
    .flatMap((page) => page.jobs)
    .filter((job) => job.name === TAG_JOB && job.conclusion === "success");
  const during = (at) =>
    tagJobs.some(
      (job) => Date.parse(job.started_at) <= Date.parse(at) && Date.parse(at) <= Date.parse(job.completed_at),
    );
  // One page: the list is newest first (by the tagged commit's date), and the retry runs minutes
  // after the run, which creates a handful of releases. Its release cannot be 100 releases down.
  return api(`repos/${repo}/releases?per_page=100`)
    .filter((release) => release.published_at && during(release.published_at))
    .map((release) => release.tag_name);
}

/**
 * The version commit a release run packed: its tag job points every tag it creates at that commit.
 * `{ sha }`, or `{ skip }` when the run's tags do not name exactly one commit.
 */
function releasedCommit({ repo, run, api }) {
  const tags = taggedDuringRun({ repo, run, api });
  const commits = new Set(
    tags.map((tag) => {
      const ref = api(`repos/${repo}/git/ref/tags/${tag}`).object;
      return ref?.type === "commit" && /^[0-9a-f]{40}$/.test(ref.sha ?? "") ? ref.sha : `${tag} (not a commit)`;
    }),
  );
  const [sha] = commits;
  if (commits.size !== 1 || !/^[0-9a-f]{40}$/.test(sha))
    return {
      skip: `cannot tell which commit this run released (tags ${tags.join(", ") || "none"}: ${[...commits].join(", ") || "none"})`,
    };
  return { sha };
}

/**
 * Whether to run again the jobs of a release or standalone run that GitHub cancelled for want of a
 * runner: `{ rerun: names, why }`, or `{ skip: why }`. Only jobs that never started (no steps, and
 * the runner annotation), only up to MAX_ATTEMPTS. A retry and a standalone dispatch of the same
 * version both upload to its GitHub release with --clobber, and two builds differ byte for byte,
 * so a dispatch made by hand wins: no rerun of a release run's standalone jobs when a standalone
 * dispatch of the version it released exists, nor of a dispatch when a newer one of its tag
 * exists. `why` and `skip` name the run that wins, and how far it got.
 *
 * A release run whose only cut is its own macOS smoke is not run again: a rerun stays in the run,
 * and so in release.yml's concurrency group, where it would hold back the next release while it
 * waits for a macOS runner. `{ dispatch: { runId, sha }, why }` instead: LATE_SMOKE runs the same
 * smoke on that run's artifact and version commit, in a group of its own, once per release run.
 * Cut beside a standalone job, the macOS smoke reruns with it, in the run: that rerun holds the
 * group for the standalone job whatever becomes of the smoke.
 */
export function decideStandalone({ repo, run, attempt, api }) {
  if (
    run.head_repository?.full_name !== repo ||
    ![RELEASE, ".github/workflows/standalone.yml", LATE_SMOKE].includes(run.path)
  )
    return { skip: "another repository or workflow" };
  if (run.run_attempt !== attempt || run.status !== "completed" || !["failure", "cancelled"].includes(run.conclusion))
    return { skip: "the attempt is not a completed unsuccessful run" };
  if (run.run_attempt >= MAX_ATTEMPTS) return { skip: "the last attempt ended" };
  const jobs = api(`repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, true).flatMap(
    (page) => page.jobs,
  );
  const failed = jobs.filter((job) => ["failure", "cancelled", "timed_out"].includes(job.conclusion));
  if (
    !failed.length ||
    failed.some(
      (job) =>
        !RETRIED.test(job.name) ||
        job.conclusion !== "cancelled" ||
        !Array.isArray(job.steps) ||
        job.steps.length !== 0,
    )
  )
    return { skip: "another job failed, or a job was cancelled after starting" };
  const cuts = runnerCuts({ repo, run, api });
  if (cuts.length !== failed.length || failed.some((job) => !cuts.includes(job.name)))
    return { skip: "a cancelled job has no runner annotation" };
  if (run.path === ".github/workflows/standalone.yml" && run.event === "workflow_dispatch") {
    const newer = dispatches({ repo, tag: run.head_branch, api, not: run.id }).filter((other) => other.id > run.id);
    if (newer.length) return { skip: `${newest(newer)}, a newer dispatch of ${run.head_branch}, wins: no rerun here` };
    return { rerun: cuts, why: `no newer dispatch of ${run.head_branch}: this run uploads` };
  }
  if (run.path === RELEASE && cuts.every((name) => name === MACOS_SMOKE)) {
    const title = lateSmokeTitle(run.id);
    // One page: it lists the newest dispatches first, and this runs minutes after the release run.
    const query = "event=workflow_dispatch&per_page=100";
    const earlier = api(`repos/${repo}/actions/workflows/${LATE_SMOKE_FILE}/runs?${query}`).workflow_runs.filter(
      (other) => other.display_title === title && other.path === LATE_SMOKE,
    );
    if (earlier.length) return { skip: `${newest(earlier, "macOS smoke")} already smokes this run's tarballs` };
    const released = releasedCommit({ repo, run, api });
    if (released.skip) return released;
    return {
      dispatch: { runId: run.id, sha: released.sha },
      why: `its macOS smoke runs outside the release concurrency group, on ${released.sha}`,
    };
  }
  if (run.path === RELEASE && cuts.some((name) => name.startsWith(CALLED))) {
    const released = releasedTag({ repo, run, api });
    if (released.skip) return released;
    const dispatched = dispatches({ repo, tag: released.tag, api });
    if (dispatched.length)
      return { skip: `${newest(dispatched)}, dispatched for ${released.tag}, wins: no rerun here` };
    return { rerun: cuts, why: `no standalone dispatch of ${released.tag}: this run uploads` };
  }
  return { rerun: cuts, why: "nothing it runs again uploads to a release" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { GITHUB_REPOSITORY: repo, RUN_ID: id, RUN_ATTEMPT: attempt } = process.env;
    if (!repo || !/^\d+$/.test(id ?? "") || !/^\d+$/.test(attempt ?? ""))
      throw new Error("GITHUB_REPOSITORY, RUN_ID and RUN_ATTEMPT must be set");
    const run = ghApi(`repos/${repo}/actions/runs/${id}`);
    const result = decideStandalone({ repo, run, attempt: Number(attempt), api: ghApi });
    if (result.skip) console.log(`run ${id}: ${result.skip}`);
    else if (result.dispatch) {
      const { runId, sha } = result.dispatch;
      const workflow = `repos/${repo}/actions/workflows/${LATE_SMOKE_FILE}/dispatches`;
      execFileSync(
        "gh",
        [
          "api",
          "--method",
          "POST",
          workflow,
          "-f",
          "ref=main",
          "-f",
          `inputs[run-id]=${runId}`,
          "-f",
          `inputs[sha]=${sha}`,
        ],
        { stdio: "inherit" },
      );
      console.log(`run ${id}: dispatched ${LATE_SMOKE}, no rerun here (${result.why})`);
    } else {
      execFileSync("gh", ["api", "--method", "POST", `repos/${repo}/actions/runs/${id}/rerun-failed-jobs`], {
        stdio: "inherit",
      });
      console.log(`run ${id}: running again ${result.rerun.join(", ")} (${result.why})`);
    }
  } catch (error) {
    console.error(`standalone-retry: ${error.message}`);
    process.exit(1);
  }
}
