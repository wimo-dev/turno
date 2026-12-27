import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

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
