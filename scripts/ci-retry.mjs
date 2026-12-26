/**
 * ci-retry.yml: when a push's ci run on main failed only because GitHub gave some of its jobs no
 * runner (macOS runners run short, and GitHub cancels a job it could not place after about an
 * hour, with no step run), asks GitHub to run the failed jobs again, the ci passed job with them,
 * up to MAX_ATTEMPTS attempts in all. Any other failure is left as it is, for main-watch to report.
 * The release waits for the new attempt (scripts/ci-green.mjs).
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ghApi, MAX_ATTEMPTS, runnerCuts } from "./ci-green.mjs";

/** `{ rerun }` with the names of the jobs to run again, or `{ skip }` with the reason. */
export function decide({ repo, run, attempt, api }) {
  if (run.event !== "push" || run.head_branch !== "main" || run.head_repository?.full_name !== repo)
    return { skip: "not a push to main" };
  if (run.run_attempt !== attempt) return { skip: `the run is at attempt ${run.run_attempt} now, not ${attempt}` };
  if (run.status !== "completed" || run.conclusion !== "failure")
    return { skip: `the run is ${run.status}, ${run.conclusion ?? "no conclusion"}` };
  if (run.run_attempt >= MAX_ATTEMPTS) return { skip: `the run is at its last attempt, ${MAX_ATTEMPTS}` };
  const rerun = runnerCuts({ repo, run, api });
  return rerun.length ? { rerun } : { skip: "a job failed for another reason than a missing runner" };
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
    main();
  } catch (error) {
    console.error(`ci-retry: ${error.message}`);
    process.exit(1);
  }
}
