#!/usr/bin/env node
// The flaky test quarantine (scripts/flake-quarantine.json). A listed test gets one retry
// (flake-quarantine-setup.mjs); every other test gets none. Run as a script, this fails when
// an entry is malformed, or is older than MAX_DAYS (UTC days) and links no pull request.
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const LIST = fileURLToPath(new URL("flake-quarantine.json", import.meta.url));
export const MAX_DAYS = 7;
const DAY_MS = 86_400_000;
const REPO = "https://github\\.com/wimo-dev/turno";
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
  const problems = [];
  const day = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  for (const [i, e] of entries.entries()) {
    const name = `entry ${i + 1} (${e?.file} > ${e?.name})`;
    const file = typeof e?.file === "string" ? e.file : "";
    if (!TEST_FILE.test(file) || posix.normalize(file) !== file || !existsSync(join(root, file))) {
      problems.push(`${name}: "file" must be a packages/*/test/**.test.ts path from the repository root, with "/"`);
    }
    if (typeof e?.name !== "string" || e.name.trim() === "")
      problems.push(`${name}: "name" must be the test's full name`);
    if (typeof e?.tracking !== "string" || !ISSUE_OR_PR.test(e.tracking)) {
      problems.push(`${name}: "tracking" must be the URL of the issue or pull request that tracks the flake`);
    }
    if (e?.pr !== null && (typeof e?.pr !== "string" || !PR.test(e.pr)))
      problems.push(`${name}: "pr" must be null or a pull request URL`);
    const added = /^\d{4}-\d{2}-\d{2}$/.test(e?.added ?? "") ? Date.parse(`${e.added}T00:00:00Z`) : Number.NaN;
    if (Number.isNaN(added) || new Date(added).toISOString().slice(0, 10) !== e.added || added > day) {
      problems.push(`${name}: "added" must be a past or present date, YYYY-MM-DD`);
    } else if (e.pr === null && (day - added) / DAY_MS > MAX_DAYS) {
      const age = (day - added) / DAY_MS;
      problems.push(`${name}: quarantined ${age} days ago (${e.added}) and no pull request fixes it yet`);
    }
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = quarantineProblems(readQuarantine());
  for (const p of problems) console.error(`flake quarantine: ${p}`);
  if (problems.length > 0) {
    console.error(
      `Fix the test, link its pull request in "pr", or remove the entry (${MAX_DAYS} days at most without one).`,
    );
    process.exit(1);
  }
}
