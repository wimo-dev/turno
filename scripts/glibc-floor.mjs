#!/usr/bin/env node
// The captcha addon's glibc floor, the one place both workflows read it from: the release's native
// job and CI's native job. It prints the floor and holds it to the declared ceiling, so a step only
// has to run it and look at its exit code. The reading and the comparison live here, with no side
// effects, for the tests; the CLI below is what a step runs.
//
//   node scripts/glibc-floor.mjs <addon>
//
// The floor is the newest `GLIBC_` symbol the addon needs, read from objdump. A read that finds no
// symbol, and a read that fails, both stop it: shipping an addon nobody checked is the thing this
// gate exists to prevent.
import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

/** The ceiling the release promises. No argument overrides it. */
export const CEILING = "GLIBC_2.35";

/** What the CLI accepts: one addon path, and nothing else. */
export const USAGE = "usage: node scripts/glibc-floor.mjs <addon>";

/** Compares two `GLIBC_x.y[.z...]` names by every component, padding the shorter with zeros. */
export function newerFloor(a, b) {
  const parse = (v) =>
    v
      .replace(/^GLIBC_/, "")
      .split(".")
      .map(Number);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The floor of `file`, or a problem when the read finds no `GLIBC_` symbol. */
export function floorOf(file, run = objdump) {
  const out = run(file);
  const names = [...out.matchAll(/GLIBC_[0-9.]+/g)].map((m) => m[0]);
  if (names.length === 0) return { problem: "no GLIBC_ symbol, which this gate cannot vouch for" };
  return { floor: names.sort(newerFloor).at(-1) };
}

/** Whether `floor` is within `ceiling`. */
export function withinCeiling(floor, ceiling = CEILING) {
  return newerFloor(floor, ceiling) <= 0;
}

/** `objdump -T` of `file`, as text; a failure throws, and the gate treats it as a failed read. */
export function objdump(file) {
  return execFileSync("objdump", ["-T", file], { encoding: "utf8" });
}

/**
 * The gate: 0 within the ceiling, 1 otherwise or when the read fails, 2 unless it gets exactly one
 * argument, the addon. The ceiling is this file's constant and no argument overrides it, so a
 * workflow cannot type its own.
 */
export function main(argv, { run = objdump, summary = process.env.GITHUB_STEP_SUMMARY } = {}) {
  const [file] = argv;
  const ceiling = CEILING;
  if (argv.length !== 1 || !file) {
    console.error(USAGE);
    return 2;
  }
  let found;
  try {
    found = floorOf(file, run);
  } catch (error) {
    console.error(`the addon was not read: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (found.problem) {
    console.error(`the captcha addon needs ${found.problem}`);
    return 1;
  }
  const line = `captcha addon glibc floor: ${found.floor} (ceiling ${ceiling})`;
  console.log(line);
  if (summary) appendFileSync(summary, `${line}\n`);
  if (!withinCeiling(found.floor, ceiling)) {
    console.error(`the captcha addon needs ${found.floor}, above the declared ceiling ${ceiling}`);
    return 1;
  }
  return 0;
}

/**
 * Whether this file is the one the process ran. Both sides are resolved through the filesystem, so
 * a checkout path with a space, a percent, a hash or a symlinked runner folder still matches; the
 * entry runs with no other condition, since a guard that misses turns the gate into a silent pass.
 */
export function invokedAsScript(scriptUrl, entry = process.argv[1]) {
  if (!entry) return false;
  const here = realpathSync(fileURLToPath(scriptUrl));
  const there = realpathSync(entry);
  return dirname(here) === dirname(there) && basename(here) === basename(there);
}

// A step runs this file, so the entry has no condition on how the path is spelled.
if (invokedAsScript(import.meta.url)) process.exit(main(process.argv.slice(2)));
