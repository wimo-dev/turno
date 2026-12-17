import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, posix, win32 } from "node:path";
import { replaceFileSync } from "turno-core/paths";
import { pasteIn, shellLine } from "./cli/setup.js";
import { identityStateDir } from "./ids.js";
import { names } from "./names.js";
import type { BrowserContext } from "patchright-core";

/**
 * The person's own extensions (identity.json `extensions`, format 18): unpacked Manifest V3
 * folders on this machine, loaded at every agent launch (not `login`) as the side panel is
 * (`side-panel.ts`), never kept in the profile. Only the person sets them: one sees every page;
 * `extensions` in the policy's `disabled` makes a stored list load nothing, and a session export
 * never carries them.
 */

export const MAX_EXTENSIONS = 10;

/** Problems with the stored list's shape; Chrome says what is wrong with a folder at launch. */
export function extensionProblems(v: unknown, out: string[]): void {
  if (v === undefined) return;
  if (!Array.isArray(v) || v.some((d) => typeof d !== "string" || !isAbsolute(d)))
    out.push("extensions must be a list of absolute folder paths");
  else if (v.length > MAX_EXTENSIONS) out.push(`extensions holds at most ${MAX_EXTENSIONS} folders`);
  else if (new Set(v.map((d) => extensionFolder(d))).size !== v.length) out.push("extensions names a folder twice");
}

/** Why `dir` cannot name an extension folder at all (`C:` on Windows is a drive's current folder). */
export function relativeFolderProblem(dir: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const absolute = (platform === "win32" ? win32 : posix).isAbsolute(dir);
  if (!absolute) return `the extension folder ${dir} is not an absolute path`;
  // `\\srv` with no share resolves to `\srv`, the current drive's folder: another place.
  if (platform === "win32" && /^[\\/]{2}/.test(dir) && win32.parse(dir).root.length < 3)
    return `the extension folder ${dir} names a server but no share`;
  return undefined;
}

/** Why `dir` is not an unpacked Manifest V3 extension (`set --extension` checks it), or undefined. */
export function extensionFolderProblem(dir: string): string | undefined {
  const relative = relativeFolderProblem(dir);
  if (relative) return relative;
  if (!existsSync(dir)) return `${dir} does not exist`;
  let manifest: { manifest_version?: unknown };
  try {
    manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as typeof manifest;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return `${dir} has no manifest.json: pass the folder of an unpacked extension`;
    return code
      ? `the manifest.json of ${dir} cannot be read (${code})`
      : `the manifest.json of ${dir} is not valid JSON`;
  }
  if (manifest.manifest_version !== 3)
    return `${dir} is not a Manifest V3 extension: Chrome no longer runs Manifest V2 extensions`;
  return undefined;
}

/** The folders a launch loads: none when the policy turns extensions off. */
export function extensionsToLoad(settings: { extensions?: string[]; policy?: { disabled?: string[] } } | undefined) {
  return settings?.policy?.disabled?.includes("extensions") ? [] : (settings?.extensions ?? []);
}

/**
 * Loads each folder into the launched Chrome over the protocol (`Extensions.loadUnpacked`, which
 * needs `--enable-unsafe-extension-debugging`). Throws, naming the extension and Chrome's reason,
 * when one does not load: going on without an extension the person asked for would hide it.
 */
