import { execFileSync } from "node:child_process";
import module from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Imports a built module without running it as a program, then says whether the driver loaded. */
function driverLoadedAfterImporting(file: string, then = ""): string {
  const script = `
    import { createRequire } from "node:module";
    import { realpathSync } from "node:fs";
    const loadedModule = await import(${JSON.stringify(pathToFileURL(join(pkg, "dist", file)).href)});
    ${then}
    const require = createRequire(${JSON.stringify(join(pkg, "package.json"))});
    const target = realpathSync(require.resolve("patchright-core/lib/coreBundle"));
    process.stdout.write(target in require.cache ? "loaded" : "not loaded");
  `;
  return execFileSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" });
}

describe("the driver hook's place in the programs", () => {
  // The CLI installs the hook in its entry block, so everything it imports statically must leave
  // patchright-core unloaded; a library import runs the driver unpatched and loads it later.
  it("the CLI's static imports do not load patchright-core", () => {
    expect(driverLoadedAfterImporting("cli/main.js")).toBe("not loaded");
  });

  it("neither does the hook itself", () => {
    expect(driverLoadedAfterImporting("driver-patches/hook.js")).toBe("not loaded");
  });

  it("tells a loaded driver apart (a control for the two checks above)", () => {
    expect(driverLoadedAfterImporting("upstream.js", "loadedModule.upstream();")).toBe("loaded");
  });
});

describe("the driver hook on the real patchright-core", () => {
  const ANCHOR = "const version3 = process.env.PW_VERSION_OVERRIDE || packageJSON.version;";
  // A probe patch, made only here: it edits what getPlaywrightVersion() answers.
  const run = (mode: "hooks" | "loader"): { via: string; outcomes: unknown; version: string; launch: string } => {
    const script = `
      import module, { createRequire } from "node:module";
      if (${JSON.stringify(mode)} === "loader") delete module.registerHooks;
      const { installDriverHook, driverHookState } = await import(${JSON.stringify(pathToFileURL(join(pkg, "dist", "driver-patches", "hook.js")).href)});
      const { marker } = await import(${JSON.stringify(pathToFileURL(join(pkg, "dist", "driver-patches", "format.js")).href)});
      const state = installDriverHook([{
        id: "probe-version",
        setting: "--probe-version",
        reason: "A test.",
        edits: [{ anchor: ${JSON.stringify(ANCHOR)}, replacement: marker("probe-version") + ' const version3 = "9.9.9";' }],
      }]);
      const require = createRequire(${JSON.stringify(join(pkg, "package.json"))});
      const core = require("patchright-core/lib/coreBundle");
      const { chromium } = await import("patchright-core");
      process.stdout.write(JSON.stringify({
        via: state.via,
        outcomes: driverHookState().outcomes,
        version: core.getPlaywrightVersion(),
        launch: typeof chromium.launch,
      }));
    `;
    return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" }));
  };

  // Node has load hooks from 22.15 and 23.5; before that, only the CommonJS loader is there to test.
  const modes =
    typeof (module as { registerHooks?: unknown }).registerHooks === "function" ? ["hooks", "loader"] : ["loader"];
  for (const mode of modes as Array<"hooks" | "loader">) {
    it(`edits the pinned file in memory through ${mode === "hooks" ? "Node's load hooks" : "the CommonJS loader"}`, () => {
      expect(run(mode)).toEqual({
        via: mode,
        outcomes: [{ id: "probe-version", applied: true }],
        version: "9.9.9",
        launch: "function",
      });
    });
  }
});
