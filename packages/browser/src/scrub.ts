import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { flowsDir } from "./flows.js";
import { identityStateDir } from "./ids.js";
import { type VaultOptions, vaultValues } from "./vault.js";

/**
 * `turno-browser scrub <id>`: the vault's values out of files an identity's servers wrote before
 * the redactor knew them (a server older than the preload, a site added to the vault later, a
 * folder an agent ran the server from). Each value is replaced, in the forms pages and URLs give
 * it, by the mark a tool result shows (`[vault: <site> password]`), a user name in any case.
 *
 * It reads the identity's state folder (the background server's folder and its `server.log`,
 * snapshots and logs in `.playwright-mcp`, recordings, caches) and its saved flows, plus the
 * folders given. A file that is not UTF-8 text (a screenshot, a trace, a PDF) is not rewritten
 * and is listed as skipped; the Chrome profile is not under these folders and is never read.
 */

export interface ScrubOptions extends VaultOptions {
  /** More folders to clean, such as a project's `.playwright-mcp`. */
  dirs?: readonly string[];
  /** Counts what would change, and writes nothing. */
  dryRun?: boolean;
}

export interface ScrubReport {
  /** The folders read, those that exist. */
  dirs: string[];
  /** The files that held a value, with how many values each had. */
  files: { path: string; replaced: number }[];
  /** Files read but left as they were. */
  skipped: { path: string; reason: string }[];
  /** How many files were read. */
  scanned: number;
}

/** Files larger than this are listed as skipped, not read whole. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MARK = "[vault: ";

/** The regular files under `dir`, not following links. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(path));
    else if (e.isFile()) out.push(path);
  }
  return out;
}

/** True when the first bytes of the file hold a NUL: a binary file. */
function looksBinary(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(8192);
    const n = readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

function count(text: string, what: string): number {
  return text.split(what).length - 1;
}

export async function scrubIdentity(id: string, options: ScrubOptions = {}): Promise<ScrubReport> {
  const env = options.env ?? process.env;
  const values = await vaultValues(id, options);
  if (values.empty)
    throw new Error(
      `identity "${id}" has no vault values to look for (none stored, or the secret store is unreadable)`,
    );
  if (!values.complete)
    throw new Error("the secret store could not be read for every site of the vault; nothing was changed");
  const roots = [identityStateDir(id, env), flowsDir(id, env), ...(options.dirs ?? [])];
  const report: ScrubReport = { dirs: [], files: [], skipped: [], scanned: 0 };
  const seen = new Set<string>();
  for (const root of roots) {
    try {
      if (!lstatSync(root).isDirectory()) continue;
    } catch {
      continue;
    }
    report.dirs.push(root);
    for (const path of filesUnder(root)) {
      if (seen.has(path)) continue;
      seen.add(path);
      report.scanned++;
      const stat = lstatSync(path);
      if (stat.size > MAX_FILE_BYTES) {
        report.skipped.push({ path, reason: "larger than 64 MB" });
        continue;
      }
      if (looksBinary(path)) {
        report.skipped.push({ path, reason: "not text" });
        continue;
      }
      const raw = readFileSync(path);
      const text = raw.toString("utf8");
      // Not valid UTF-8: rewriting it would change bytes that are not a value.
      if (!Buffer.from(text, "utf8").equals(raw)) {
        report.skipped.push({ path, reason: "not text" });
        continue;
      }
      const clean = values.text(text);
      if (clean === text) continue;
      report.files.push({ path, replaced: count(clean, MARK) - count(text, MARK) });
      if (options.dryRun) continue;
      const tmp = `${path}.scrub-${process.pid}`;
      writeFileSync(tmp, clean, { mode: stat.mode & 0o777 });
      renameSync(tmp, path);
    }
  }
  return report;
}
