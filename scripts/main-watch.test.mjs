import assert from "node:assert/strict";
import { test } from "node:test";
import { failedTests } from "./main-watch.mjs";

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
