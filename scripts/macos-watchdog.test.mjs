import assert from "node:assert/strict";
import { test } from "node:test";
import { TITLE, WINDOW_HOURS, watchdog } from "./macos-watchdog.mjs";

const repo = "wimo-dev/turno";
const NOW = 1_800_000_000_000;
const runUrl = "https://github.com/wimo-dev/turno/actions/runs/1";
const BOT = { login: "github-actions[bot]" };
const macos = (conclusion) => ({ name: "browser (macos-latest, node 24, 2/3)", conclusion });
const linux = { name: "browser (ubuntu-latest, node 24, 1/2)", conclusion: "success" };
const run = (id, event, fields = {}) => ({
  id,
  event,
  head_branch: "main",
  head_repository: { full_name: repo },
  html_url: `https://github.com/${repo}/actions/runs/${id}`,
  display_title: "ci",
  status: "completed",
  actor: { login: "someone" },
  triggering_actor: { login: "someone" },
  ...fields,
});
/** The watchdog's own dispatch: by the bot, with ci's plain name. */
const own = (id, status) => run(id, "workflow_dispatch", { actor: BOT, triggering_actor: BOT, status });
const issue = (number, fields = {}) => ({ number, title: TITLE, user: BOT, ...fields });

/**
 * A fake API: the runs of each event, each run's jobs and the open issues, returned as given (the
 * creator filter is not applied, so the script's own check on the author is what the tests see).
 */
function check({ schedule = [], dispatch = [], jobs = {}, issues = [] } = {}) {
  const paths = [];
  const calls = [];
  const api = (path) => {
    paths.push(path);
    if (path.includes("/workflows/ci.yml/runs?event=schedule&")) return { workflow_runs: schedule };
    if (path.includes("/workflows/ci.yml/runs?event=workflow_dispatch&")) return { workflow_runs: dispatch };
    const id = /\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/.exec(path)?.[1];
    if (id) return { jobs: jobs[id] ?? [] };
    if (path === `repos/${repo}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100`) return issues;
    throw new Error(`unexpected ${path}`);
  };
  const gh = (args) => {
    calls.push(args);
    return args[1] === `repos/${repo}/issues` ? JSON.stringify({ number: 42 }) : "";
  };
  return { said: watchdog({ repo, now: NOW, api, gh, runner: "github", runUrl }), paths, calls };
}

const DISPATCH = ["workflow", "run", "ci.yml", "--repo", repo, "--ref", "refs/heads/main", "-f", "macos_runner=github"];
const body = `No ci run on main, started by the schedule or by hand, ran the macOS jobs in the last ${WINDOW_HOURS} hours. This check ran ci on main by hand, on the github macOS runner: ${runUrl}`;
const opened = ["api", `repos/${repo}/issues`, "-f", `title=${TITLE}`, "-f", `body=${body}`];
const commented = (number) => ["api", `repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`];

test("macos watchdog: any recent run that ran macOS means no issue and no dispatch", () => {
  for (const fields of [{ schedule: [run(7, "schedule")] }, { dispatch: [run(7, "workflow_dispatch")] }]) {
    for (const conclusion of ["success", "failure", "cancelled", null]) {
      const seen = check({ ...fields, jobs: { 7: [linux, macos(conclusion)] } });
      assert.deepEqual(seen.said, { ran: `https://github.com/${repo}/actions/runs/7` });
      assert.deepEqual(seen.calls, []);
    }
  }
  // A newer run whose macOS parts were left out, then an older one that ran them.
  const two = check({
    dispatch: [run(8, "workflow_dispatch"), run(7, "workflow_dispatch")],
    jobs: { 8: [linux, macos("skipped")], 7: [macos("success")] },
  });
  assert.deepEqual(two.said, { ran: `https://github.com/${repo}/actions/runs/7` });
  // The runs are asked for since 26 hours before now, on main.
  const since = new Date(NOW - 26 * 3_600_000).toISOString().replace(".000Z", "Z");
  const created = encodeURIComponent(`>=${since}`);
  assert.equal(
    two.paths[0],
    `repos/${repo}/actions/workflows/ci.yml/runs?event=schedule&branch=main&created=${created}&per_page=100`,
  );
});

test("macos watchdog: none in 26 hours runs ci on main by hand, then opens the issue", () => {
  for (const fields of [
    {},
    // A run whose macOS parts were left out, another event's, another branch's, another repository's.
    { dispatch: [run(7, "workflow_dispatch")], jobs: { 7: [linux, macos("skipped")] } },
    { dispatch: [run(10, "push")], jobs: { 10: [macos("success")] } },
    { dispatch: [run(8, "workflow_dispatch", { head_branch: "feature" })], jobs: { 8: [macos("success")] } },
    {
      schedule: [run(9, "schedule", { head_repository: { full_name: "someone/turno" } })],
      jobs: { 9: [macos("success")] },
    },
    // Another title, the title on a pull request, or on someone else's issue: not the watchdog's issue.
    {
      issues: [
        issue(4, { title: "something else" }),
        issue(5, { pull_request: {} }),
        issue(6, { user: { login: "someone" } }),
      ],
    },
  ]) {
    const seen = check(fields);
    assert.deepEqual(seen.said, { issue: 42 });
    assert.deepEqual(seen.calls, [DISPATCH, opened]);
  }
  assert.doesNotMatch(TITLE, /\d/, "the issue title has no date");
});

test("macos watchdog: its own finished run does not count, and the open issue gets a comment", () => {
  // Day one dispatched; on day two only that run is in the window, finished: it dispatches again.
  const day2 = check({
    dispatch: [own(7, "completed")],
    jobs: { 7: [macos("success")] },
    issues: [issue(31), issue(30)],
  });
  assert.deepEqual(day2.said, { issue: 31 });
  assert.deepEqual(day2.calls, [DISPATCH, commented(31)]);
  // Not yet completed, it counts: a rerun the same day does not dispatch twice.
  for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
    const rerun = check({ dispatch: [own(7, status)], jobs: { 7: [macos(null)] } });
    assert.deepEqual(rerun.calls, [], status);
  }
  // A release's run by the bot counts: it carries the version commit in its name.
  const release = run(7, "workflow_dispatch", {
    actor: BOT,
    triggering_actor: BOT,
    display_title: `ci macos for ${"a".repeat(40)}`,
  });
  assert.deepEqual(check({ dispatch: [release], jobs: { 7: [macos("success")] } }).calls, []);
  // The bot's rerun of a person's dispatch keeps the person as actor: it counts.
  const retried = run(7, "workflow_dispatch", { triggering_actor: BOT });
  assert.deepEqual(check({ dispatch: [retried], jobs: { 7: [macos("success")] } }).calls, []);
  // A schedule run is never the watchdog's own, even with the bot as actor and ci's plain name.
  const nightly = run(7, "schedule", { actor: BOT, triggering_actor: BOT });
  assert.deepEqual(check({ schedule: [nightly], jobs: { 7: [macos("success")] } }).calls, []);
});
