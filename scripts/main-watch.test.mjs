import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { failedTests, headline } from "./main-watch.mjs";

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
    "[CI run](https://example.test/run) (schedule, macOS) failed on main at `abcdef1`.",
  );
  assert.match(headline({ ...run, event: "workflow_dispatch" }), /\(workflow_dispatch, macOS\)/);
});
