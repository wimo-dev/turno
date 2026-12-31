import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WINDOWS_PART } from "./ci-green.mjs";
import {
  backlogReports,
  COMMIT_JOB,
  comment,
  failedTests,
  headline,
  LABELS,
  nightlyHeadline,
  SHA_CHECKS,
} from "./main-watch.mjs";

test("keeps distinct Vitest names through runner and workspace prefixes, and a file that failed with no test named", () => {
  const name = "test/x.test.ts > describe > it";
  const stamp = new Date(0).toISOString();
  const log = [
    " FAIL  test/y.test.ts > other",
    `${stamp} packages/browser test:  \x1b[31mFAIL\x1b[0m  ${name}`,
    ` FAIL  ${name}`,
    " FAIL  test/x.test.ts",
    " FAIL  test/z.test.ts [ test/z.test.ts ]",
    "stdout: FAIL  test/y.test.ts > output",
    "AssertionError: expected something else",
  ];
  assert.deepEqual(failedTests(log.join("\r\n")), ["test/y.test.ts > other", name, "test/z.test.ts"]);
});

test("names a retried test once, without the attempts Vitest lists after it", () => {
  const name = "test/q.test.ts > retried > twice";
  const log = [
    ` FAIL  ${name} (initial run, 1st retry)`,
    ` FAIL  ${name} (initial run)`,
    ` FAIL  ${name} (1st retry)`,
    ` FAIL  ${name} (2 times in 2nd retry of 1st repeat)`,
    " FAIL  test/q.test.ts > keeps (its own) brackets",
  ];
  assert.deepEqual(failedTests(log.join("\n")), [name, "test/q.test.ts > keeps (its own) brackets"]);
});

test("main-watch: reports a failed push, nightly or by-hand run on main, and names the macOS ones", () => {
  const yml = readFileSync(new URL("../.github/workflows/main-watch.yml", import.meta.url), "utf8");
  const when = yml.split("    if: >-\n")[1].split("\n    runs-on:")[0];
  for (const event of ["push", "schedule", "workflow_dispatch"])
    assert.match(when, new RegExp(`github\\.event\\.workflow_run\\.event == '${event}'`), event);
  const run = { html_url: "https://example.test/run", head_sha: "abcdef1234567890" };
  assert.equal(headline({ ...run, event: "push" }), "[CI run](https://example.test/run) failed on main at `abcdef1`.");
  assert.equal(
    headline({ ...run, event: "schedule" }),
    "[CI run](https://example.test/run) (schedule, macOS and Windows) failed on main at `abcdef1`.",
  );
  assert.match(
    headline({ ...run, event: "workflow_dispatch" }),
    /\(workflow_dispatch, macOS and Windows\) failed on main at `abcdef1`/,
  );
  // A run by hand for a commit names that commit, not main's head.
  const forV = { ...run, event: "workflow_dispatch", display_title: `ci macos for ${"1".repeat(40)}` };
  assert.equal(
    headline(forV),
    "[CI run](https://example.test/run) (workflow_dispatch, macOS and Windows) failed for `1111111`, run by hand on main.",
  );
  // Only a run by hand, and only a full commit id, names a commit; otherwise main's head.
  for (const title of ["ci macos for 1111111", `ci macos for ${"1".repeat(41)}`, `x ${forV.display_title}`])
    assert.match(headline({ ...forV, display_title: title }), /failed on main at `abcdef1`\.$/, title);
  assert.match(headline({ ...forV, event: "push" }), /failed on main at `abcdef1`\.$/);
  // A sha the dispatched commit job refused, at either check, ran no macOS or Windows.
  const refusedText =
    "[CI run](https://example.test/run) (workflow_dispatch) ran no macOS or Windows: its sha input was refused, not a full commit id on main.";
  const macosCommit = (failedStep) => ({
    name: "dispatched commit",
    conclusion: "failure",
    steps: ["Set up job", "Run actions/checkout", ...SHA_CHECKS].map((name) => ({
      name,
      conclusion: name === failedStep ? "failure" : "success",
    })),
  });
  for (const check of SHA_CHECKS) assert.equal(headline(forV, [macosCommit(check)]), refusedText, check);
  // It failed elsewhere (the checkout of main's history), or passed and a macOS part failed: a failure.
  assert.match(headline(forV, [macosCommit("Run actions/checkout")]), /failed for `1111111`/);
  const browser = {
    name: "browser (macos-latest, node 24, 1/3)",
    conclusion: "failure",
    steps: [{ name: "On main", conclusion: "failure" }],
  };
  assert.match(headline(forV, [{ name: "dispatched commit", conclusion: "success" }, browser]), /failed for `1111111`/);
  // The two checks are the steps ci.yml's dispatched commit job has.
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = /\n {2}macos-commit:\n[\s\S]*?(?=\n {2}\S)/.exec(ci)?.[0] ?? "";
  for (const check of SHA_CHECKS) assert.match(job, new RegExp(`\\n {6}- name: ${check}\\n`), check);
});

