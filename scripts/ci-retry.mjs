/**
 * ci-retry.yml: when a ci run on main failed only because GitHub gave some of its jobs no runner
 * (macOS runners run short, and GitHub cancels a job it could not place after 15 minutes to an
 * hour, with no step run), asks GitHub to run the failed jobs again, the ci passed or macos passed
 * job with them, up to MAX_ATTEMPTS attempts in all. The runs on main are a push's (Linux and
 * Windows) and the nightly's or one by hand (macOS). A push's run is retried only while it still
 * matters: the one of main's tip, or of a commit a release is waiting on (scripts/ci-green.mjs
 * waits for the new attempt); a newer push's run covers an older commit. A nightly run is always
 * retried: a release may take its macOS from it. Any other failure is left as it is. main-watch
 * still reports the cut attempt.
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ghApi, MAX_ATTEMPTS, NIGHTLY_EVENTS, runnerCuts } from "./ci-green.mjs";

const WAITING = ["queued", "in_progress", "waiting", "requested", "pending"];

/** Whether the run's commit is main's tip, or a release run of it has not finished. */
function stillMatters({ repo, run, api }) {
  if (api(`repos/${repo}/git/ref/heads/main`).object?.sha === run.head_sha) return true;
  const query = `head_sha=${run.head_sha}&event=push&per_page=20`;
  return api(`repos/${repo}/actions/workflows/release.yml/runs?${query}`).workflow_runs.some((release) =>
    WAITING.includes(release.status),
  );
}

/** `{ rerun }` with the names of the jobs to run again, or `{ skip }` with the reason. */
export function decide({ repo, run, attempt, api }) {
  const onMain = run.head_branch === "main" && run.head_repository?.full_name === repo;
  if (!onMain || !(run.event === "push" || NIGHTLY_EVENTS.includes(run.event)))
    return { skip: "not a push to main, nor a nightly run on main" };
  if (run.run_attempt !== attempt) return { skip: `the run is at attempt ${run.run_attempt} now, not ${attempt}` };
  if (run.status !== "completed" || run.conclusion !== "failure")
    return { skip: `the run is ${run.status}, ${run.conclusion ?? "no conclusion"}` };
  if (run.run_attempt >= MAX_ATTEMPTS) return { skip: `the run is at its last attempt, ${MAX_ATTEMPTS}` };
  const rerun = runnerCuts({ repo, run, api });
  if (!rerun.length) return { skip: "a job failed for another reason than a missing runner" };
  if (run.event === "push" && !stillMatters({ repo, run, api }))
    return { skip: "a newer push to main has its own run, and no release waits on this one" };
  return { rerun };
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
