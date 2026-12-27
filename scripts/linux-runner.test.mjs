import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HEARTBEATS, hb, NOW } from "./linux-runner-heartbeats.mjs";

const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const block = (id) => yml.slice(yml.indexOf(`\n  ${id}:\n`) + 1).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[0];
const LABEL = "turno-linux-self-hosted";
const HOSTED = "ubuntu-latest";
const OWN = "wimo-dev/turno";
const REAL_DATE = spawnSync("bash", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim();
// The two date calls GNU date and the uutils one both read; anything else fails the step's read.
const DATE = `#!/bin/bash
case "$#:$1:$3" in
  1:+%s:) ;;
  3:-d:+%s) [[ "$2" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || exit 1 ;;
  *) exit 1 ;;
esac
exec ${REAL_DATE} "$@"
`;

/** The choose job's script, as GitHub runs it (bash -eo pipefail), with the given environment. */
function choose(env) {
  const script = /\n {8}run: \|\n((?: {10}.*\n)+)/.exec(block("choose"))[1].replace(/^ {10}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "choose-"));
  try {
    const out = join(dir, "output");
    writeFileSync(join(dir, "date"), DATE);
    chmodSync(join(dir, "date"), 0o755);
    const run = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      encoding: "utf8",
      // An env value of undefined leaves the variable out (NOW: the step then reads its own clock).
      env: Object.fromEntries(
        Object.entries({
          PATH: `${dir}:${process.env.PATH}`,
          REPO: OWN,
          NOW: String(NOW),
          GITHUB_OUTPUT: out,
          ...env,
        }).filter(([, value]) => value !== undefined),
      ),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(out, "utf8"), run.stdout);
    const [, runner, reason] = /^runner=(.*)\nreason=(.*)\n$/.exec(run.stdout);
    return { runner, reason };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The reference's event and repository cases: [case, event, head repository, runner].
const CASES = [
  ["our pull request", "pull_request", OWN, LABEL],
  ["merge_group", "merge_group", OWN, LABEL],
  ["fork pull request", "pull_request", "someone/turno", HOSTED],
  ["pull_request_target", "pull_request_target", OWN, HOSTED],
  ["pull request whose head repository was deleted (empty head)", "pull_request", "", HOSTED],
  ["push with the raw (empty) head repository", "push", "", LABEL],
  ["push whose head is somehow another repository", "push", "someone/turno", HOSTED],
  ["an event the box does not take", "schedule", "", HOSTED],
];

test("choose: the heartbeat, the event and the head repository decide the runner", {
  skip: process.platform !== "linux" && "the step reads timestamps with date -d, as on Linux",
}, () => {
  for (const [what, HEARTBEAT, label] of HEARTBEATS)
    assert.equal(choose({ HEARTBEAT, EVENT: "push", HEAD_REPO: OWN }).runner, label ? LABEL : HOSTED, what);
  for (const [what, EVENT, HEAD_REPO, runner] of CASES)
    assert.equal(choose({ HEARTBEAT: hb(10), EVENT, HEAD_REPO }).runner, runner, what);
  assert.deepEqual(choose({ HEARTBEAT: hb(5), EVENT: "push", HEAD_REPO: OWN }), {
    runner: LABEL,
    reason: "box is ready, 6 free slot(s), heartbeat 5 s old",
  });
  // Another repository (a fork's own run) never takes the label, nor a Dependabot pull request.
  assert.equal(choose({ HEARTBEAT: hb(5), EVENT: "push", REPO: "someone/turno" }).runner, HOSTED);
  const theirs = { HEARTBEAT: hb(5), EVENT: "pull_request", REPO: "someone/turno", HEAD_REPO: OWN };
  assert.equal(choose(theirs).runner, HOSTED);
  for (const PR_USER of ["dependabot[bot]", "Dependabot[bot]"])
    assert.deepEqual(choose({ HEARTBEAT: hb(5), EVENT: "pull_request", HEAD_REPO: OWN, PR_USER }), {
      runner: HOSTED,
      reason: "a Dependabot pull request",
    });
  assert.equal(choose({ HEARTBEAT: hb(5), EVENT: "pull_request", HEAD_REPO: OWN, PR_USER: "someone" }).runner, LABEL);
  // Without NOW the step runs date +%s, through the same date.
  const now = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000).toISOString().replace(".000", "");
  const live = JSON.stringify({ ts: now, state: "ready", free: 6, slots: 6 });
  assert.equal(choose({ HEARTBEAT: live, EVENT: "push", HEAD_REPO: OWN, NOW: undefined }).runner, LABEL);
});

test("choose: no token, no checkout, its inputs through env only", () => {
  const job = block("choose");
  assert.match(job, /\n {4}runs-on: ubuntu-latest\n {4}timeout-minutes: 5\n {4}permissions: \{\}\n/);
  assert.doesNotMatch(job, /uses:|secrets\.|github\.token/);
  const env = [...job.matchAll(/^ {10}([A-Z_]+): (.*)$/gm)].map((m) => `${m[1]}: ${m[2]}`);
  assert.deepEqual(env, [
    "HEARTBEAT: ${{ vars.LINUX_RUNNER_HEARTBEAT }}",
    "REPO: ${{ github.repository }}",
    "HEAD_REPO: ${{ github.event.pull_request.head.repo.full_name }}",
    "EVENT: ${{ github.event_name }}",
    "PR_USER: ${{ github.event.pull_request.user.login }}",
  ]);
  // Every event that runs a Linux job, the merge queue's included, and no other.
  assert.match(
    job,
    /\n {4}if: github\.event_name == 'push' \|\| github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'\n/,
  );
  assert.doesNotMatch(job.slice(job.indexOf("run: |")), /\$\{\{/, "nothing is expanded inside run:");
});

test("choose: the Linux jobs follow it, and keep ubuntu-latest in their matrix", () => {
  for (const id of ["macos-scope", "browser", "check", "turno-input", "pull-request"]) {
    assert.match(block(id), /\n {4}needs: (choose|\[choose, [^\]]+\])\n/, id);
    const runsOn = /\n {4}runs-on: (.*)\n/.exec(block(id))[1];
    const want =
      id === "browser"
        ? "matrix.os == 'ubuntu-latest' && needs.choose.outputs.runner || matrix.os"
        : "needs.choose.outputs.runner";
    assert.equal(runsOn, `\${{ ${want} }}`, id);
  }
  for (const list of block("browser").matchAll(/'(\[\s*\{[^']*\])'/g))
    for (const entry of JSON.parse(list[1])) assert.equal(entry.os, HOSTED);
  // The nightly and a plain run by hand have no choose job, and ci passed runs even in a cancelled run.
  for (const id of ["macos-commit", "macos-passed", "ci-passed"])
    assert.match(block(id), /\n {4}runs-on: ubuntu-latest\n/, id);
});

test("choose: the required checks, and its own, keep their names", () => {
  const names = [...yml.matchAll(/^ {4}name: (.*)$/gm)].map((m) => m[1]);
  for (const name of ["check (ubuntu-latest, node ${{ matrix.node }})", "turno-input (linux)", "pull request rules"])
    assert.ok(names.includes(name), name);
  assert.match(block("check"), /\n {8}node: \[22, 24, 26\]\n/);
  assert.match(block("choose"), /\n {4}name: choose linux runner\n/);
});