test("main-watch: the comment heads with the headline and lists failed jobs with their failing tests", () => {
  const run = { html_url: "https://example.test/run", head_sha: "abcdef1234567890", event: "push" };
  const steps = [{ name: "test", conclusion: "failure" }];
  const jobs = [
    { id: 1, name: "check", conclusion: "success", steps },
    { id: 2, name: "test (ubuntu)", conclusion: "failure", steps },
    { id: 3, name: "test (windows)", conclusion: "failure", steps },
    { id: 4, name: "browser", conclusion: "cancelled", steps: [] },
  ];
  const logOf = (id) => {
    if (id === 3) throw new Error("gone");
    return "FAIL test/a.test.ts > breaks\n";
  };
  assert.deepEqual(comment(run, jobs, logOf), {
    lines: [
      "[CI run](https://example.test/run) failed on main at `abcdef1`.",
      "",
      "- test (ubuntu): failed",
      "",
      "        test/a.test.ts > breaks",
      "",
      "- test (windows): failed",
      "",
      "  its log could not be read",
      "",
      "- browser: cancelled (no logs)",
    ],
    unread: ["test (windows): gone"],
  });
  // A refused sha heads the comment as such.
  const dispatched = { ...run, event: "workflow_dispatch", display_title: `ci macos for ${"1".repeat(40)}` };
  const refused = {
    id: 5,
    name: "dispatched commit",
    conclusion: "failure",
    steps: [{ name: "On main", conclusion: "failure" }],
  };
  assert.match(comment(dispatched, [refused], logOf).lines[0], /ran no macOS or Windows: its sha input was refused/);
});

test("main-watch: names the failed static step of build on main", () => {
  const run = { html_url: "https://example.test/run", head_sha: "abcdef1234567890", event: "push" };
  const jobs = [
    {
      id: 1,
      name: "build",
      conclusion: "failure",
      steps: [
        { name: "Static typecheck", conclusion: "success" },
        { name: "Static Biome", conclusion: "failure" },
        { name: "Static knip", conclusion: "skipped" },
      ],
    },
  ];
  const result = comment(run, jobs, () => {
    throw new Error("build log should not be needed");
  });
  assert.deepEqual(result.lines.slice(2), ["- build: failed", "", "        Static Biome"]);
  assert.deepEqual(result.unread, []);
});

