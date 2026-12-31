import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ghApi, MAX_ATTEMPTS, runnerCuts } from "./ci-green.mjs";

/**
 * The jobs a missing runner may cancel and that run again: the standalone build and its smokes,
 * under release.yml's caller name too, and the release's own macOS smoke.
 */
const RETRIED =
  /^((standalone executables \/ )?(standalone build|smoke \((darwin-arm64|darwin-x64|linux-x64|win-x64)\))|smoke \(macos-latest\))$/;

/**
 * Whether to run again the jobs of a release or standalone run that GitHub cancelled for want of a
 * runner: `{ rerun: names }`, or `{ skip: why }`. Only jobs that never started (no steps, and the
 * runner annotation), only up to MAX_ATTEMPTS, and never when a newer standalone run of the same
 * tag exists, so a retry does not run beside a run dispatched again by hand.
 */
export function decideStandalone({ repo, run, attempt, api }) {
  if (
    run.head_repository?.full_name !== repo ||
    ![".github/workflows/release.yml", ".github/workflows/standalone.yml"].includes(run.path)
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
    const query = `branch=${encodeURIComponent(run.head_branch)}&event=workflow_dispatch&per_page=100`;
    const newer = api(`repos/${repo}/actions/workflows/standalone.yml/runs?${query}`).workflow_runs.some(
      (other) => other.id > run.id && other.head_branch === run.head_branch,
    );
    if (newer) return { skip: "a newer standalone run of the same tag exists" };
  }
  return { rerun: cuts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { GITHUB_REPOSITORY: repo, RUN_ID: id, RUN_ATTEMPT: attempt } = process.env;
    if (!repo || !/^\d+$/.test(id ?? "") || !/^\d+$/.test(attempt ?? ""))
      throw new Error("GITHUB_REPOSITORY, RUN_ID and RUN_ATTEMPT must be set");
    const run = ghApi(`repos/${repo}/actions/runs/${id}`);
    const result = decideStandalone({ repo, run, attempt: Number(attempt), api: ghApi });
    if (result.skip) console.log(`run ${id}: ${result.skip}`);
    else {
      execFileSync("gh", ["api", "--method", "POST", `repos/${repo}/actions/runs/${id}/rerun-failed-jobs`], {
        stdio: "inherit",
      });
      console.log(`run ${id}: running again ${result.rerun.join(", ")}`);
    }
  } catch (error) {
    console.error(`standalone-retry: ${error.message}`);
    process.exit(1);
  }
}
