import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CEILING, floorOf, main, newerFloor, USAGE, withinCeiling } from "./glibc-floor.mjs";

const read = (lines) => () => lines.join("\n");

test("the floor is the newest GLIBC_ symbol the read finds", () => {
  assert.deepEqual(floorOf("x", read(["GLIBC_2.2.5", "GLIBC_2.34 0x1", "GLIBC_2.9"])), { floor: "GLIBC_2.34" });
  assert.deepEqual(floorOf("x", read(["GLIBC_2.17"])), { floor: "GLIBC_2.17" });
});

test("a read with no symbol names it instead of passing", () => {
  assert.deepEqual(floorOf("x", read([])), { problem: "no GLIBC_ symbol, which this gate cannot vouch for" });
});

test("the ceiling compares by version on every component", () => {
  assert.equal(newerFloor("GLIBC_2.2.5", "GLIBC_2.2.6"), -1);
  assert.equal(newerFloor("GLIBC_2.2", "GLIBC_2.2.0"), 0);
  assert.equal(newerFloor("GLIBC_2.2.5", "GLIBC_2.2"), 5);
  assert.equal(newerFloor("GLIBC_3.0", "GLIBC_2.34"), 1);
  assert.equal(withinCeiling("GLIBC_2.34"), true);
  assert.equal(withinCeiling("GLIBC_2.35"), true);
  assert.equal(withinCeiling("GLIBC_2.36"), false);
  assert.equal(withinCeiling("GLIBC_2.9", "GLIBC_2.10"), true);
  assert.ok(newerFloor("GLIBC_2.10", "GLIBC_2.9") > 0);
});

test("the script, run as a process, fails closed on every path", () => {
  // Run as the step runs it, so a guard that misses the entry cannot turn the gate into a pass.
  const here = fileURLToPath(new URL(".", import.meta.url));
  const run = (args, script = join(here, "glibc-floor.mjs")) => {
    try {
      execFileSync(process.execPath, [script, ...args], { stdio: "pipe" });
      return 0;
    } catch (error) {
      return error.status;
    }
  };
  assert.notEqual(run(["/nonexistent/addon"]), 0);
  assert.equal(run([]), 2);
  // A path with a space: the copy in that folder is the one run, so the old guard, which compared
  // the script's URL to the argument as text, would leave it a silent pass and this would catch it.
  const spaced = mkdtempSync(join(tmpdir(), "glibc with space-"));
  try {
    const copy = join(spaced, "glibc-floor.mjs");
    copyFileSync(join(here, "glibc-floor.mjs"), copy);
    assert.notEqual(run(["/nonexistent/addon"], copy), 0);
  } finally {
    rmSync(spaced, { recursive: true, force: true });
  }
});

test("a read that fails, with no symbol, or over the ceiling stops the gate", () => {
  const failing = () => {
    throw new Error("objdump: cannot read");
  };
  assert.equal(main(["x"], { run: failing, summary: undefined }), 1);
  assert.equal(main(["x"], { run: () => "", summary: undefined }), 1);
  assert.equal(main(["x", "GLIBC_2.10"], { run: () => "GLIBC_2.30", summary: undefined }), 2);
  assert.equal(main(["x"], { run: () => "GLIBC_2.34", summary: undefined }), 0);
});

test("the usage names the one argument the gate takes, and every wrong call prints it", (t) => {
  // The header's usage line and the printed one are the same text, with no optional ceiling.
  const header = readFileSync(new URL("glibc-floor.mjs", import.meta.url), "utf8");
  assert.ok(header.includes(`//   ${USAGE.replace(/^usage: /, "")}\n`));
  assert.equal(USAGE, "usage: node scripts/glibc-floor.mjs <addon>");
  const printed = [];
  t.mock.method(console, "error", (line) => printed.push(line));
  const run = () => "GLIBC_2.34";
  for (const argv of [[], [""], ["x", "y"], ["x", "GLIBC_2.10"]]) {
    printed.length = 0;
    assert.equal(main(argv, { run, summary: undefined }), 2, JSON.stringify(argv));
    assert.deepEqual(printed, [USAGE], JSON.stringify(argv));
  }
});

test("both workflows call the one script, with the same ceiling", () => {
  // The two copies that drifted are the reason this file exists: a workflow that reads its own
  // ceiling is a third place to keep in step.
  for (const file of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(text, /node scripts\/glibc-floor\.mjs /, file);
    // One place types the ceiling, and the gate takes no argument that could type another; a
    // shell copy of the read, in whatever spelling, is the drift this exists to stop.
    assert.doesNotMatch(text, /ceiling\s*=\s*["']?GLIBC_/i, file);
    assert.doesNotMatch(text, /node scripts\/glibc-floor\.mjs [^\n]*GLIBC_/, file);
    // Any other mention of a GLIBC version outside the script call is either a second ceiling or
    // a shell copy of the read.
    const outside = text
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .filter((line) => !line.includes("node scripts/glibc-floor.mjs"))
      .join("\n");
    assert.doesNotMatch(outside, /GLIBC_\d/, file);
  }
  assert.equal(CEILING, "GLIBC_2.35");
});
