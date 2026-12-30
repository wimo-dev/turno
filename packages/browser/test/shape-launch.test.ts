import { describe, expect, it } from "vitest";
import { ShapeError, applyShape, profileProblems, readShapeProfile } from "../src/shapes.js";
import { sandbox } from "./helpers/sandbox.js";

describe("applyShape", () => {
  it("keeps the launch's user agent when the profile names none", () => {
    expect(applyShape(undefined, "coherent")).toEqual({ userAgent: "coherent", args: [] });
    expect(applyShape({ name: "plain" }, undefined)).toEqual({ userAgent: undefined, args: [] });
  });

  it("forces coherent, or takes it off, or keeps the launch's choice with auto", () => {
    expect(applyShape({ userAgent: "coherent" }, undefined).userAgent).toBe("coherent");
    expect(applyShape({ userAgent: "off" }, "coherent").userAgent).toBeUndefined();
    expect(applyShape({ userAgent: "auto" }, "coherent").userAgent).toBeUndefined();
  });

  it("sets a typed user agent, and refuses it beside coherent", () => {
    const custom = applyShape({ userAgent: { custom: "Mozilla/5.0 (bench)" } }, undefined);
    expect(custom.customUserAgent).toBe("Mozilla/5.0 (bench)");
    expect(custom.userAgent).toBeUndefined();
    expect(() => applyShape({ userAgent: { custom: "x" } }, "coherent")).toThrow(ShapeError);
  });

  it("refuses an engine this launch cannot run, loudly", () => {
    expect(() => applyShape({ engine: "camoufox" }, undefined)).toThrow(/cannot pick engine "camoufox"/);
  });

  it("adds plain switches and refuses the ones that change the network or the profile", () => {
    expect(applyShape({ extraArgs: ["--disable-gpu", "--lang=es-MX"] }, undefined).args).toEqual([
      "--disable-gpu",
      "--lang=es-MX",
    ]);
    for (const bad of [
      "--proxy-server=http://x:1",
      "--proxy-bypass-list=*",
      "--no-proxy-server",
      "--proxy-pac-url=http://x",
      "--user-data-dir=/tmp/p",
    ])
      expect(() => applyShape({ extraArgs: [bad] }, undefined)).toThrow(/may not set/);
  });
});

describe("shape profiles", () => {
  it("reads a profile from the shapes folder and says what is wrong with a bad one", () => {
    const box = sandbox();
    try {
      box.write(".local/share/turno/browser/shapes/bench.json", JSON.stringify({ name: "bench", window: "headless" }));
      expect(readShapeProfile({ profile: "bench.json" }, box.env)?.name).toBe("bench");
      expect(() => readShapeProfile({ profile: "missing.json" }, box.env)).toThrow(/does not exist/);
    } finally {
      box.cleanup();
    }
  });

  it("checks the profile keys and values", () => {
    expect(profileProblems({ engine: "firefox" })).toContain("engine must be one of chrome, camoufox, lightpanda");
    expect(profileProblems({ window: "tab" }).join(" ")).toMatch(/window must be headless or window/);
    expect(profileProblems({ userAgent: { custom: "" } }).join(" ")).toMatch(/userAgent must be/);
    expect(profileProblems({ unknown: 1 })).toContain('unknown key "unknown"');
    expect(profileProblems({ name: "ok", humanize: "full" })).toEqual([]);
  });
});
