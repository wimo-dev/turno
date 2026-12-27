/**
 * The nightly's watchdog, run once a day by flake-quarantine-warn.yml, whose schedule fires. When no
 * ci run on main started by the schedule or by hand (NIGHTLY_EVENTS) ran the macOS jobs in the last
 * WINDOW_HOURS, it runs ci on main by hand, as the nightly would (without a sha input, so the macos
 * job tests main's head, on the runner MACOS_RUNNER names), then says so in an issue: the open
 * one, or a new one. A macOS job that ran counts even when it failed or was cancelled, and so does a
 * release's run (`ci macos for <sha>`), which tests the version commit: either shows the schedule
 * or a person ran macOS. So does a macOS job that never got a runner. The watchdog's own finished
 * run (dispatched by the bot, so its actor is the bot) does not count, or it would act every other
 * day; one not yet completed does, so a rerun of the workflow the same day does not dispatch twice.
 * A rerun after a failed comment finds that dispatch and stays silent; the first attempt stays red.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { macosRunnerInput, NIGHTLY_EVENTS } from "./ci-green.mjs";

/** A day and some slack: the nightly may start late. */
export const WINDOW_HOURS = 26;
export const TITLE = "The nightly macOS run did not run";
const BOT = "github-actions[bot]";

/** Whether a run's jobs include a macOS part that ran (or is running), not one left out. */
export const ranMacos = (jobs) =>
  jobs.some((job) => job.name.startsWith("browser (macos-latest") && job.conclusion !== "skipped");

/**
 * A run this watchdog started (by GITHUB_TOKEN, so its actor is the bot, with ci's plain name) and
 * that ended. Not `triggering_actor`: a bot rerun of a person's dispatch keeps the person as actor.
 */
const ownFinished = (run) =>
  run.event === "workflow_dispatch" &&
  run.actor?.login === BOT &&
  run.display_title === "ci" &&
  run.status === "completed";

/**
 * Reads the runs through `api(path)` and acts through `gh(args)`. Returns what it found or did:
 * `{ ran }` with the run that ran macOS, or `{ issue }` after it ran ci on main by hand.
 */
export function watchdog({ repo, now, api, gh, runner, runUrl }) {
  const since = new Date(now - WINDOW_HOURS * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z");
  for (const event of NIGHTLY_EVENTS) {
    const query = `event=${event}&branch=main&created=${encodeURIComponent(`>=${since}`)}&per_page=100`;
    const runs = api(`repos/${repo}/actions/workflows/ci.yml/runs?${query}`).workflow_runs.filter(
      (run) =>
        run.event === event &&
        run.head_branch === "main" &&
        run.head_repository?.full_name === repo &&
        !ownFinished(run),
    );
    for (const run of runs) {
      const { jobs } = api(`repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
      if (ranMacos(jobs)) return { ran: run.html_url };
    }
  }
  gh(["workflow", "run", "ci.yml", "--repo", repo, "--ref", "refs/heads/main", "-f", `macos_runner=${runner}`]);
  const open = api(`repos/${repo}/issues?state=open&creator=${encodeURIComponent(BOT)}&per_page=100`).filter(
    (issue) => !issue.pull_request && issue.user?.login === BOT && issue.title === TITLE,
  );
  const body =
    `No ci run on main, started by the schedule or by hand, ran the macOS jobs in the last ${WINDOW_HOURS} ` +
    `hours. This check ran ci on main by hand, on the ${runner} macOS runner: ${runUrl}`;
  if (open.length) {
    gh(["api", `repos/${repo}/issues/${open[0].number}/comments`, "-f", `body=${body}`]);
    return { issue: open[0].number };
  }
  return {
    issue: JSON.parse(gh(["api", `repos/${repo}/issues`, "-f", `title=${TITLE}`, "-f", `body=${body}`])).number,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: server, GITHUB_RUN_ID: id, MACOS_RUNNER } = process.env;
  if (!repo || !server || !id) throw new Error("GITHUB_REPOSITORY, GITHUB_SERVER_URL and GITHUB_RUN_ID must be set");
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8" });
  const said = watchdog({
    repo,
    now: Date.now(),
    api: (path) => JSON.parse(gh(["api", path])),
    gh,
    runner: macosRunnerInput(MACOS_RUNNER),
    runUrl: `${server}/${repo}/actions/runs/${id}`,
  });
  console.log(
    said.ran
      ? `macOS ran on main within ${WINDOW_HOURS} hours: ${said.ran}`
      : `no macOS run on main within ${WINDOW_HOURS} hours: ran ci on main by hand, issue ${said.issue}`,
  );
}
