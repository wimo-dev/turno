// Vitest setup file of every package: gives the tests in scripts/flake-quarantine.json one
// retry. No config sets retry, so no other test is retried, and a listed test that sets its own
// retry keeps it. A test that passes on its retry still shows under "Flaky Tests" in the
// github-actions reporter's job summary. An entry that names no test of its file fails the file.
import { relative } from "node:path";
import { beforeAll } from "vitest";
import { ROOT, readQuarantine } from "./flake-quarantine.mjs";

const entries = readQuarantine();

const tests = (task) => (task.type === "test" ? [task] : (task.tasks ?? []).flatMap(tests));

// biome-ignore lint/correctness/noEmptyPattern: Vitest asks for a destructured context first.
beforeAll(({}, file) => {
  const path = relative(ROOT, file.filepath).split("\\").join("/");
  const all = tests(file);
  const listed = new Set(entries.filter((e) => e.file === path).map((e) => e.name));
  for (const test of all) {
    if (listed.delete(test.fullTestName) && !test.retry) test.retry = 1;
  }
  // -t and .only leave the other tests collected, as skipped. A file whose tests are all
  // skipped (call-watchdog without Chrome renames its describe) is not checked.
  if (listed.size > 0 && all.some((t) => t.mode !== "skip")) {
    const names = [...listed].map((n) => `"${n}"`).join(", ");
    throw new Error(`scripts/flake-quarantine.json lists tests that ${path} does not have: ${names}`);
  }
});
