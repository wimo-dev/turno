import assert from "node:assert/strict";
import { test } from "node:test";
import { quarantineProblems, readQuarantine } from "./flake-quarantine.mjs";

const entry = {
  file: "packages/browser/test/call-watchdog.test.ts",
  name: "call watchdog and dialogs > a test",
  tracking: "https://github.com/wimo-dev/turno/issues/1",
  pr: null,
  added: "2026-12-13",
};
const on = (day) => new Date(`${day}T12:00:00Z`);

test("the checked-in list is well formed (its expiry is the script's own check)", () => {
  const problems = quarantineProblems(readQuarantine()).filter((p) => !p.endsWith("no pull request fixes it yet"));
  assert.deepEqual(problems, []);
});

test("an entry without a pull request expires after 7 days, naming the entry", () => {
  assert.deepEqual(quarantineProblems([entry], on("2026-12-20")), []);
  assert.deepEqual(quarantineProblems([entry], on("2026-12-21")), [
    "entry 1 (packages/browser/test/call-watchdog.test.ts > call watchdog and dialogs > a test): " +
      "quarantined 8 days ago (2026-12-13) and no pull request fixes it yet",
  ]);
});

test("an entry with a pull request does not expire", () => {
  const pr = "https://github.com/wimo-dev/turno/pull/1";
  assert.deepEqual(quarantineProblems([{ ...entry, pr }], on("2027-02-01")), []);
});

test("refuses a malformed entry", () => {
  const today = on("2026-12-13");
  for (const bad of [
    { file: "packages/nope.test.ts" },
    { file: "./packages/browser/test/call-watchdog.test.ts" },
    { file: "packages\\browser\\test\\call-watchdog.test.ts" },
    { file: "packages/browser/test/../test/call-watchdog.test.ts" },
    { file: "packages/browser/test" },
    { file: "scripts/flake-quarantine.test.mjs" },
    { name: " " },
    { tracking: "backlog B1" },
    { tracking: "https://github.com/someone/else/issues/1" },
    { tracking: ["https://github.com/wimo-dev/turno/issues/1"] },
    { pr: ["https://github.com/wimo-dev/turno/pull/1"] },
    { pr: "#1" },
    { added: "13-12-2026" },
    { added: "2026-02-30" },
    { added: "2026-12-14" },
  ]) {
    assert.equal(quarantineProblems([{ ...entry, ...bad }], today).length, 1, JSON.stringify(bad));
  }
  const pr = "https://github.com/wimo-dev/turno/pull/2";
  assert.deepEqual(quarantineProblems([{ ...entry, tracking: pr, pr }], today), []);
});
