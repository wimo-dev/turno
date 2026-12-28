import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { approveVersionRuns, BOT, VERSION_BRANCH, versionRun, waiting } from "./approve-version-runs.mjs";

const HOME_REPO = "wimo-dev/turno";
const head = "a".repeat(40);
/** A run of the version pull request as the API shows it while it waits for approval. */
const run = (fields) => ({
  id: 1,
  name: "ci",
  event: "pull_request",
  status: "completed",
  conclusion: "action_required",
  head_sha: head,
  head_branch: VERSION_BRANCH,
  head_repository: { full_name: HOME_REPO },
  actor: { login: BOT },
  triggering_actor: { login: BOT },
  html_url: "https://example.test/run",
  ...fields,
});

test("version runs must belong to the active repository under either name", () => {
  for (const repo of ["wimo-dev/turno", "wimo-dev/turno-browser", "someone/turno"]) {
    const candidate = run({ head_repository: { full_name: repo } });
    assert.equal(versionRun(candidate, repo), repo !== "someone/turno");
    assert.equal(versionRun(candidate, HOME_REPO), repo === HOME_REPO);
  }
});

test("only the version pull request's own runs match: repository, branch and actor all at once", () => {
  assert.equal(versionRun(run(), HOME_REPO), true);
  // A fork that names its branch changeset-release/main is refused, whoever opened it.
  assert.equal(versionRun(run({ head_repository: { full_name: "someone/turno" } }), HOME_REPO), false);
  assert.equal(
    versionRun(run({ head_repository: { full_name: "someone/turno" }, actor: { login: "someone" } }), HOME_REPO),
    false,
  );
  assert.equal(versionRun(run({ head_repository: null }), HOME_REPO), false);
  // The right repository, but another branch or another actor.
  assert.equal(versionRun(run({ head_branch: "changeset-release/main-x" }), HOME_REPO), false);
  assert.equal(versionRun(run({ head_branch: "feature" }), HOME_REPO), false);
  assert.equal(versionRun(run({ actor: { login: "someone" } }), HOME_REPO), false);
  assert.equal(versionRun(run({ triggering_actor: { login: "someone" } }), HOME_REPO), false);
  assert.equal(versionRun(run({ actor: { login: "github-actions" } }), HOME_REPO), false);
  // Another event on the same branch.
  assert.equal(versionRun(run({ event: "pull_request_target" }), HOME_REPO), false);
  assert.equal(waiting(run()), true);
  assert.equal(waiting(run({ conclusion: "success" })), false);
});

/** An API with the open pull requests `pulls` and the runs `runs()` of the head; approvals go to `posted`. */
function fakeApi(runs, pulls = [{ head: { sha: head, repo: { full_name: HOME_REPO } } }]) {
  const posted = [];
  const asked = [];
  const api = (path) => {
    asked.push(path);
    if (path.startsWith(`repos/${HOME_REPO}/pulls?`)) return pulls;
    if (path.startsWith(`repos/${HOME_REPO}/actions/runs?`)) return { workflow_runs: runs() };
    throw new Error(`no answer for ${path}`);
  };
  return { api, approve: (path) => posted.push(path), posted, asked };
}
const quiet = { log: () => {} };
/** A clock that only moves when the script pauses. */
function clock() {
  const at = { t: 0 };
  const pause = async (ms) => {
    at.t += ms;
  };
  return { at, now: () => at.t, pause };
}

test("approves the waiting runs of the head that match, and leaves the rest for a person", async () => {
  const fork = run({ id: 3, head_repository: { full_name: "someone/turno" } });
  const done = run({ id: 4, conclusion: "success" });
  const older = run({ id: 5, head_sha: "b".repeat(40) });
  const fake = fakeApi(() => [run({ id: 1 }), run({ id: 2, name: "docs" }), fork, done, older]);
  const said = await approveVersionRuns({ repo: HOME_REPO, ...fake, ...clock(), ...quiet });
  assert.deepEqual(fake.posted, [
    `repos/${HOME_REPO}/actions/runs/1/approve`,
    `repos/${HOME_REPO}/actions/runs/2/approve`,
  ]);
  assert.match(said, /3 run\(s\) of the version pull request at a{40}: 2 approved; 1 other run\(s\) left for a person/);
  assert.match(fake.asked[0], /pulls\?head=wimo-dev:changeset-release%2Fmain&state=open$/);
  assert.match(fake.asked[1], new RegExp(`head_sha=${head}&`));
});

