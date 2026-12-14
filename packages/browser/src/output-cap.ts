import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Playwright writes a file for many calls into its output folder (`.playwright-mcp` in the
 * client's folder, or `outputDir`): the snapshot after an action, the console and network logs,
 * a screenshot or PDF the agent gave no name. Nothing removed them, so a folder an agent used for
 * weeks held hundreds. The policy: each folder keeps the `OUTPUT_KEEP` most recently written of
 * the files Playwright named itself (`<prefix>-<ISO time>.<ext>`, such as
 * `page-2026-12-13T20-05-42-773Z.yml`) and any written in the last `OUTPUT_MIN_AGE_MS`; the
 * others go. The age keeps a console log a session still appends to, whose line numbers results
 * point into. A file the agent named, a download, a trace folder and any other file stay. A folder
 * is checked after a call, at most once every `CHECK_EVERY_MS`.
 */
export const OUTPUT_KEEP = 200;
export const OUTPUT_MIN_AGE_MS = 3_600_000;
const CHECK_EVERY_MS = 60_000;

/** A name Playwright gives a file it writes on its own: a prefix, the time, an extension. */
const GENERATED = /^[a-z]+-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.[a-z0-9]+$/;

const lastCheck = new Map<string, number>();

/** Removes Playwright's own files in `dir` that the policy does not keep. */
export function capOutputFiles(dir: string, now = Date.now(), keep = OUTPUT_KEEP): void {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => GENERATED.test(n));
  } catch {
    return; // no folder yet
  }
  const written = names
    .map((name) => {
      try {
        return { name, mtime: statSync(join(dir, name)).mtimeMs };
      } catch {
        return undefined; // gone meanwhile
      }
    })
    .filter((f) => f !== undefined)
    .sort((a, b) => b.mtime - a.mtime);
  for (const { name, mtime } of written.slice(keep)) {
    if (now - mtime < OUTPUT_MIN_AGE_MS) continue;
    try {
      rmSync(join(dir, name), { force: true });
    } catch {
      // In use or gone: the next check tries again.
    }
  }
}

/** `capOutputFiles` for each folder not checked in the last `CHECK_EVERY_MS`. */
export function capOutputFolders(dirs: readonly string[], now = Date.now()): void {
  for (const dir of dirs) {
    if (now - (lastCheck.get(dir) ?? Number.NEGATIVE_INFINITY) < CHECK_EVERY_MS) continue;
    lastCheck.set(dir, now);
    capOutputFiles(dir, now);
  }
}
