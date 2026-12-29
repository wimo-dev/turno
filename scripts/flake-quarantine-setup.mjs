// Vitest setup file of every package: skips the listed tests for the version push, and otherwise
// gives them one retry. Other tests have no default retry, and a listed test that sets its own
// retry keeps it. A test that passes on its retry still shows under "Flaky Tests" in the
// github-actions reporter's job summary. The Intel list always skips on the Intel CI runner.
// An active entry that names no test of its file fails the file.
import { basename, relative } from "node:path";
import { beforeAll } from "vitest";
import { INTEL_LIST, LIST, ROOT, readQuarantine } from "./flake-quarantine.mjs";

const quarantines = [{ list: LIST, entries: readQuarantine(), skip: process.env.CI_SKIP_QUARANTINED === "1" }];
if (process.env.CI_MACOS_RUNNER === "macos-15-intel") {
  quarantines.unshift({ list: INTEL_LIST, entries: readQuarantine(INTEL_LIST), skip: true });
}

const tests = (task) => (task.type === "test" ? [task] : (task.tasks ?? []).flatMap(tests));

// biome-ignore lint/correctness/noEmptyPattern: Vitest asks for a destructured context first.
beforeAll(({}, file) => {
  const path = relative(ROOT, file.filepath).split("\\").join("/");
  const all = tests(file);
  // -t and .only leave the other tests collected, as skipped. A file whose tests are all
  // skipped (call-watchdog without Chrome renames its describe) is not checked.
  const hasTests = all.some((test) => test.mode !== "skip");
  for (const { list, entries, skip } of quarantines) {
    const listed = new Set(entries.filter((e) => e.file === path).map((e) => e.name));
    for (const test of all) {
      if (!listed.delete(test.fullTestName)) continue;
      if (skip) {
        test.mode = "skip";
        test.result ??= { state: "skip" };
      } else if (!test.retry) test.retry = 1;
    }
    if (listed.size > 0 && hasTests) {
      const names = [...listed].map((n) => `"${n}"`).join(", ");
      throw new Error(`scripts/${basename(list)} lists tests that ${path} does not have: ${names}`);
    }
  }
});
