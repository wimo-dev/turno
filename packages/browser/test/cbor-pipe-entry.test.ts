import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { CBOR_PIPE_MIN_MAJOR } from "../src/driver-patches/cbor-pipe.js";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Chrome's launch arguments as the built driver makes them, with the patch off or on. */
function launchArguments(mode: "off" | "json" | "cbor"): string[] {
  const script = `
    import { createRequire } from "node:module";
    const dist = ${JSON.stringify(pathToFileURL(join(pkg, "dist")).href)};
    if (${JSON.stringify(mode)} !== "off") {
      const { installDriverHook } = await import(dist + "/driver-patches/hook.js");
      const { DRIVER_PATCHES } = await import(dist + "/driver-patches/index.js");
      installDriverHook(DRIVER_PATCHES.filter((p) => p.id === "cbor-pipe"), { write: () => {} });
      const runtime = globalThis[Symbol.for("turno-browser.cbor-pipe")];
      runtime.argument = () => ${JSON.stringify(mode)} === "cbor" ? "--remote-debugging-pipe=cbor" : "--remote-debugging-pipe";
    }
    const require = createRequire(${JSON.stringify(join(pkg, "package.json"))});
    const core = require("patchright-core/lib/coreBundle");
    const playwright = core.server.createPlaywright({ sdkLanguage: "javascript" });
    const args = await playwright.chromium.defaultArgs({ headless: true, args: ["--lang=en"] }, false, "/profile");
    process.stdout.write(JSON.stringify(args));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" }));
}

describe("the cbor-pipe patch's launch argument", () => {
  it("leaves the arguments as they are with the patch off, or on with JSON chosen", () => {
    const off = launchArguments("off");
    expect(off).toContain("--remote-debugging-pipe");
    expect(launchArguments("json")).toEqual(off);
  });

  it("changes only that one argument when it takes CBOR: same count, same order, the rest the same", () => {
    const off = launchArguments("off");
    const cbor = launchArguments("cbor");
    expect(cbor).toHaveLength(off.length);
    const changed = cbor.flatMap((arg, i) => (arg === off[i] ? [] : [[off[i], arg]]));
    expect(changed).toEqual([["--remote-debugging-pipe", "--remote-debugging-pipe=cbor"]]);
  });
});

/**
 * The built modules a fresh node loads for `body`, a module script that runs after the server's
 * first import (driver-patches/hook.js, as bin/mcp.ts does), each as its path under dist/.
 */
function loadedModules(body: string): { modules: string[]; out: unknown } {
  const dist = pathToFileURL(join(pkg, "dist")).href;
  const script = `
    import module from "node:module";
    const seen = [];
    module.registerHooks({ load(url, context, next) { seen.push(url); return next(url, context); } });
    const dist = ${JSON.stringify(dist)};
    await import(dist + "/driver-patches/hook.js");
    const out = await (async () => { ${body} })();
    const modules = seen.filter((u) => u.startsWith(dist + "/")).map((u) => u.slice(dist.length + 1));
    process.stdout.write(JSON.stringify({ modules, out }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" }));
}

describe("what the cbor-pipe patch loads", () => {
  it("loads neither the codec nor the Info.plist reader when the server starts with it off", () => {
    const { modules } = loadedModules(`await import(dist + "/driver-patches/index.js");`);
    expect(modules).toContain("driver-patches/cbor-pipe.js");
    expect(modules).not.toContain("cdp-cbor.js");
    expect(modules).not.toContain("plist.js");
  });

  // The executable is a shell script: on Windows a browser is named from its folders instead.
  it.skipIf(process.platform === "win32")(
    "loads the codec when a launch takes CBOR, before it gives the argument",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "turno-cbor-entry-"));
      try {
        const chrome = join(dir, "chrome");
        writeFileSync(chrome, `#!/bin/sh\necho "Google Chrome ${CBOR_PIPE_MIN_MAJOR}.0.1.2"\n`);
        chmodSync(chrome, 0o755);
        const { modules, out } = loadedModules(`
        const { installCborPipeRuntime } = await import(dist + "/driver-patches/cbor-pipe.js");
        installCborPipeRuntime(() => {});
        const runtime = globalThis[Symbol.for("turno-browser.cbor-pipe")];
        const argument = await runtime.argument(${JSON.stringify(chrome)});
        return { argument, size: runtime.size(runtime.encode({ id: 1 })) > 7 };
      `);
        expect(out).toEqual({ argument: "--remote-debugging-pipe=cbor", size: true });
        expect(modules).toContain("cdp-cbor.js");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
