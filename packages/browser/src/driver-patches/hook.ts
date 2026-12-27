import { readFileSync, realpathSync } from "node:fs";
import module, { createRequire } from "node:module";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { splitArgs } from "../arg-separator.js";
import { applyDriverPatches, DRIVER_FILE, type DriverPatch, type PatchOutcome } from "./format.js";
import { DRIVER_PATCHES } from "./index.js";

/**
 * The load hook that applies the driver patches that are on. Only turno-browser's two programs
 * install it (bin/mcp.ts and cli/main.ts), before anything loads patchright-core; turno-browser
 * used as a library runs the driver unpatched. The hook edits one file, the realpath of turno-browser's
 * own patchright-core/lib/coreBundle.js, in memory; every other module, and any other copy of
 * patchright-core, loads untouched.
 */

export interface DriverHookState {
  /** How the hook is installed: Node's load hooks, the CommonJS loader, or not at all. */
  via: "hooks" | "loader" | "none";
  /** The patches that are on, each with whether it applied (known once the file has loaded). */
  outcomes: PatchOutcome[];
  /** Set when the driver had already loaded when the hook was installed: nothing was edited. */
  late?: true;
  /** Set when the hook itself failed: the driver loaded as upstream ships it. */
  error?: string;
}

let state: DriverHookState = { via: "none", outcomes: [] };

/** What the hook did in this process, for the start line, doctor and show. */
export function driverHookState(): DriverHookState {
  return state;
}

/** The env variable of a patch's setting: --<setting> reads TURNO_BROWSER_<SETTING>. */
export function settingEnv(setting: string): string {
  return `TURNO_BROWSER_${setting.replace(/^--/, "").replace(/-/g, "_").toUpperCase()}`;
}

/**
 * Takes the patch settings out of the arguments, so the server's own parser never sees them:
 * `<setting> on|off` or `<setting>=on|off`, the last one winning. Each one taken is also set as
 * its TURNO_BROWSER_* variable, so a process the server starts (its background server) inherits it.
 */
export function takeDriverArgs(
  rawArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  patches: readonly DriverPatch[] = DRIVER_PATCHES,
): { rest: string[]; problems: string[] } {
  const [argv, suffix] = splitArgs(rawArgs);
  const rest: string[] = [];
  const problems: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const patch = patches.find((p) => arg === p.setting || arg.startsWith(`${p.setting}=`));
    if (!patch) {
      rest.push(arg);
      continue;
    }
    const value = arg === patch.setting ? argv[++i] : arg.slice(patch.setting.length + 1);
    if (value !== "on" && value !== "off") problems.push(`${patch.setting} takes on or off`);
    else env[settingEnv(patch.setting)] = value;
  }
  return { rest: [...rest, ...suffix], problems };
}

/**
 * The patches a person turned on: `TURNO_BROWSER_<SETTING>=on`, which takeDriverArgs() sets from
 * the flag. Off by default.
 */
export function enabledDriverPatches(
  env: NodeJS.ProcessEnv,
  patches: readonly DriverPatch[] = DRIVER_PATCHES,
): DriverPatch[] {
  return patches.filter((patch) => env[settingEnv(patch.setting)] === "on");
}

/** turno-browser's own copy of the pinned driver file: its realpath, and the path Node resolves. */
export function driverFilePaths(): { real: string; resolved: string } {
  const require = createRequire(import.meta.url);
  const resolved = require.resolve(`${DRIVER_FILE.package}/${DRIVER_FILE.path.replace(/\.js$/, "")}`);
  return { real: realpathSync(resolved), resolved };
}

/** Paths compared as the file system does: without case on Windows. */
function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** One line about an error, with no path or second line in it. */
function errorName(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : err instanceof Error ? err.name : "unknown error";
}

type Edit = (source: string) => string;

/** Edits the source, or gives it back as it is when anything fails (one stderr line says why). */
function editOrKeep(
  source: string,
  patches: readonly DriverPatch[],
  write: (line: string) => void,
  pinned: string,
): string {
  try {
    const out = applyDriverPatches(source, patches, pinned);
    state.outcomes = out.outcomes;
    return out.source;
  } catch (err) {
    failed(patches, err, write);
    return source;
  }
}

