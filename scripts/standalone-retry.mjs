import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ghApi, MAX_ATTEMPTS, runnerCuts } from "./ci-green.mjs";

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
        !/(^| \/ )smoke \((darwin-arm64|darwin-x64|linux-x64|win-x64)\)$/.test(job.name) ||
        job.conclusion !== "cancelled" ||
        !Array.isArray(job.steps) ||
        job.steps.length !== 0,
    )
  )
    return { skip: "another job failed or was cancelled after starting" };
  const cuts = runnerCuts({ repo, run, api });
  if (cuts.length !== failed.length || failed.some((job) => !cuts.includes(job.name)))
    return { skip: "a cancelled smoke job has no runner annotation" };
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
