#!/usr/bin/env node
// The captcha addon's glibc floor, the one place both workflows read it from: the release's native
// job and CI's native job. It prints the floor and whether it is within the declared ceiling, so a
// step only has to run it and look at its exit code.
//
//   node scripts/glibc-floor.mjs <addon> [ceiling]
//
// The floor is the newest `GLIBC_` symbol the addon needs, read from objdump. objdump's own failure
// stops it; only grep's "no match" is let through, so a read with no symbol is reported by name.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

/** The ceiling the release promises unless a caller says otherwise. */
export const CEILING = "GLIBC_2.35";

/** Compares two `GLIBC_x.y` names, the way `sort -V` orders them. */
export function newerFloor(a, b) {
  const parse = (v) =>
    v
      .replace(/^GLIBC_/, "")
      .split(".")
      .map(Number);
  const [a1, a2] = parse(a);
  const [b1, b2] = parse(b);
  return a1 === b1 ? a2 - b2 : a1 - b1;
}

/** The floor of `file`, or a problem when the read fails or finds no `GLIBC_` symbol. */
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

function objdump(file) {
  return execFileSync("objdump", ["-T", file], { encoding: "utf8" });
}

function main(argv) {
  const [file, ceiling = CEILING] = argv;
  if (!file) {
    console.error("usage: node scripts/glibc-floor.mjs <addon> [ceiling]");
    return 2;
  }
  let found;
  try {
    found = floorOf(file);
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
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (!withinCeiling(found.floor, ceiling)) {
    console.error(`the captcha addon needs ${found.floor}, above the declared ceiling ${ceiling}`);
    return 1;
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));