export async function loadExtensions(context: BrowserContext, dirs: readonly string[]): Promise<void> {
  if (!dirs.length) return;
  const browser = context.browser();
  if (!browser) throw new Error("the identity's extensions did not load: its browser cannot be reached");
  const cdp = await browser.newBrowserCDPSession();
  try {
    for (const path of dirs)
      await cdp.send("Extensions.loadUnpacked" as never, { path } as never).catch((error: Error) => {
        throw new Error(`Chrome did not load the identity's extension ${basename(path)}: ${error.message}`);
      });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** Why the stored extensions do not go with `engine`, or undefined. */
export function extensionsEngineClash(engine: string, extensions: readonly string[] | undefined): string | undefined {
  if (!extensions?.length || engine === "chrome") return undefined;
  const what = engine === "attach" ? "attach mode, where your Chrome has its own extensions" : `the ${engine} engine`;
  return `identity.json extensions does not go with ${what}: only the Chrome turno launches loads them. Remove them (turno-browser set <id> --no-extensions) or let turno launch Chrome.`;
}

/** A folder as `set` saw it, or as it is now: its manifest's name and version, and a fingerprint of its files. */
type Seen = { name: string; version: string; files: string };

/** What `dir` holds now, or why it is no Manifest V3 extension. */
function seeNow(dir: string): Seen | { problem: string } {
  const problem = extensionFolderProblem(dir);
  if (problem) return { problem };
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { name?: unknown; version?: unknown };
  const hash = createHash("sha256");
  fingerprint(dir, "", hash);
  return { name: String(m.name ?? basename(dir)), version: String(m.version ?? "?"), files: hash.digest("hex") };
}

/**
 * Each entry's path with its size and modification time, a link's target (never followed, so a
 * loop or a broken one is just its text), and an entry that cannot be read by its error code:
 * the fingerprint never throws, so nothing here stops a launch.
 */
function fingerprint(dir: string, rel: string, hash: ReturnType<typeof createHash>): void {
  let names: string[];
  try {
    names = readdirSync(join(dir, rel)).sort();
  } catch (err) {
    hash.update(`${rel}/ ${(err as NodeJS.ErrnoException).code}\n`);
    return;
  }
  for (const name of names) {
    const path = join(rel, name);
    try {
      const st = lstatSync(join(dir, path));
      if (st.isSymbolicLink()) hash.update(`${path} -> ${readlinkSync(join(dir, path))}\n`);
      else if (st.isDirectory()) fingerprint(dir, path, hash);
      else hash.update(`${path} ${st.size} ${st.mtimeMs}\n`);
    } catch (err) {
      hash.update(`${path} ${(err as NodeJS.ErrnoException).code}\n`);
    }
  }
}

/**
 * One spelling per folder, for what is stored and compared: resolved, so `/a/`, `/a` and `/a//`
 * are one folder, with no separator at the end but at a drive root (`C:\`) or a share's
 * (`\\server\share\`). identity.json and extensions.json written before keep matching.
 */
export function extensionFolder(dir: string, platform: NodeJS.Platform = process.platform): string {
  // Known gap: path.win32 resolves `\\?\C:\` to `\\?\C:`, without its root separator.
  return (platform === "win32" ? win32 : posix).resolve(dir);
}

/** The record of `set`, its keys in `extensionFolder`'s spelling. */
const readRecords = (id: string, env: NodeJS.ProcessEnv): Record<string, Seen> =>
  Object.fromEntries(Object.entries(readSeen(id, env)).map(([dir, seen]) => [extensionFolder(dir), seen]));

const seenFile = (id: string, env: NodeJS.ProcessEnv) => join(identityStateDir(id, env), "extensions.json");

function readSeen(id: string, env: NodeJS.ProcessEnv): Record<string, Seen> {
  const file = seenFile(id, env);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, Seen>;
  } catch (err) {
    throw new Error(`${file} cannot be read (${(err as Error).message}); delete it and set the extensions again`);
  }
}

/** Keeps how `set` saw the folders it was given, for the identity's `list`; others are forgotten. */
export function rememberExtensions(
  id: string,
  env: NodeJS.ProcessEnv,
  list: readonly string[],
  given: readonly string[],
) {
  const seen = readRecords(id, env);
  const next: Record<string, Seen> = {};
  const fresh = given.map((d) => extensionFolder(d));
  for (const dir of list.map((d) => extensionFolder(d))) {
    const now = fresh.includes(dir) ? seeNow(dir) : seen[dir];
    if (now && !("problem" in now)) next[dir] = now;
  }
  mkdirSync(identityStateDir(id, env), { recursive: true, mode: 0o700 });
  // Through a rename, as identity.json is written: a reader never sees half a file.
  const tmp = `${seenFile(id, env)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  replaceFileSync(tmp, seenFile(id, env));
}

/**
 * One line per folder, for `show`, `doctor` and the server's start: its name and version, and a
 * warning when it is missing, unreadable, not Manifest V3, or changed since `set` (with the name
 * and version then and now). A changed folder still loads as it is.
 */
export function extensionReport(id: string, env: NodeJS.ProcessEnv, dirs: readonly string[]) {
  let seen: Record<string, Seen>;
  try {
    seen = readRecords(id, env);
  } catch (err) {
    const text = `${(err as Error).message}: whether a folder changed since it was set is unknown`;
    return [{ dir: "", warn: true, text }];
  }
  return dirs.map((dir) => {
    let now: ReturnType<typeof seeNow>;
    try {
      now = seeNow(dir);
    } catch (err) {
      now = { problem: `${dir} cannot be read: ${(err as Error).message}` };
    }
    if ("problem" in now) return { dir, warn: true, text: now.problem };
    const then = seen[extensionFolder(dir)];
    // A folder listed with no record (set before records were kept, or a set that failed half
    // way) is not called unchanged: nothing says how it looked.
    const was = !then
      ? ` is not recorded: whether it changed since it was set is unknown; run${pasteIn()} ${names().identity("set", id)} --extension ${shellLine([extensionFolder(dir)])} to record it`
      : then.files !== now.files
        ? ` changed since it was set: then ${then.name} ${then.version}, now ${now.name} ${now.version}`
        : "";
    return { dir, warn: was !== "", text: `${now.name} ${now.version} (${dir})${was}` };
  });
}
