import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CEILING, floorOf, newerFloor, withinCeiling } from "./glibc-floor.mjs";

const read = (lines) => () => lines.join("\n");

test("the floor is the newest GLIBC_ symbol the read finds", () => {
  assert.deepEqual(floorOf("x", read(["GLIBC_2.2.5", "GLIBC_2.34 0x1", "GLIBC_2.9"])), { floor: "GLIBC_2.34" });
  assert.deepEqual(floorOf("x", read(["GLIBC_2.17"])), { floor: "GLIBC_2.17" });
});

test("a read with no symbol names it instead of passing", () => {
  assert.deepEqual(floorOf("x", read([])), { problem: "no GLIBC_ symbol, which this gate cannot vouch for" });
});

test("the ceiling compares by version, not by text", () => {
  assert.equal(withinCeiling("GLIBC_2.34"), true);
  assert.equal(withinCeiling("GLIBC_2.35"), true);
  assert.equal(withinCeiling("GLIBC_2.36"), false);
  assert.equal(withinCeiling("GLIBC_2.9", "GLIBC_2.10"), true);
  assert.ok(newerFloor("GLIBC_2.10", "GLIBC_2.9") > 0);
});

test("both workflows call the one script, with the same ceiling", () => {
  // The two copies that drifted are the reason this file exists: a workflow that reads its own
  // ceiling is a third place to keep in step.
  for (const file of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(text, /node scripts\/glibc-floor\.mjs /, file);
    assert.doesNotMatch(text, /ceiling="GLIBC_/, file);
  }
  assert.equal(CEILING, "GLIBC_2.35");
});