test("main-watch: a nightly's Windows failures go apart, on the windows backlog issue", () => {
  const job = (name, conclusion = "failure") => ({ id: name.length, name, conclusion, steps: [{ name: "x" }] });
  const win = job("browser on windows (node 22, 1/2)");
  const linux = job("browser (ubuntu-latest, node 22, 1/2)");
  const mac = job("browser (macos-latest, node 24, 2/3)", "cancelled");
  const reports = (jobs) => backlogReports(jobs).map((r) => [r.title, r.labels, r.jobs.map((j) => j.name)]);
  // Only Windows failed: only the windows issue, which says it is lowest priority.
  assert.deepEqual(reports([win, job("check", "success")]), [
    ["The nightly Windows run failed", ["backlog", "windows"], [win.name]],
  ]);
  assert.match(backlogReports([win])[0].intro, /^Windows support is in beta\. Lowest priority/);
  // Anything else failed: its own backlog issue, without the windows label.
  assert.deepEqual(reports([linux, mac]), [["The nightly full suite failed", ["backlog"], [linux.name, mac.name]]]);
  // Both: each side on its own issue.
  assert.deepEqual(
    reports([linux, win]).map(([title, labels]) => [title, labels]),
    [
      ["The nightly full suite failed", ["backlog"]],
      ["The nightly Windows run failed", ["backlog", "windows"]],
    ],
  );
  assert.deepEqual(reports([job("check", "success"), job("x", "skipped")]), []);
  assert.deepEqual(Object.keys(LABELS), ["backlog", "windows"]);
  // The prefix is the one ci.yml's windows job names its parts with.
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const windowsJob = /\n {2}windows:\n(?:.*\n)*? {4}name: (.*)\n/.exec(ci)?.[1] ?? "";
  assert.ok(windowsJob.startsWith(WINDOWS_PART), windowsJob);
  assert.equal(
    nightlyHeadline({ html_url: "https://example.test/run", head_sha: "abcdef1234567890" }),
    "[Nightly run](https://example.test/run) failed on main at `abcdef1`.",
  );
});

/** Runs main-watch.mjs on `run` with a fake `gh` that answers `answers` (path -> JSON) and records every call. */
function watch(run, answers, { labelExists = false, history, mode } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "main-watch-"));
  try {
    const gh = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
const input = args.includes("--input") ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(dir + "/calls", JSON.stringify({ path: args[1], input }) + "\\n");
const path = args[1].replace(/^repos\\/owner\\/repo\\//, "");
if (path === "labels" && ${labelExists}) { console.error("gh: Validation Failed (HTTP 422) already_exists"); process.exit(1); }
const answers = ${JSON.stringify(answers)};
const key = Object.keys(answers).find((k) => path.startsWith(k));
if (path.endsWith("/dispatches")) {
  process.stdout.write(JSON.stringify({ workflow_run_id: answers[key][JSON.parse(input).inputs.linux_sha] }));
  process.exit(0);
}
process.stdout.write(key ? JSON.stringify(answers[key]) : "{}");
`;
    writeFileSync(join(dir, "gh"), gh, { mode: 0o755 });
    writeFileSync(join(dir, "event.json"), JSON.stringify({ workflow_run: run }));
    const r = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./main-watch.mjs", import.meta.url)), ...(mode ? [mode] : [])],
      {
        encoding: "utf8",
        cwd: history,
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_EVENT_PATH: join(dir, "event.json"),
          GITHUB_OUTPUT: join(dir, "output"),
        },
      },
    );
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map(JSON.parse);
    return {
      code: r.status,
      err: r.stderr,
      output: existsSync(join(dir, "output")) ? readFileSync(join(dir, "output"), "utf8") : "",
      calls: calls.map((c) => ({ ...c, input: c.input && JSON.parse(c.input) })),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function mainHistory(t) {
  const history = mkdtempSync(join(tmpdir(), "main-watch-history-"));
  t.after(() => rmSync(history, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: history, encoding: "utf8" }).trim();
  git("init", "-q");
  const runs = ["success", "cancelled", "failure"].map((conclusion, sequence) => {
    const id = sequence + 1;
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", conclusion);
    return {
      id,
      run_number: id,
      run_attempt: 1,
      workflow_id: 9,
      event: "push",
      name: "ci",
      status: "completed",
      created_at: new Date(0).toISOString(),
      head_branch: "main",
      head_repository: { full_name: "owner/repo" },
      head_sha: git("rev-parse", "HEAD"),
      conclusion,
      html_url: `https://example.test/runs/${id}`,
    };
  });
  return { history, runs };
}

