import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { type DriverPatch, marker, sha256 } from "../src/driver-patches/format.js";
import {
  driverFilePaths,
  driverHookState,
  enabledDriverPatches,
  installDriverHook,
  settingEnv,
  takeDriverArgs,
} from "../src/driver-patches/hook.js";

const here = dirname(fileURLToPath(import.meta.url));

const ANCHOR = "function frame(message) { return message; }";
const patch = (id: string): DriverPatch => ({
  id,
  setting: `--${id}`,
  reason: "Says why.",
  edits: [{ anchor: ANCHOR, replacement: `${marker(id)} function frame(message) { return 2; }` }],
});

describe("the settings of driver patches", () => {
  const patches = [patch("first-one"), patch("second-one")];

  it("are off by default and on with their variable only when it is on", () => {
    expect(enabledDriverPatches({}, patches)).toEqual([]);
    expect(enabledDriverPatches({ TURNO_BROWSER_FIRST_ONE: "on" }, patches).map((p) => p.id)).toEqual(["first-one"]);
    expect(enabledDriverPatches({ TURNO_BROWSER_FIRST_ONE: "1" }, patches)).toEqual([]);
  });

  it("take their flags out of the arguments, the last one winning over the variable", () => {
    const env: NodeJS.ProcessEnv = { TURNO_BROWSER_FIRST_ONE: "on" };
    const taken = takeDriverArgs(
      ["--identity", "work", "--first-one", "on", "--second-one=on", "--first-one", "off", "--headless"],
      env,
      patches,
    );
    expect(taken).toEqual({ rest: ["--identity", "work", "--headless"], problems: [] });
    expect(env).toEqual({ TURNO_BROWSER_FIRST_ONE: "off", TURNO_BROWSER_SECOND_ONE: "on" });
    expect(enabledDriverPatches(env, patches).map((p) => p.id)).toEqual(["second-one"]);
  });

  it("leave patch flags after the separator alone", () => {
    const env: NodeJS.ProcessEnv = {};
    const rest = ["--", "--first-one=off", "--second-one", "on"];
    expect(takeDriverArgs(["--first-one=on", ...rest], env, patches)).toEqual({ rest, problems: [] });
    expect(env).toEqual({ TURNO_BROWSER_FIRST_ONE: "on" });
  });

  it("refuse a value other than on or off, and leave unrelated arguments alone", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(takeDriverArgs(["--first-one", "yes", "--first-one-more", "on"], env, patches)).toEqual({
      rest: ["--first-one-more", "on"],
      problems: ["--first-one takes on or off"],
    });
    expect(takeDriverArgs(["--second-one"], env, patches).problems).toEqual(["--second-one takes on or off"]);
    expect(env).toEqual({});
  });

  it("name their variable after the flag", () => {
    expect(settingEnv("--cdp-cbor")).toBe("TURNO_BROWSER_CDP_CBOR");
  });
});

/** A made-up driver file, pinned by its own hash through a patch set that expects it. */
function fakeDriver(): { path: string; source: string; target: { real: string; resolved: string } } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "turno-hook-")));
  const path = join(dir, "coreBundle.js");
  const source = `module.exports = { frame: (${ANCHOR.replace("function frame", "function")}) };\n${ANCHOR}\n`;
  writeFileSync(path, source);
  return { path, source, target: { real: path, resolved: path } };
}

type Load = (
  url: string,
  context: unknown,
  next: (url: string, context: unknown) => unknown,
) => {
  source?: unknown;
};

/** Installs with a captured registerHooks; returns its load function. */
function withHooks(patches: DriverPatch[], options: Parameters<typeof installDriverHook>[1]): Load {
  let load: Load | undefined;
  installDriverHook(patches, {
    loaded: () => false,
    ...options,
    fresh: true,
    registerHooks: (hooks) => {
      load = hooks.load as Load;
    },
  });
  return load!;
}

