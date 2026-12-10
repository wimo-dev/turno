import { resolve } from "node:path";
import { Exit, type Io, JSON_FLAG, bool, emit, fail, jsonOutput, parseFlags, style } from "turno-core/cli";
import { tildify } from "turno-core/paths";
import { scrubIdentity } from "../scrub.js";
import type { Ctx } from "./context.js";

export const SCRUB_JSON = jsonOutput(["id", "dryRun", "dirs", "scanned", "files", "skipped"]);

export const SCRUB_DETAILS = `Replaces the identity's vault values (user names, passwords, passkey keys, in the forms pages
and URLs give them) with the marks a tool result shows, [vault: <site> password], in the files
its servers already wrote: the state folder (the background server's server.log and its
.playwright-mcp snapshots and logs, recordings, caches) and its saved flows. --dir adds a folder,
such as the .playwright-mcp of a project an agent ran the server from. Servers redact what they
write once they know a value; scrub is for files written before that. Files that are not text
(screenshots, traces, PDFs) are listed, not rewritten. Stop the identity's servers first.`;

/** `scrub <id> [--dir <path>]... [--dry-run] [--json]`. */
export async function scrub(
  c: Ctx,
  args: string[],
  io: Io,
  checkId: (id: string | undefined) => string,
): Promise<number> {
  const p = parseFlags(
    args,
    { dir: { type: "string", multiple: true }, "dry-run": { type: "boolean" }, ...JSON_FLAG },
    1,
  );
  const id = checkId(p.positionals[0]?.replace(/^browser:/, ""));
  if (!c.api.identityExists(id, io.env))
    return fail(`identity "${id}" does not exist (${c.names.identity("add", id)})`);
  const busy = c.api.inUseBy(id, io.env);
  if (busy) return fail(`${busy}; stop it first, so no file changes while it is cleaned`);
  const dirs = ((p.values.dir as string[] | undefined) ?? []).map((d) => resolve(d));
  const dryRun = bool(p, "dry-run");
  let report: Awaited<ReturnType<typeof scrubIdentity>>;
  try {
    report = await scrubIdentity(id, { env: io.env, dirs, dryRun });
  } catch (err) {
    return fail((err as Error).message);
  }
  const t = (path: string) => tildify(path, io.env);
  if (bool(p, "json")) {
    emit(io, p, SCRUB_JSON, {
      id: `browser:${id}`,
      dryRun,
      dirs: report.dirs.map(t),
      scanned: report.scanned,
      files: report.files.map((f) => ({ ...f, path: t(f.path) })),
      skipped: report.skipped.map((f) => ({ ...f, path: t(f.path) })),
    });
    return Exit.ok;
  }
  const s = style(io);
  const total = report.files.reduce((n, f) => n + f.replaced, 0);
  io.out(
    report.files.length
      ? `${dryRun ? "Would replace" : "Replaced"} ${total} vault value${total === 1 ? "" : "s"} in ${report.files.length} of ${report.scanned} files:`
      : `No vault value in the ${report.scanned} files read.`,
  );
  for (const f of report.files) io.out(`  ${t(f.path)} ${s.muted(`(${f.replaced})`)}`);
  if (report.skipped.length)
    io.out(
      s.muted(
        `${report.skipped.length} file${report.skipped.length === 1 ? "" : "s"} not text, left as they are (--json lists them).`,
      ),
    );
  return Exit.ok;
}
