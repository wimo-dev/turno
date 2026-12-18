import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { replaceFileSync } from "turno-core/paths";

/**
 * Files a call keeps that its result does not wait for (a flow the identity records by itself,
 * the action cache): written after the call returns, so the disk is off the call's path.
 *
 * Each file's writes run one at a time in the order they were asked for, so two calls that write
 * the same file land in call order and the last one stays. A write goes through a temporary file
 * and a rename (mode 600, its folder 700), as a write during the call did. A write that fails
 * (a full disk) is logged and dropped alone: it is never thrown into a later call, and the next
 * write of the file still runs. The server's close waits for every write (`writesSettled`).
 */

/** The last write asked for, by file. */
const tails = new Map<string, Promise<void>>();

async function writeNow(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  replaceFileSync(tmp, file);
}

/**
 * Writes `text` to `file` after what is queued for it, then runs `then` (tidying after the write:
 * best effort, and quiet). Returns at once.
 */
export function writeLater(file: string, text: string, then?: () => void): void {
  const tail = (tails.get(file) ?? Promise.resolve())
    .then(async () => {
      await writeNow(file, text);
      try {
        then?.();
      } catch {
        /* tidying only */
      }
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `turno-browser-mcp: could not write ${file}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
  tails.set(file, tail);
  void tail.then(() => {
    if (tails.get(file) === tail) tails.delete(file);
  });
}

/** Waits until every write asked for so far, and any asked for meanwhile, has landed or failed. */
export async function writesSettled(): Promise<void> {
  while (tails.size) await Promise.all(tails.values());
}