describe("installing the driver hook", () => {
  it("installs nothing when no patch is on", () => {
    let registered = false;
    const state = installDriverHook([], { fresh: true, registerHooks: () => (registered = true) });
    expect(state).toEqual({ via: "none", outcomes: [] });
    expect(registered).toBe(false);
  });

  it("edits only the driver file through Node's load hooks, and leaves every other module alone", () => {
    const { path, source, target } = fakeDriver();
    const lines: string[] = [];
    const load = withHooks([patch("first-one")], { target, write: (l) => lines.push(l), pinned: sha256(source) });
    expect(driverHookState().via).toBe("hooks");
    const other = load("file:///elsewhere/other.js", {}, () => ({ format: "commonjs", source: ANCHOR }));
    expect(other.source).toBe(ANCHOR);
    const named = load("file:///elsewhere/coreBundle.js", {}, () => ({ format: "commonjs", source: ANCHOR }));
    expect(named.source).toBe(ANCHOR);
    const edited = load(pathToFileURL(path).href, {}, () => ({ format: "commonjs", source: Buffer.from(source) }));
    expect(String(edited.source)).toContain(marker("first-one"));
    expect(driverHookState().outcomes).toEqual([{ id: "first-one", applied: true }]);
    expect(lines).toEqual([]);
  });

  it("finds the driver through a link to it", () => {
    const { path, source, target } = fakeDriver();
    const link = join(dirname(path), "link");
    symlinkSync(dirname(path), link);
    const load = withHooks([patch("first-one")], { target, pinned: sha256(source) });
    const edited = load(pathToFileURL(join(link, "coreBundle.js")).href, {}, () => ({ source }));
    expect(String(edited.source)).toContain(marker("first-one"));
    rmSync(link);
  });

  it("gives back what Node loaded, with one line, when the edit cannot read the file", () => {
    const { path, source, target } = fakeDriver();
    const lines: string[] = [];
    const load = withHooks([patch("first-one")], { target, write: (l) => lines.push(l), pinned: sha256(source) });
    rmSync(path);
    const result = { format: "commonjs", source: null };
    expect(load(pathToFileURL(path).href, {}, () => result)).toBe(result);
    expect(driverHookState()).toMatchObject({ error: "ENOENT", outcomes: [{ id: "first-one", why: "error" }] });
    expect(lines).toEqual(["turno-browser: the driver patches did not apply (ENOENT); the driver runs as shipped\n"]);
  });

  it("leaves Node's own load errors as they are", () => {
    const { target, source } = fakeDriver();
    const load = withHooks([patch("first-one")], { target, pinned: sha256(source) });
    expect(() =>
      load("file:///elsewhere/other.js", {}, () => {
        throw new Error("Cannot find module");
      }),
    ).toThrow("Cannot find module");
  });

  it("edits only the driver file through the CommonJS loader where Node has no load hooks", () => {
    const { path, source, target } = fakeDriver();
    const compiled: Array<[string, string]> = [];
    const passed: string[] = [];
    const extensions = { ".js": (_m: unknown, filename: string) => passed.push(filename) };
    const state = installDriverHook([patch("first-one")], {
      target,
      fresh: true,
      loaded: () => false,
      registerHooks: undefined,
      extensions,
      pinned: sha256(source),
    });
    expect(state.via).toBe("loader");
    const m = { _compile: (code: string, filename: string) => compiled.push([code, filename]) };
    extensions[".js"](m, "/elsewhere/other.js");
    extensions[".js"](m, path);
    expect(passed).toEqual(["/elsewhere/other.js"]);
    expect(compiled[0]![1]).toBe(path);
    expect(compiled[0]![0]).toContain(marker("first-one"));
    rmSync(path);
    extensions[".js"](m, path);
    expect(passed).toEqual(["/elsewhere/other.js", path]);
  });

  it("loads the file as shipped when its hash is not the pinned one", () => {
    const { path, source, target } = fakeDriver();
    const load = withHooks([patch("first-one")], { target });
    const out = load(pathToFileURL(path).href, {}, () => ({ source }));
    expect(out.source).toBe(source);
    expect(driverHookState().outcomes).toEqual([{ id: "first-one", applied: false, why: "version" }]);
  });

  it("changes nothing, with one line, when the driver had already loaded under either of its paths", () => {
    for (const key of ["/x/real/coreBundle.js", "/x/linked/coreBundle.js"]) {
      const lines: string[] = [];
      const state = installDriverHook([patch("first-one")], {
        target: { real: "/x/real/coreBundle.js", resolved: "/x/linked/coreBundle.js" },
        fresh: true,
        loaded: (path) => path === key,
        registerHooks: () => {
          throw new Error("must not install");
        },
        write: (line) => lines.push(line),
      });
      expect(state.late).toBe(true);
      expect(state.outcomes).toEqual([{ id: "first-one", applied: false, why: "late" }]);
      expect(lines).toHaveLength(1);
    }
  });

  it("falls back to the driver as shipped, with one line, when the hook itself fails", () => {
    const lines: string[] = [];
    const state = installDriverHook([patch("first-one")], {
      target: { real: "/x/coreBundle.js", resolved: "/x/coreBundle.js" },
      fresh: true,
      loaded: () => false,
      registerHooks: () => {
        throw new TypeError("no hooks today\nat /some/path");
      },
      write: (line) => lines.push(line),
    });
    expect(state.error).toBe("TypeError");
    expect(state.outcomes).toEqual([{ id: "first-one", applied: false, why: "error" }]);
    expect(lines).toEqual([
      "turno-browser: the driver patches did not apply (TypeError); the driver runs as shipped\n",
    ]);
  });

  it("installs once: a second call keeps the first hook and its state", () => {
    const { source, target } = fakeDriver();
    let registered = 0;
    const first = installDriverHook([patch("first-one")], {
      target,
      fresh: true,
      loaded: () => false,
      registerHooks: () => registered++,
      pinned: sha256(source),
    });
    const second = installDriverHook([patch("second-one")], { target, registerHooks: () => registered++ });
    expect(second).toBe(first);
    expect(registered).toBe(1);
  });
});

