import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { comment, failedTests, headline, SHA_CHECKS } from "./main-watch.mjs";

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
  const when = /^ {4}if: (.*)$/m.exec(yml)?.[1] ?? "";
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
  // A sha the macos commit job refused, at either check, ran no macOS or Windows.
  const refusedText =
    "[CI run](https://example.test/run) (workflow_dispatch) ran no macOS or Windows: its sha input was refused, not a full commit id on main.";
  const macosCommit = (failedStep) => ({
    name: "macos commit",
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
  assert.match(headline(forV, [{ name: "macos commit", conclusion: "success" }, browser]), /failed for `1111111`/);
  // The two checks are the steps ci.yml's macos commit job has.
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
    name: "macos commit",
    conclusion: "failure",
    steps: [{ name: "On main", conclusion: "failure" }],
  };
  assert.match(comment(dispatched, [refused], logOf).lines[0], /ran no macOS or Windows: its sha input was refused/);
});
