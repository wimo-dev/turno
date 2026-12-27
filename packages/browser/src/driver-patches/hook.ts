import { readFileSync, realpathSync } from "node:fs";
import module, { createRequire } from "node:module";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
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

/** The env variable of a patch's setting: --cdp-cbor reads TURNO_BROWSER_CDP_CBOR. */
export function settingEnv(setting: string): string {
  return `TURNO_BROWSER_${setting.replace(/^--/, "").replace(/-/g, "_").toUpperCase()}`;
}

/**
 * The patches a person turned on: `<setting> on` in the arguments (the last one wins) or
 * `TURNO_BROWSER_<SETTING>=on` in the environment, the flag winning. Off by default.
 */
export function enabledDriverPatches(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  patches: readonly DriverPatch[] = DRIVER_PATCHES,
): DriverPatch[] {
  return patches.filter((patch) => {
    let flag: string | undefined;
    argv.forEach((arg, i) => {
      if (arg === patch.setting) flag = argv[i + 1];
      else if (arg.startsWith(`${patch.setting}=`)) flag = arg.slice(patch.setting.length + 1);
    });
    return (flag ?? env[settingEnv(patch.setting)]) === "on";
  });
}

/** The realpath of turno-browser's own copy of the pinned driver file. */
export function driverFilePath(): string {
  const require = createRequire(import.meta.url);
  return realpathSync(require.resolve(`${DRIVER_FILE.package}/${DRIVER_FILE.path.replace(/\.js$/, "")}`));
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
    state.error = (err as Error).message;
    state.outcomes = patches.map((p) => ({ id: p.id, applied: false, why: "error" }));
    write(`turno-browser: the driver patches did not apply (${state.error}); the driver runs as shipped\n`);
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

/**
 * Installs the hook when at least one patch is on. Never throws: a failure leaves the driver as
 * upstream ships it, with one line on stderr.
 */
export function installDriverHook(
  patches: readonly DriverPatch[],
  options: {
    target?: string;
    write?: (line: string) => void;
    loaded?: (path: string) => boolean;
    registerHooks?: RegisterHooks | undefined;
    extensions?: Extensions;
    /** The hash the file must have; the pinned one unless a test gives its own. */
    pinned?: string;
  } = {},
): DriverHookState {
  state = { via: "none", outcomes: [] };
  if (patches.length === 0) return state;
  const write = options.write ?? ((line: string) => process.stderr.write(line));
  try {
    const target = options.target ?? driverFilePath();
    const require = createRequire(import.meta.url);
    const loaded = options.loaded ?? ((path: string) => path in require.cache);
    if (loaded(target)) {
      state.late = true;
      state.outcomes = patches.map((p) => ({ id: p.id, applied: false, why: "late" }));
      write("turno-browser: the driver had loaded before its patches could apply; it runs as shipped\n");
      return state;
    }
    const edit: Edit = (source) => editOrKeep(source, patches, write, options.pinned ?? DRIVER_FILE.sha256);
    const name = basename(target);
    // Only a file of the same name is resolved, so the other modules load at their usual cost.
    const isTarget = (path: string): boolean => {
      if (path === target) return true;
      if (basename(path) !== name) return false;
      try {
        return realpathSync(path) === target;
      } catch {
        return false;
      }
    };
    const registerHooks =
      "registerHooks" in options ? options.registerHooks : (module as { registerHooks?: RegisterHooks }).registerHooks;
    if (typeof registerHooks === "function") {
      registerHooks({
        load(url, context, nextLoad) {
          const result = nextLoad(url, context);
          if (!url.startsWith("file:") || !isTarget(fileURLToPath(url))) return result;
          const source =
            result.source == null
              ? readFileSync(target, "utf8")
              : typeof result.source === "string"
                ? result.source
                : Buffer.from(result.source as ArrayBuffer).toString("utf8");
          return { ...result, source: edit(source) };
        },
      });
      state.via = "hooks";
    } else {
      const extensions = options.extensions ?? (module as unknown as { _extensions: Extensions })._extensions;
      const original = extensions[".js"]!;
      extensions[".js"] = (m, filename) => {
        if (!isTarget(filename)) return original(m, filename);
        return m._compile(edit(readFileSync(filename, "utf8")), filename);
      };
      state.via = "loader";
    }
  } catch (err) {
    state.error = (err as Error).message;
    state.outcomes = patches.map((p) => ({ id: p.id, applied: false, why: "error" }));
    write(`turno-browser: the driver patches did not apply (${state.error}); the driver runs as shipped\n`);
  }
  return state;
}
