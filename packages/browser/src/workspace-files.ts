import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sessionWorkspace } from "./session-workspace.js";
import { type McpConfig, type UpstreamTool, upstream } from "./upstream.js";

/**
 * Every file a tool writes where the agent named it, upstream's (`guardedWrites`) and turno's
 * (`browser_evaluate`'s file): refused when it is a link or its folder's real path leaves the allowed
 * folders, then opened with `O_NOFOLLOW`, so a link put there after the check is not followed. Windows
 * has no `O_NOFOLLOW` (the check runs, the open follows; links need privileges).
 */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const inside = (path: string, root: string, fold: boolean) => {
  const rel = fold ? relative(root.toLowerCase(), path.toLowerCase()) : relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** Whether the file system of `dir`, a real path, ignores case: its name with one letter's case swapped is it. */
async function foldsCase(dir: string): Promise<boolean> {
  const other = dir.replace(/[a-z](?=[^a-z]*$)/i, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  const [a, b] = await Promise.all([stat(dir), lstat(other).catch(() => undefined)]); // a link by that name is not it
  return other !== dir && b?.ino === a.ino && b?.dev === a.dev;
}

/** A folder's real path, the part that does not exist yet kept as named; undefined through a broken link. */
async function realFolder(dir: string): Promise<string | undefined> {
  try {
    return await realpath(dir);
  } catch (error) {
    const up = dirname(dir);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || up === dir) throw error;
    if ((await lstat(dir).catch(() => undefined))?.isSymbolicLink()) return undefined;
    const real = await realFolder(up);
    return real === undefined ? undefined : join(real, basename(dir));
  }
}

/**
 * Throws when `file` is a link, or reaches one of `roots` by its name and leaves them by its real folder,
 * whatever path names it. A name whose real folder is outside the roots and that names none of them is
 * left to upstream's own check, which refuses it.
 */
export async function checkWrite(file: string, roots: readonly string[]): Promise<void> {
  const isLink = (await lstat(file).catch(() => undefined))?.isSymbolicLink();
  const folder = isLink ? undefined : await realFolder(dirname(file));
  const real = await Promise.all(roots.map((root) => realpath(root).catch(() => resolve(root))));
  const fold = await Promise.all(real.map((root) => foldsCase(root).catch(() => false)));
  const within = (path: string, at: readonly string[]) => at.some((root, i) => inside(path, resolve(root), fold[i]!));
  if (folder !== undefined && (within(folder, real) || !(within(file, roots) || within(file, real)))) return;
  throw new Error(
    `File not written: ${file} resolves outside the workspace through a link, or is a link. Name a file in a folder of the workspace itself.`,
  );
}

/** Writes `data` to `file`, not following a link where the file is (`O_NOFOLLOW`). */
export async function writeNoFollow(file: string, data: string | Uint8Array): Promise<void> {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW, 0o666);
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}

type Handle = (context: object, params: Record<string, unknown>, response: unknown, signal?: AbortSignal) => unknown;
interface FileResponse {
  _clientWorkspace: string;
  _context: { options: { cwd: string; config: McpConfig }; redactSecrets(text: string): string };
  _writtenFiles: Set<string>;
  resolveClientOutputFile(template: { suggestedFilename?: string }, title: string): Promise<{ fileName: string }>;
  _writeFile(file: { fileName: string }, data: string | Uint8Array | null | undefined): Promise<void>;
}

/** The stock tools, each writing the files the agent names through `checkWrite` and `writeNoFollow`. */
export function guardedWrites<T extends UpstreamTool>(tools: readonly T[]): T[] {
  return tools.map((tool) => {
    const handle = (tool as unknown as { handle: Handle }).handle;
    const guarded: Handle = (context, params, response, signal) => {
      if (response) guard(response as FileResponse);
      return handle(context, params, response, signal);
    };
    return { ...tool, handle: guarded };
  });
}

function guard(response: FileResponse): void {
  const options = response._context.options;
  const roots = [sessionWorkspace.getStore()?.cwd ?? options.cwd, upstream().tools.outputDir(options)];
  const resolveOutput = response.resolveClientOutputFile.bind(response);
  response.resolveClientOutputFile = async (template, title) => {
    if (template.suggestedFilename)
      await checkWrite(resolve(response._clientWorkspace, template.suggestedFilename), roots);
    return resolveOutput(template, title);
  };
  // Upstream's `_writeFile` with the open above (the contract test pins its body).
  response._writeFile = async (file, data) => {
    if (typeof data === "string") await writeNoFollow(file.fileName, response._context.redactSecrets(data));
    else if (data) await writeNoFollow(file.fileName, data);
    response._writtenFiles.add(resolve(file.fileName));
  };
}
