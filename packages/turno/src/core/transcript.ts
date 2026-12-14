import { StringDecoder } from "node:string_decoder";
import { closeSync, existsSync, openSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Bytes read at a time: a transcript can be tens of megabytes and its first `cwd` is near the top. */
const READ_CHUNK = 64 * 1024;

function lineCwd(line: string): string | undefined {
  if (!line.includes('"cwd"')) return undefined;
  try {
    const entry = JSON.parse(line) as { cwd?: string };
    return entry.cwd || undefined;
  } catch {
    return undefined; // partial or foreign line
  }
}

/** The first `cwd` recorded in a transcript: where the session started. Stops reading once it has it. */
export function transcriptCwd(file: string): string | undefined {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(READ_CHUNK);
    const decoder = new StringDecoder("utf8");
    let rest = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      const text = n === 0 ? decoder.end() : decoder.write(buf.subarray(0, n));
      if (n > 0 && !text.includes("\n")) {
        rest += text;
        continue;
      }
      const lines = (rest + text).split("\n");
      // Keep the unfinished last line for the next read; at the end of the file it is complete.
      rest = n === 0 ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        const cwd = lineCwd(line);
        if (cwd) return cwd;
      }
      if (n === 0) return undefined;
    }
  } finally {
    closeSync(fd);
  }
}

/** The transcript of a session under a Claude Code config dir (`<dir>/projects/<project>/<id>.jsonl`). */
export function findTranscript(configDir: string, sessionId: string): string | undefined {
  const projects = join(configDir, "projects");
  if (!existsSync(projects)) return undefined;
  for (const dir of readdirSync(projects)) {
    const f = join(projects, dir, `${sessionId}.jsonl`);
    if (existsSync(f)) return f;
  }
  return undefined;
}
