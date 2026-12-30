#!/usr/bin/env node
// The flaky test quarantine (scripts/flake-quarantine.json). A listed test gets one retry
// (flake-quarantine-setup.mjs); every other test gets none. Run as a script, this fails when
// an entry is malformed, or is older than MAX_DAYS (UTC days) and links no pull request.
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const LIST = fileURLToPath(new URL("flake-quarantine.json", import.meta.url));
export const INTEL_LIST = fileURLToPath(new URL("flake-quarantine-intel.json", import.meta.url));
export const MAX_DAYS = 7;
const DAY_MS = 86_400_000;
const REPO = "https://github\\.com/wimo-dev/turno-browser";
const PR = new RegExp(`^${REPO}/pull/\\d+$`);
const ISSUE_OR_PR = new RegExp(`^${REPO}/(issues|pull)/\\d+$`);
const TEST_FILE = /^packages\/[^/\\]+\/test\/[^\\]*\.test\.ts$/;

/** The listed entries; throws when the file is not a JSON array. */
export function readQuarantine(path = LIST) {
  const entries = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(entries)) throw new Error(`${path} must hold a JSON array`);
  return entries;
}

/** One line per problem, each naming its entry; empty when the list is fine on `today`. */
export function quarantineProblems(entries, today = new Date(), root = ROOT) {
  return inspect(entries, today, root, 0).problems;
}

function testProblems(entry, name, root) {
  const problems = [];
  const file = typeof entry?.file === "string" ? entry.file : "";
  if (!TEST_FILE.test(file) || posix.normalize(file) !== file || !existsSync(join(root, file))) {
    problems.push(`${name}: "file" must be a packages/*/test/**.test.ts path from the repository root, with "/"`);
  }
  if (typeof entry?.name !== "string" || entry.name.trim() === "")
    problems.push(`${name}: "name" must be the test's full name`);
  return problems;
}

// The Intel list is removed with #1018.
export function intelQuarantineProblems(entries, root = ROOT) {
  const problems = [];
  for (const [i, entry] of entries.entries()) {
    const name = `entry ${i + 1} (${entry?.file} > ${entry?.name})`;
    problems.push(...testProblems(entry, name, root));
    const { jobIds, gotMs, boundMs, got, expected } = entry?.sighting ?? {};
    const hasError = got !== undefined || expected !== undefined;
    const minJobs = hasError ? 2 : 1;
    if (
      !Array.isArray(jobIds) ||
      jobIds.length < minJobs ||
      new Set(jobIds).size !== jobIds.length ||
      jobIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
    ) {
      problems.push(`${name}: "sighting.jobIds" must list at least ${minJobs} distinct positive job IDs`);
    }
    if (hasError) {
      if (
        typeof got !== "string" ||
        !got.trim() ||
        typeof expected !== "string" ||
        !expected.trim() ||
        got === expected
      )
        problems.push(`${name}: "sighting" must describe the observed error in "got" and the result in "expected"`);
    } else if (!Number.isFinite(gotMs) || !Number.isFinite(boundMs) || boundMs <= 0 || gotMs < boundMs) {
      problems.push(`${name}: "sighting" must have a positive "boundMs" and "gotMs" at or above it`);
    }
  }
  return problems;
}

export function expiringSoon(entries, days, today = new Date(), root = ROOT) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Error("Expected a window of 1 to 7 days");
  const { problems, soon } = inspect(entries, today, root, days);
  for (const p of problems) console.error(`flake quarantine: ${p}`);
  return soon;
}

function inspect(entries, today, root, days) {
  const problems = [];
  const soon = [];
  const day = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  for (const [i, e] of entries.entries()) {
    const before = problems.length;
    const name = `entry ${i + 1} (${e?.file} > ${e?.name})`;
    problems.push(...testProblems(e, name, root));
    if (typeof e?.tracking !== "string" || !ISSUE_OR_PR.test(e.tracking)) {
      problems.push(`${name}: "tracking" must be the URL of the issue or pull request that tracks the flake`);
    }
    if (e?.pr !== null && (typeof e?.pr !== "string" || !PR.test(e.pr)))
      problems.push(`${name}: "pr" must be null or a pull request URL`);
    const added = /^\d{4}-\d{2}-\d{2}$/.test(e?.added ?? "") ? Date.parse(`${e.added}T00:00:00Z`) : Number.NaN;
    if (Number.isNaN(added) || new Date(added).toISOString().slice(0, 10) !== e.added || added > day) {
      problems.push(`${name}: "added" must be a past or present date, YYYY-MM-DD`);
    } else if (e.pr === null) {
      const age = (day - added) / DAY_MS;
      const daysLeft = MAX_DAYS + 1 - age;
      if (!days && age > MAX_DAYS) {
        problems.push(`${name}: quarantined ${age} days ago (${e.added}) and no pull request fixes it yet`);
      } else if (before === problems.length && daysLeft >= 1 && daysLeft <= days) {
        const expiry = new Date(day + daysLeft * DAY_MS).toISOString().slice(0, 10);
        soon.push({ file: e.file, name: e.name, tracking: e.tracking, expiry, daysLeft });
      }
    }
  }
  return { problems, soon };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length) {
    if (args.length !== 2 || args[0] !== "--warn-days" || !/^[1-7]$/.test(args[1])) {
      console.error("Usage: flake-quarantine.mjs [--warn-days 1-7]");
      process.exit(1);
    }
    console.log(JSON.stringify(expiringSoon(readQuarantine(), Number(args[1]))));
  } else {
    const problems = quarantineProblems(readQuarantine());
    const intelProblems = intelQuarantineProblems(readQuarantine(INTEL_LIST));
    for (const p of problems) console.error(`flake quarantine: ${p}`);
    for (const p of intelProblems) console.error(`Intel flake quarantine: ${p}`);
    if (problems.length > 0) {
      console.error(
        `Fix the test, link its pull request in "pr", or remove the entry (${MAX_DAYS} days at most without one).`,
      );
    }
    if (problems.length || intelProblems.length) process.exit(1);
  }
}
