import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { type DriverPatch, marker, sha256 } from "../src/driver-patches/format.js";
import {
  driverFilePath,
  driverHookState,
  enabledDriverPatches,
  installDriverHook,
  settingEnv,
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

  it("are off by default, on with the flag or the variable, the flag winning and the last flag winning", () => {
    expect(enabledDriverPatches([], {}, patches)).toEqual([]);
    expect(enabledDriverPatches(["--first-one", "on"], {}, patches).map((p) => p.id)).toEqual(["first-one"]);
    expect(enabledDriverPatches(["--second-one=on"], {}, patches).map((p) => p.id)).toEqual(["second-one"]);
    expect(enabledDriverPatches([], { TURNO_BROWSER_FIRST_ONE: "on" }, patches).map((p) => p.id)).toEqual([
      "first-one",
    ]);
    expect(enabledDriverPatches(["--first-one", "off"], { TURNO_BROWSER_FIRST_ONE: "on" }, patches)).toEqual([]);
    expect(enabledDriverPatches(["--first-one", "on", "--first-one", "off"], {}, patches)).toEqual([]);
    expect(enabledDriverPatches([], { TURNO_BROWSER_FIRST_ONE: "1" }, patches)).toEqual([]);
  });

  it("name their variable after the flag", () => {
    expect(settingEnv("--cdp-cbor")).toBe("TURNO_BROWSER_CDP_CBOR");
  });
});

/** A made-up driver file, pinned by its own hash through a patch set that expects it. */
function fakeDriver(): { path: string; source: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "turno-hook-")));
  const path = join(dir, "coreBundle.js");
  const source = `module.exports = { frame: (${ANCHOR.replace("function frame", "function")}) };\n${ANCHOR}\n`;
  writeFileSync(path, source);
  return { path, source };
}

type Load = (
  url: string,
  context: unknown,
  next: (url: string, context: unknown) => unknown,
) => {
  source?: unknown;
};

describe("installing the driver hook", () => {
  it("installs nothing when no patch is on", () => {
    let registered = false;
    const state = installDriverHook([], { registerHooks: () => (registered = true) });
    expect(state).toEqual({ via: "none", outcomes: [] });
    expect(registered).toBe(false);
  });

  it("edits only the driver file through Node's load hooks, and leaves every other module alone", () => {
    const { path, source } = fakeDriver();
    let load: Load | undefined;
    const lines: string[] = [];
    const state = installDriverHook([patch("first-one")], {
      target: path,
      loaded: () => false,
      registerHooks: (hooks) => {
        load = hooks.load as Load;
      },
      write: (line) => lines.push(line),
      pinned: sha256(source),
    });
    expect(state.via).toBe("hooks");
    const other = load!("file:///elsewhere/other.js", {}, () => ({ format: "commonjs", source: ANCHOR }));
    expect(other.source).toBe(ANCHOR);
    const edited = load!(pathToFileURL(path).href, {}, () => ({ format: "commonjs", source: Buffer.from(source) }));
    expect(String(edited.source)).toContain(marker("first-one"));
    expect(driverHookState().outcomes).toEqual([{ id: "first-one", applied: true }]);
    expect(lines).toEqual([]);
  });

  it("edits only the driver file through the CommonJS loader where Node has no load hooks", () => {
    const { path, source } = fakeDriver();
    const compiled: Array<[string, string]> = [];
    const passed: string[] = [];
    const extensions = { ".js": (_m: unknown, filename: string) => passed.push(filename) };
    const state = installDriverHook([patch("first-one")], {
      target: path,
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
  });

  it("loads the file as shipped when its hash is not the pinned one", () => {
    const { path, source } = fakeDriver();
    let load: Load | undefined;
    installDriverHook([patch("first-one")], {
      target: path,
      loaded: () => false,
      registerHooks: (hooks) => {
        load = hooks.load as Load;
      },
    });
    const out = load!(pathToFileURL(path).href, {}, () => ({ source }));
    expect(out.source).toBe(source);
    expect(driverHookState().outcomes).toEqual([{ id: "first-one", applied: false, why: "version" }]);
  });

  it("changes nothing, with one line, when the driver had already loaded", () => {
    const lines: string[] = [];
    const state = installDriverHook([patch("first-one")], {
      target: "/x/coreBundle.js",
      loaded: () => true,
      registerHooks: () => {
        throw new Error("must not install");
      },
      write: (line) => lines.push(line),
    });
    expect(state.late).toBe(true);
    expect(state.outcomes).toEqual([{ id: "first-one", applied: false, why: "late" }]);
    expect(lines).toHaveLength(1);
  });

  it("falls back to the driver as shipped, with one line, when the hook itself fails", () => {
    const lines: string[] = [];
    const state = installDriverHook([patch("first-one")], {
      target: "/x/coreBundle.js",
      loaded: () => false,
      registerHooks: () => {
        throw new Error("no hooks today");
      },
      write: (line) => lines.push(line),
    });
    expect(state.error).toBe("no hooks today");
    expect(state.outcomes).toEqual([{ id: "first-one", applied: false, why: "error" }]);
    expect(lines).toEqual([
      "turno-browser: the driver patches did not apply (no hooks today); the driver runs as shipped\n",
    ]);
  });
});

describe("where the hook goes", () => {
  it("targets the realpath of turno-browser's own patchright-core bundle", () => {
    const require = createRequire(join(here, "..", "package.json"));
    expect(driverFilePath()).toBe(realpathSync(require.resolve("patchright-core/lib/coreBundle")));
  });

  it("runs in the MCP launcher after the compile cache and before the server is imported", () => {
    const launcher = readFileSync(join(here, "..", "src", "bin", "mcp.ts"), "utf8");
    const cache = launcher.indexOf("enableCompileCache();");
    const hook = launcher.indexOf("installDriverHook(");
    const server = launcher.indexOf('await import("./mcp-server.js")');
    expect(cache).toBeGreaterThan(-1);
    expect(hook).toBeGreaterThan(cache);
    expect(server).toBeGreaterThan(hook);
    // No static import may load the server or the driver before the hook.
    expect(launcher.match(/^import .*$/gm)).toEqual(['import { enableCompileCache } from "../compile-cache.js";']);
  });

  it("runs in the CLI before main", () => {
    const main = readFileSync(join(here, "..", "src", "cli", "main.ts"), "utf8");
    const block = main.slice(main.indexOf("if (isEntry()) {"));
    expect(block.indexOf("installDriverHook(")).toBeGreaterThan(-1);
    expect(block.indexOf("installDriverHook(")).toBeLessThan(block.indexOf("main(process.argv.slice(2))"));
  });
});
