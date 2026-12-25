import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../src/api.js";
import { extractTuning } from "../src/argv.js";
import { CURSOR_DEPRECATED, cursorModeOf, presenceOf } from "../src/presence.js";
import { readIdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { resolveTuning } from "../src/tuning.js";
import { cli, fakeIo, real } from "./cli/helpers.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const base = { created: "2026-11-20T00:00:00.000Z", updated: "2026-11-20T00:00:00.000Z" };

describe("presence", () => {
  it("takes the first source that sets it, presence before the cursor it replaces", () => {
    expect(presenceOf()).toBe("off");
    expect(presenceOf(undefined, {})).toBe("off");
    expect(presenceOf({ cursor: "on" })).toBe("visual");
    expect(presenceOf({ cursor: "off" })).toBe("fast");
    expect(presenceOf({ cursor: "auto" })).toBe("auto");
    expect(presenceOf({ presence: "balanced", cursor: "on" })).toBe("balanced");
    expect(presenceOf({ cursor: "off" }, { presence: "visual" })).toBe("fast");
    expect(presenceOf({}, { presence: "visual", cursor: "off" })).toBe("visual");
  });

  it("runs today's cursor modes, so every older setting behaves as before", () => {
    expect(["off", "fast", "visual", "balanced", "auto"].map((l) => cursorModeOf(l as "off"))).toEqual([
      "auto",
      "off",
      "on",
      "auto",
      "auto",
    ]);
    expect(resolveTuning(undefined)).toMatchObject({ presence: "off", cursor: "auto" });
    expect(resolveTuning({ ...base, version: 12, cursor: "on" })).toMatchObject({ presence: "visual", cursor: "on" });
  });

  it("writes identity.json presence as format 19, checks its value and drops back when removed", () => {
    expect(writeIdentitySettings("school", { presence: "visual" }, sb.env).version).toBe(19);
    expect(readIdentitySettings("school", sb.env)?.presence).toBe("visual");
    expect(() => writeIdentitySettings("school", { presence: "loud" as "off" }, sb.env)).toThrow(
      'presence must be "auto", "visual", "balanced", "fast", "off"',
    );
    expect(writeIdentitySettings("school", { presence: null }, sb.env).version).toBe(1);
  });

  it("--presence wins over identity.json, and --cursor still maps", () => {
    const file = { ...base, version: 19, presence: "fast" as const };
    expect(resolveTuning(file, { presence: "visual" })).toMatchObject({ presence: "visual", cursor: "on" });
    expect(resolveTuning(file, { cursor: "auto" })).toMatchObject({ presence: "auto", cursor: "auto" });
    expect(resolveTuning(file, { presence: "balanced", cursor: "on" }).presence).toBe("balanced");
    expect(extractTuning(["--presence", "balanced"]).tuning).toEqual({ presence: "balanced" });
    expect(() => extractTuning(["--presence=loud"])).toThrow("--presence must be auto, visual, balanced, fast, off");
  });
});

describe("presence on the command line", () => {
  let api: BrowserFunctions;
  beforeEach(async () => {
    api = await real();
    api.addIdentity("site", sb.env);
  });

  it("set --cursor writes the presence it stands for, drops cursor and warns", async () => {
    writeIdentitySettings("site", { cursor: "off" }, sb.env);
    const io = fakeIo(sb.env);
    expect(await cli(api).run("set", ["site", "--cursor", "on"], io)).toBe(0);
    const stored = readIdentitySettings("site", sb.env);
    expect(stored?.presence).toBe("visual");
    expect(stored?.cursor).toBeUndefined();
    expect(io.errors).toEqual([`warning: ${CURSOR_DEPRECATED}`]);
    expect(io.lines.join("\n")).toMatch(/presence\s+the named arrow and badge, drawn in each page \(visual\)/);
  });

  it("refuses --cursor with --presence, and --cursor with no value clears both", async () => {
    writeIdentitySettings("site", { presence: "visual" }, sb.env);
    await expect(cli(api).run("set", ["site", "--cursor", "on", "--presence", "fast"], fakeIo(sb.env))).rejects.toThrow(
      "use --presence alone",
    );
    expect(readIdentitySettings("site", sb.env)?.presence).toBe("visual");
    expect(await cli(api).run("set", ["site", "--cursor", ""], fakeIo(sb.env))).toBe(0);
    const stored = readIdentitySettings("site", sb.env);
    expect(stored?.presence).toBeUndefined();
    expect(stored?.cursor).toBeUndefined();
  });

  it("show resolves an old cursor to its level", async () => {
    writeIdentitySettings("site", { cursor: "off" }, sb.env);
    const io = fakeIo(sb.env);
    expect(await cli(api).run("show", ["site"], io)).toBe(0);
    expect(io.lines.join("\n")).toMatch(/presence\s+never shown: pages stay as they are \(fast\) \(from cursor off/);
  });
});