interface LoadResult {
  format?: string | null;
  source?: string | ArrayBuffer | NodeJS.TypedArray | null;
}
type RegisterHooks = (hooks: {
  load: (url: string, context: unknown, nextLoad: (url: string, context: unknown) => LoadResult) => LoadResult;
}) => unknown;
type CompileModule = { _compile: (source: string, filename: string) => unknown };
type Extensions = Record<string, (m: CompileModule, filename: string) => unknown>;

function failed(patches: readonly DriverPatch[], err: unknown, write: (line: string) => void): void {
  state.error = errorName(err);
  state.outcomes = patches.map((p) => ({ id: p.id, applied: false, why: "error" }));
  write(`turno-browser: the driver patches did not apply (${state.error}); the driver runs as shipped\n`);
}

let installed = false;

/**
 * Installs the hook when at least one patch is on, once per process: a second call keeps the first
 * hook and its state. Never throws: a failure leaves the driver as upstream ships it, with one line
 * on stderr.
 */
export function installDriverHook(
  patches: readonly DriverPatch[],
  options: {
    target?: { real: string; resolved: string };
    write?: (line: string) => void;
    loaded?: (path: string) => boolean;
    registerHooks?: RegisterHooks | undefined;
    extensions?: Extensions;
    /** The hash the file must have; the pinned one unless a test gives its own. */
    pinned?: string;
    /** Tests only: install again, as a fresh process would. */
    fresh?: boolean;
  } = {},
): DriverHookState {
  if (installed && !options.fresh) return state;
  state = { via: "none", outcomes: [] };
  if (patches.length === 0) return state;
  installed = true;
  const write = options.write ?? ((line: string) => process.stderr.write(line));
  try {
    const target = options.target ?? driverFilePaths();
    const candidates = [target.real, target.resolved];
    const require = createRequire(import.meta.url);
    const loaded = options.loaded ?? ((path: string) => path in require.cache);
    if (candidates.some(loaded)) {
      state.late = true;
      state.outcomes = patches.map((p) => ({ id: p.id, applied: false, why: "late" }));
      write("turno-browser: the driver had loaded before its patches could apply; it runs as shipped\n");
      return state;
    }
    for (const patch of patches) patch.prepare?.();
    const edit: Edit = (source) => editOrKeep(source, patches, write, options.pinned ?? DRIVER_FILE.sha256);
    const names = new Set(candidates.map((c) => basename(c).toLowerCase()));
    // Only a file named like the bundle is looked at closely, so the other modules load at their usual cost.
    const isTarget = (path: string): boolean => {
      if (!names.has(basename(path).toLowerCase())) return false;
      if (candidates.some((c) => samePath(c, path))) return true;
      try {
        return samePath(realpathSync(path), target.real);
      } catch {
        return false;
      }
    };
    const registerHooks =
      "registerHooks" in options ? options.registerHooks : (module as { registerHooks?: RegisterHooks }).registerHooks;
    if (typeof registerHooks === "function") {
      registerHooks({
        load(url, context, nextLoad) {
          // Errors of the load itself are Node's and stay as they are; only the edit is guarded.
          const result = nextLoad(url, context);
          let source: string;
          try {
            if (!url.startsWith("file:") || !isTarget(fileURLToPath(url))) return result;
            source =
              result.source == null
                ? readFileSync(fileURLToPath(url), "utf8")
                : typeof result.source === "string"
                  ? result.source
                  : Buffer.from(result.source as ArrayBuffer).toString("utf8");
          } catch (err) {
            failed(patches, err, write);
            return result;
          }
          return { ...result, source: edit(source) };
        },
      });
      state.via = "hooks";
    } else {
      const extensions = options.extensions ?? (module as unknown as { _extensions: Extensions })._extensions;
      const original = extensions[".js"]!;
      extensions[".js"] = (m, filename) => {
        let source: string;
        try {
          if (!isTarget(filename)) return original(m, filename);
          source = readFileSync(filename, "utf8");
        } catch (err) {
          failed(patches, err, write);
          return original(m, filename);
        }
        return m._compile(edit(source), filename);
      };
      state.via = "loader";
    }
  } catch (err) {
    failed(patches, err, write);
  }
  return state;
}