test("main-watch records superseded install commits as unverified when the successor fails", (t) => {
  const { history, runs } = mainHistory(t);
  const [, skipped, head] = runs.map((run) => ({ ...run, name: "install" }));
  const result = watch(
    head,
    {
      "actions/runs/2/attempts/1/jobs": [{ jobs: [] }],
      "actions/runs/3/attempts/1/jobs": [
        { jobs: [{ id: 6, name: "install (ubuntu-latest)", conclusion: "failure", steps: [] }] },
      ],
      "actions/workflows/9/runs?": { workflow_runs: runs.toReversed() },
      "issues?labels=main-red": [[{ number: 17, state: "open" }]],
    },
    { history },
  );
  assert.equal(result.code, 0, result.err);
  assert.equal(result.output, "");
  assert.match(
    result.calls.at(-1).input.body,
    new RegExp(
      `${skipped.head_sha.slice(0, 7)}\u0060 unverified, install did not pass at ${head.head_sha.slice(0, 7)}`,
    ),
  );
});

test("main-watch resumes bisect after a dispatch error, preserving its run ids and remaining budget", (t) => {
  const { history, runs } = mainHistory(t);
  const [, skipped, head] = runs;
  const check = (name) => ({ name, conclusion: "success", steps: [{ conclusion: "success" }] });
  const linux = [
    check("dispatched commit"),
    check("build"),
    check("turno-input (linux)"),
    ...Array.from({ length: 6 }, (_, index) => check(`browser (ubuntu-latest, node 24, ${index})`)),
  ];
  const jobs = [{ jobs: linux }];
  const finished = (id) => ({
    ...head,
    id,
    status: "completed",
    conclusion: "success",
    html_url: `https://example.test/runs/${id}`,
  });
  const dispatch = "actions/workflows/ci.yml/dispatches";
  const answers = {
    "actions/runs/2/attempts/1/jobs": [{ jobs: [] }],
    "actions/runs/3": head,
    "actions/workflows/9/runs?": { workflow_runs: runs.toReversed() },
    "issues/17/comments": [[]],
    "issues?labels=main-red": [[{ number: 17, state: "open" }]],
    "actions/workflows/ci.yml/runs?": [{ workflow_runs: [] }],
    [dispatch]: { [skipped.head_sha]: 91, [head.head_sha]: 92 },
    "actions/runs/91/attempts/1/jobs": jobs,
    "actions/runs/92/attempts/1/jobs": jobs,
    "actions/runs/91": finished(91),
    "actions/runs/92": finished(92),
  };
  const save = (result) => {
    for (const { path, input } of result.calls)
      if (path.endsWith("/issues/17/comments") && input)
        answers["issues/17/comments"][0].push({ user: { login: "github-actions[bot]" }, body: input.body });
  };
  const dispatched = (result) => result.calls.filter(({ path }) => path.endsWith("/dispatches"));
  const failed = watch(head, { ...answers, [dispatch]: {} }, { history, mode: "bisect" });
  assert.equal(failed.code, 1);
  assert.match(failed.err, /did not return a run id/);
  save(failed);
  const recovered = watch(
    head,
    {
      "actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=main&actor=github-actions%5Bbot%5D&per_page=100&created=":
        [
          {
            workflow_runs: [{ id: 91, display_title: `ci linux for ${skipped.head_sha} (${head.head_sha})` }],
          },
        ],
      ...answers,
    },
    { history, mode: "bisect" },
  );
  assert.equal(recovered.code, 0, recovered.err);
  assert.deepEqual(
    dispatched(recovered).map(({ input }) => input.inputs.linux_sha),
    [head.head_sha],
  );
  const interrupted = watch(head, { ...answers, [dispatch]: { [skipped.head_sha]: 91 } }, { history, mode: "bisect" });
  assert.equal(interrupted.code, 1);
  const probes = dispatched(interrupted);
  assert.equal(probes.length, 2);
  assert.ok(
    interrupted.calls.indexOf(probes[1]) >
      interrupted.calls.findIndex(({ path }) => path.endsWith("/91/attempts/1/jobs")),
  );
  save(interrupted);
  const result = watch(head, answers, { history, mode: "bisect" });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(
    dispatched(result).map(({ input }) => input),
    [
      {
        ref: "main",
        return_run_details: true,
        inputs: { linux_sha: head.head_sha, bisect_head: head.head_sha },
      },
    ],
  );
  assert.match(result.calls.at(-1).input.body, /No commit reproduced the failure.*\n.*#665.*pull request/);
  assert.match(result.calls.at(-1).input.body, /covered by [0-9a-f]{7}, green/);
  save(result);
  const replay = watch(head, answers, { history, mode: "bisect" });
  assert.equal(replay.code, 0, replay.err);
  assert.deepEqual(dispatched(replay), []);
});

test("main-watch: a failed nightly opens its backlog issue with the labels, or comments on the open one", () => {
  const run = {
    id: 9,
    run_attempt: 1,
    event: "schedule",
    html_url: "https://example.test/run",
    head_sha: "abcdef1234567890",
  };
  const jobs = {
    "actions/runs/9/attempts/1/jobs": [
      { jobs: [{ id: 1, name: "browser on windows (node 22, 1/2)", conclusion: "failure", steps: [] }] },
    ],
  };
  const opened = watch(run, { ...jobs, issues: [[]] });
  assert.equal(opened.code, 0, opened.err);
  const posts = opened.calls.filter((c) => c.input);
  assert.deepEqual(
    posts.map((c) => [c.path, c.input.name ?? c.input.title]),
    [
      ["repos/owner/repo/labels", "backlog"],
      ["repos/owner/repo/labels", "windows"],
      ["repos/owner/repo/issues", "The nightly Windows run failed"],
    ],
  );
  assert.deepEqual(posts[2].input.labels, ["backlog", "windows"]);
  assert.match(
    posts[2].input.body,
    /^Windows support is in beta\. Lowest priority.*\n\n\[Nightly run\]\(https:\/\/example\.test\/run\) failed on main at `abcdef1`\.\n\n- browser on windows \(node 22, 1\/2\): failed$/s,
  );
  assert.ok(
    opened.calls.some((c) => c.path === "repos/owner/repo/issues?labels=backlog,windows&state=open&per_page=100"),
  );
  // Labels already there, and an open issue with that title: a comment on it.
  const open = [
    [
      { number: 12, title: "The nightly Windows run failed" },
      { number: 3, title: "Other", pull_request: null },
    ],
  ];
  const commented = watch(run, { ...jobs, "issues?": open }, { labelExists: true });
  assert.equal(commented.code, 0, commented.err);
  const last = commented.calls.at(-1);
  assert.equal(last.path, "repos/owner/repo/issues/12/comments");
  assert.match(last.input.body, /^\[Nightly run\]/);
  assert.ok(!commented.calls.some((c) => c.path === "repos/owner/repo/issues"));
});

test("main-watch: watches and reports a failed workflow analysis on main", () => {
  const yml = readFileSync(new URL("../.github/workflows/main-watch.yml", import.meta.url), "utf8");
  assert.match(yml, /workflows: \[ci, install, zizmor\]/);
  const run = { name: "zizmor", html_url: "https://example.test/run", head_sha: "abcdef1234567890", event: "push" };
  const jobs = [{ id: 1, name: "workflow analysis", conclusion: "failure", steps: [{ name: "Run zizmor" }] }];
  const result = comment(run, jobs, () => "adhoc-packages");
  assert.equal(result.lines[0], "[zizmor run](https://example.test/run) failed on main at `abcdef1`.");
  assert.ok(result.lines.includes("- workflow analysis: failed"));
});

test("main-watch reads ci.yml's commit check job by the name ci.yml gives it", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = yml.slice(yml.indexOf("\n  macos-commit:\n")).split(/\n {2}[A-Za-z0-9_-]+:\s*\n/)[1];
  assert.equal(job.match(/^ {4}name: (.+)$/m)?.[1], COMMIT_JOB);
});
