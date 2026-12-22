import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { pathsFor, privateRoots, turnoRoots } from "turno-core/paths";
import { fileArgs } from "./policy.js";
import { type McpConfig, type UpstreamContext, upstream } from "./upstream.js";

type Workspace = { cwd: string; reason?: never } | { cwd?: never; reason: string; linkBase?: string };

// No store means direct stdio. A background session always has a decision, even without a root.
export const sessionWorkspace = new AsyncLocalStorage<Workspace>();

export function workspaceOf(value: unknown, env: NodeJS.ProcessEnv): Workspace {
  if (value === undefined) return { reason: "the session has no workspace" };
  if (typeof value === "string" && isAbsolute(value)) {
    // Even a folder that fails a check stays the base of links to automatic outputs.
    let linkBase = value;
    try {
      const cwd = realpathSync.native(value);
      linkBase = cwd;
      if (containsPath(cwd, realpathSync.native(turnoRoots(env).home)))
        return {
          linkBase: cwd,
          reason: "the workspace includes home. Run it from the folder that holds the file, e.g. cd ~/Downloads",
        };
      if (dirname(cwd) === cwd) return { linkBase: cwd, reason: "a drive or filesystem root cannot be a workspace" };
      for (const root of privateRoots(env).map(realDestination))
        if (containsPath(cwd, root) || containsPath(root, cwd))
          return { linkBase: cwd, reason: "the workspace contains or is inside one of turno's own folders" };
      if (statSync(cwd).isDirectory()) return { cwd };
      return { linkBase, reason: "the workspace must be an existing folder" };
    } catch (error) {
      // Keep non-file calls available even when the folder is gone or cannot be read.
      return { linkBase, reason: `the workspace could not be checked (${(error as Error).message})` };
    }
  }
  return { reason: "the workspace must be an absolute path to an existing folder" };
}

export function containsPath(root: string, file: string, platform = process.platform): boolean {
  return platform === "darwin"
    ? inside(root.toLowerCase(), file.toLowerCase(), platform)
    : inside(root, file, platform);
}

function inside(root: string, file: string, platform = process.platform): boolean {
  const { relative, sep, isAbsolute } = pathsFor(platform);
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// A configured root may not exist yet. Resolve its nearest existing parent.
function realDestination(file: string): string {
  let path = resolve(file);
  const tail: string[] = [];
  while (!lstatSync(path, { throwIfNoEntry: false }) && dirname(path) !== path) {
    tail.unshift(basename(path));
    path = dirname(path);
  }
  return resolve(realpathSync.native(path), ...tail);
}

// A write may create folders. Stop only at a missing name, never at a broken link.
function allowed(root: string, file: string): boolean {
  let path = resolve(root, file);
  if (!inside(root, path)) return false;
  try {
    while (!lstatSync(path, { throwIfNoEntry: false })) {
      if (path === root) return false;
      path = dirname(path);
    }
    return inside(root, realpathSync.native(path));
  } catch {
    return false;
  }
}

export function workspaceRefusal(args: Record<string, unknown>): string | undefined {
  const workspace = sessionWorkspace.getStore();
  if (!workspace) return;
  for (const file of fileArgs(args)) {
    if (!workspace.cwd) return `Cannot use file arguments because ${workspace.reason}`;
    if (!allowed(workspace.cwd, file)) return `File is outside the workspace or cannot be resolved: ${file}`;
  }
  return undefined;
}

/**
 * The folder a write may land in: the session's folder, its refusal when it has none, or
 * `fallback` (the server's own folder) only outside a background session. Never the server's
 * folder for a session whose folder was refused, whatever ran before.
 */
export function workspaceRoot(fallback: string): string {
  const workspace = sessionWorkspace.getStore();
  if (!workspace) return fallback;
  if (!workspace.cwd) throw new Error(`Cannot use file arguments because ${workspace.reason}`);
  return workspace.cwd;
}

export function workspaceArgs(args: Record<string, unknown>): Record<string, unknown> {
  const workspace = sessionWorkspace.getStore();
  if (!workspace) return args;
  // Even a refused folder can be the base of a link to an automatic PDF for local --out.
  const cwd = workspace.cwd ?? workspace.linkBase;
  return { ...args, _meta: { ...(args._meta as object), cwd } };
}

// Upstream checks this.options.cwd even with a per-call folder. Leave automatic outputs
// and all other calls on the original context.
export function scopeWorkspaceFile(context: UpstreamContext): void {
  const original = context.workspaceFile;
  context.workspaceFile = async (file, base) => {
    const workspace = sessionWorkspace.getStore();
    if (!workspace) return original.call(context, file, base);
    // A video stopped without a name comes back as upstream's own absolute path in its output
    // folder. The agent named no file there (named ones are refused before the call), so it keeps
    // upstream's own check.
    const options = (context as unknown as { options: { config: McpConfig; cwd: string } }).options;
    if (isAbsolute(file) && inside(resolve(upstream().tools.outputDir(options)), resolve(file)))
      return original.call(context, file, base);
    const refusal = workspaceRefusal({ filename: file });
    if (refusal) throw new Error(refusal);
    const view = Object.create(context);
    view.options = { ...view.options, cwd: workspace.cwd };
    return original.call(view, file, workspace.cwd);
  };
}