test("waits for the head's runs to show, and fails when none does", async () => {
  let calls = 0;
  const first = clock();
  const later = fakeApi(() => (++calls < 3 ? [] : [run()]));
  await approveVersionRuns({ repo: HOME_REPO, ...later, ...first, ...quiet });
  assert.equal(later.posted.length, 1);
  // Shown at 30 seconds, then a quiet minute.
  assert.equal(first.at.t, 90_000);
  const never = fakeApi(() => []);
  await assert.rejects(
    approveVersionRuns({ repo: HOME_REPO, ...never, ...clock(), ...quiet }),
    /no run of the version pull request's head a{40} showed in 5 minutes/,
  );
  assert.deepEqual(never.posted, []);
  // Only a fork's run of that branch: refused, and the wait goes on until it fails.
  const fork = run({ id: 9, head_repository: { full_name: "someone/turno" } });
  const forkOnly = fakeApi(() => [fork]);
  await assert.rejects(
    approveVersionRuns({ repo: HOME_REPO, ...forkOnly, ...clock(), ...quiet }),
    /showed in 5 minutes/,
  );
  assert.deepEqual(forkOnly.posted, []);
});

test("keeps polling while runs arrive one after another, and approves each version run as it shows", async () => {
  const fork = run({ id: 9, head_repository: { full_name: "someone/turno" } });
  // A fork's run first, then the version pull request's ci, then two more of its workflows.
  const arrivals = [
    [fork],
    [fork, run({ id: 1 })],
    [fork, run({ id: 1 })],
    [fork, run({ id: 1 }), run({ id: 2, name: "docs" })],
  ];
  let calls = 0;
  const lastly = [...arrivals.at(-1), run({ id: 3, name: "install" })];
  const fake = fakeApi(() => arrivals[calls++] ?? lastly);
  const time = clock();
  const said = await approveVersionRuns({ repo: HOME_REPO, ...fake, ...time, ...quiet });
  assert.deepEqual(
    fake.posted,
    [1, 2, 3].map((id) => `repos/${HOME_REPO}/actions/runs/${id}/approve`),
  );
  assert.match(said, /3 run\(s\) of the version pull request at a{40}: 3 approved; 1 other run\(s\) left for a person/);
  // The last run showed at 60 seconds (the fifth read), and a quiet minute followed.
  assert.equal(time.at.t, 120_000);
});

test("does nothing without an open version pull request of this repository, or in another repository", async () => {
  const none = fakeApi(() => [run()], []);
  assert.equal(await approveVersionRuns({ repo: HOME_REPO, ...none, ...quiet }), "no version pull request is open");
  const forked = fakeApi(() => [run()], [{ head: { sha: head, repo: { full_name: "someone/turno" } } }]);
  assert.equal(await approveVersionRuns({ repo: HOME_REPO, ...forked, ...quiet }), "no version pull request is open");
  assert.deepEqual([...none.posted, ...forked.posted], []);
  await assert.rejects(
    approveVersionRuns({ repo: "someone/turno", ...fakeApi(() => [run()]), ...quiet }),
    /only wimo-dev\/turno/,
  );
});

test("release.yml: the approve job runs after version, only in this repository, with actions: write alone", () => {
  const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const header = "\n  approve-version-runs:\n";
  const job = yml.slice(yml.indexOf(header) + header.length).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
  assert.match(job, /\n {4}needs: version\n/);
  assert.match(
    job,
    /\n {4}if: needs\.version\.outputs\.has-changesets == 'true' && \(github\.repository == 'wimo-dev\/turno' \|\| github\.repository == 'wimo-dev\/turno-browser'\)\n/,
  );
  const permissions = /\n {4}permissions:\n((?: {6}.*\n)+)/.exec(job)[1].trim().split("\n");
  assert.deepEqual(
    permissions.map((line) => line.trim().split(":")[0]),
    ["actions", "contents", "pull-requests"],
  );
  assert.match(job, /\n {6}actions: write #/);
  assert.match(job, /\n {6}contents: read #/);
  assert.match(job, /\n {6}pull-requests: read #/);
  // No install and no project code: only the script, which imports Node's own modules.
  assert.doesNotMatch(job, /pnpm|npm install/);
  assert.match(job, /\n {8}run: node scripts\/approve-version-runs\.mjs\n/);
});
