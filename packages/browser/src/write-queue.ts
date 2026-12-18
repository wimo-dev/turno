import { rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { replaceFileSync } from "turno-core/paths";

/**
 * Files a call keeps that its result does not wait for (a flow the identity records by itself,
 * the action cache): written after the call returns, so the disk is off the call's path.
 *
 * Each file's writes run one at a time in the order they were asked for, so two calls that write
 * the same file land in call order and the last one stays. Writes asked for while an earlier one
 * of the file is still waiting its turn collapse into one with the latest text: the file ends
 * with the last call's text all the same. A write goes through a temporary file and a rename
 * (mode 600, its folder 700), as a write during the call did. A write that fails (a full disk) is
 * logged and dropped alone: it is never thrown into a later call, and the next write of the file
 * still runs. A reader of this process waits for the file's writes first (`fileWritten`), a
 * removal drops them (`dropWrites`), and the server's close waits for every write (`writesSettled`).
 */

interface FileQueue {
  /** The last write of the file, settled when it landed, failed or was dropped. */
  tail: Promise<void>;
  /** The write still waiting its turn: a later write replaces its text. */
  waiting?: { text: string; tidy: (() => void)[] };
  /** Bumped by `dropWrites`: a write of an earlier generation does not land. */
  generation: number;
}

const queues = new Map<string, FileQueue>();

async function writeNow(file: string, text: string, current: () => boolean): Promise<boolean> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  // Checked with the rename in one step: a removal in between cannot be written over.
  if (!current()) {
    rmSync(tmp, { force: true });
    return false;
  }
  replaceFileSync(tmp, file);
  return true;
}

/**
 * Writes `text` to `file` after what is queued for it, then runs `then` (tidying after the write:
 * best effort, and quiet). Returns at once.
 */
export function writeLater(file: string, text: string, then?: () => void): void {
  const queue: FileQueue = queues.get(file) ?? { tail: Promise.resolve(), generation: 0 };
  queues.set(file, queue);
  if (queue.waiting) {
    queue.waiting.text = text;
    if (then) queue.waiting.tidy.push(then);
    return;
  }
  const write = { text, tidy: then ? [then] : [] };
  queue.waiting = write;
  const generation = queue.generation;
  const current = () => queue.generation === generation;
  const tail = queue.tail
    .then(async () => {
      if (queue.waiting === write) queue.waiting = undefined;
      if (!current() || !(await writeNow(file, write.text, current))) return;
      for (const tidy of write.tidy)
        try {
          tidy();
        } catch {
          /* tidying only */
        }
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `turno-browser-mcp: could not write ${file}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
  queue.tail = tail;
  void tail.then(() => {
    if (queues.get(file) === queue && queue.tail === tail && !queue.waiting) queues.delete(file);
  });
}

/** The queues of `path` itself and of every file under it. */
function queuesAt(path: string): [string, FileQueue][] {
  return [...queues].filter(([file]) => file === path || file.startsWith(path.endsWith(sep) ? path : path + sep));
}

/** Waits until the writes asked for so far of `path` (a file, or every file under a folder) have landed or failed. */
export async function fileWritten(path: string): Promise<void> {
  for (let pending = queuesAt(path); pending.length; pending = queuesAt(path))
    await Promise.all(pending.map(([, q]) => q.tail));
}

/**
 * Drops the writes of `path` (a file, or every file under a folder) not landed yet, before it is
 * removed: a removed file is never written back. True when there were some.
 */
export function dropWrites(path: string): boolean {
  const pending = queuesAt(path);
  for (const [, queue] of pending) {
    queue.generation++;
    queue.waiting = undefined;
  }
  return pending.length > 0;
}

/** Waits until every write asked for so far, and any asked for meanwhile, has landed or failed. */
export async function writesSettled(): Promise<void> {
  while (queues.size) await Promise.all([...queues.values()].map((q) => q.tail));
}
