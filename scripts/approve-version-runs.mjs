#!/usr/bin/env node
// Approves the workflow runs of the version pull request (release.yml's approve job). The
// changesets action pushes that branch with the workflow token, so its pull_request runs have
// github-actions[bot] as actor and wait on the repository's approval for outside contributors
// (conclusion action_required, no job, no environment): POST /actions/runs/{id}/approve starts
// them. A run is approved only when all of these hold (versionRun):
//   - its head repository matches the active repository, never a fork's,
//   - its head branch is changeset-release/main,
//   - its actor and the actor that triggered it are github-actions[bot].
// A branch name alone never counts, since a fork can name its branch the same. Every other run
// keeps the fork policy and waits for a person.
//   node scripts/approve-version-runs.mjs
// It reads the version pull request's head and, every 15 seconds for up to 5 minutes, the runs of
// that head: it approves those that wait and match. The workflows of a push do not show at once,
// so it stops only once a run of the version pull request was seen and no new run of the head
// showed for a minute (or at the 5 minutes). Refused runs alone do not end the wait. No version
// pull request open: nothing to do. No run of the version pull request in 5 minutes: it fails,
// so a missing run is seen.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const HOME_REPOS = new Set(["wimo-dev/turno", "wimo-dev/turno-browser"]);
export const VERSION_BRANCH = "changeset-release/main";
export const BOT = "github-actions[bot]";
const POLL_MS = 15_000;
const WAIT_MS = 5 * 60_000;
const QUIET_MS = 60_000;

/** A run waiting for the outside contributor approval. */
export const waiting = (run) => run.conclusion === "action_required" || run.status === "action_required";

/** Whether `run` is the version pull request's own, by all three conditions. */
export function versionRun(run, repo) {
  return (
    run.event === "pull_request" &&
    HOME_REPOS.has(repo) &&
    run.head_repository?.full_name === repo &&
    run.head_branch === VERSION_BRANCH &&
    run.actor?.login === BOT &&
    run.triggering_actor?.login === BOT
  );
}

/** `gh api` as JSON, with `method` (an approval is an empty POST). */
function ghApi(path, method = "GET") {
  const out = execFileSync("gh", ["api", "--method", method, path], { encoding: "utf8" });
  return out.trim() ? JSON.parse(out) : {};
}

/** Approves the waiting runs of the version pull request's head; returns what it did. */
export async function approveVersionRuns({
  repo,
  api = ghApi,
  approve = (path) => ghApi(path, "POST"),
  pause = sleep,
  now = Date.now,
  log = console.log,
}) {
  if (!HOME_REPOS.has(repo))
    throw new Error(`only ${[...HOME_REPOS].join(" or ")} approves its version pull request's runs, not ${repo}`);
  const owner = repo.split("/")[0];
  const pulls = api(`repos/${repo}/pulls?head=${owner}:${encodeURIComponent(VERSION_BRANCH)}&state=open`);
  const head = pulls.find((pr) => pr.head?.repo?.full_name === repo)?.head.sha;
  if (!head) return "no version pull request is open";
  const query = `branch=${encodeURIComponent(VERSION_BRANCH)}&event=pull_request&head_sha=${head}&per_page=100`;
  const seen = new Set();
  const approved = new Set();
  const refused = new Set();
  let ours = 0;
  const deadline = now() + WAIT_MS;
  let lastNew = now();
  for (;;) {
    const runs = api(`repos/${repo}/actions/runs?${query}`).workflow_runs.filter((run) => run.head_sha === head);
    for (const run of runs.filter((run) => !seen.has(run.id))) {
      seen.add(run.id);
      lastNew = now();
      if (versionRun(run, repo)) ours += 1;
    }
    for (const run of runs.filter((run) => waiting(run) && !approved.has(run.id) && !refused.has(run.id))) {
      if (!versionRun(run, repo)) {
        log(`left for a person: ${run.name} ${run.html_url}`);
        refused.add(run.id);
        continue;
      }
      approve(`repos/${repo}/actions/runs/${run.id}/approve`);
      approved.add(run.id);
      log(`approved: ${run.name} ${run.html_url}`);
    }
    const said = `${ours} run(s) of the version pull request at ${head}: ${approved.size} approved; ${refused.size} other run(s) left for a person`;
    if (ours && now() - lastNew >= QUIET_MS) return said;
    if (now() + POLL_MS > deadline) {
      if (ours) return said;
      throw new Error(`no run of the version pull request's head ${head} showed in ${WAIT_MS / 60_000} minutes`);
    }
    await pause(POLL_MS);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  approveVersionRuns({ repo: process.env.GITHUB_REPOSITORY })
    .then((said) => console.log(said))
    .catch((error) => {
      console.error(`approve-version-runs: ${error.message}`);
      process.exit(1);
    });
}
