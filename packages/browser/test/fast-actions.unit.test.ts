import { describe, expect, it } from "vitest";
import { fastActionsSetting } from "../src/fast-actions.js";
import { buildArgv } from "../src/argv.js";

describe("fast actions", () => {
  it("is off by default and lets the flag override the environment", () => {
    expect(fastActionsSetting(undefined, {})).toBe(false);
    expect(fastActionsSetting(undefined, { TURNO_BROWSER_FAST_ACTIONS: "on" })).toBe(true);
    expect(fastActionsSetting("off", { TURNO_BROWSER_FAST_ACTIONS: "on" })).toBe(false);
    expect(fastActionsSetting("on", {})).toBe(true);
  });
  it("removes the flag before passing arguments upstream", () => {
    const built = buildArgv(["--fast-actions", "on"], { makeTempDir: () => "/tmp/turno-test" });
    expect(built.fastActions).toBe("on");
    expect(built.args).not.toContain("--fast-actions");
    expect(() => buildArgv(["--fast-actions", "maybe"])).toThrow();
  });
});