describe("where the hook goes", () => {
  it("targets turno-browser's own patchright-core bundle, by realpath and as Node resolves it", () => {
    const require = createRequire(join(here, "..", "package.json"));
    const resolved = require.resolve("patchright-core/lib/coreBundle");
    expect(driverFilePaths()).toEqual({ real: realpathSync(resolved), resolved });
  });

  it("runs in the MCP launcher after the compile cache, takes its flags out, and runs before the server", () => {
    const launcher = readFileSync(join(here, "..", "src", "bin", "mcp.ts"), "utf8");
    const cache = launcher.indexOf("enableCompileCache();");
    const take = launcher.indexOf("takeDriverArgs(process.argv.slice(2), process.env)");
    const splice = launcher.indexOf("process.argv.splice(2");
    const atStart = launcher.indexOf('driverPatchesAtStart(enabled, "turno-browser-mcp")');
    const hook = launcher.indexOf("installDriverHook(");
    const server = launcher.indexOf('await import("./mcp-server.js")');
    expect(cache).toBeGreaterThan(-1);
    expect(take).toBeGreaterThan(cache);
    expect(splice).toBeGreaterThan(take);
    // The start line checks each patch against the driver file, and only those that apply are hooked.
    expect(hook).toBeGreaterThan(splice);
    expect(atStart).toBeGreaterThan(splice);
    expect(server).toBeGreaterThan(hook);
    // No static import may load the server or the driver before the hook.
    expect(launcher.match(/^import .*$/gm)).toEqual(['import { enableCompileCache } from "../compile-cache.js";']);
  });

  it("runs in the CLI before main", () => {
    const main = readFileSync(join(here, "..", "src", "cli", "main.ts"), "utf8");
    const block = main.slice(main.indexOf("export async function startCli("));
    const entry = block.indexOf("if (isEntry()) {");
    expect(block.indexOf("enableCompileCache();")).toBeGreaterThan(entry);
    expect(block.indexOf("enableCompileCache();")).toBeLessThan(block.indexOf("startCli(process.argv.slice(2))"));
    expect(block.indexOf("installDriverHook(")).toBeGreaterThan(-1);
    expect(block.indexOf("installDriverHook(")).toBeLessThan(block.indexOf("return main(args)"));
    expect(
      block.indexOf("installDriverHook(driverPatchesAtStart(enabledDriverPatches(process.env), PROGRAM))"),
    ).toBeGreaterThan(-1);
  });
});
