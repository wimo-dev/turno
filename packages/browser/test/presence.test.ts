import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../src/api.js";
import { extractTuning } from "../src/argv.js";
import { takeGlobals } from "../src/cli/main.js";
import { CURSOR_DEPRECATED, PALETTES, PALETTE_NAMES, cursorModeOf, paletteOf, presenceOf } from "../src/presence.js";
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
    expect(io.lines.join("\n")).toMatch(
      /presence\s+nothing while the agent works; a still light only when a person is needed \(fast\) \(from cursor off/,
    );
  });
});

describe("identity color", () => {
  it("has six palettes of three distinct colors, none of them the state colors", () => {
    expect(new Set(PALETTE_NAMES).size).toBe(6);
    expect(Object.keys(PALETTES)).toEqual([...PALETTE_NAMES]);
    const colors = Object.values(PALETTES).flat();
    expect(colors).toHaveLength(18);
    for (const c of colors) expect(c).toMatch(/^#[0-9A-F]{6}$/);
    expect(new Set(colors).size).toBe(18);
    expect(colors).not.toContain("#F5B93A");
    expect(colors).not.toContain("#D23C3C");
    expect(Object.isFrozen(PALETTES) && Object.isFrozen(PALETTES.ocean)).toBe(true);
  });

  it("hashes the id to the same palette every time, and reaches all six", () => {
    expect(paletteOf("work")).toEqual({ name: "ocean", colors: PALETTES.ocean, pinned: false });
    expect(paletteOf("personal").name).toBe("slate");
    expect(paletteOf("client").name).toBe("moss");
    const reached = new Set(Array.from({ length: 40 }, (_, i) => paletteOf(`id-${i}`).name));
    expect(reached.size).toBe(6);
  });

  it("a pinned palette wins over the hash", () => {
    expect(paletteOf("work", "orchid")).toEqual({ name: "orchid", colors: PALETTES.orchid, pinned: true });
  });

  it("writes identity.json color as format 19 and refuses an unknown name", () => {
    expect(writeIdentitySettings("school", { color: "fern" }, sb.env).version).toBe(19);
    expect(readIdentitySettings("school", sb.env)?.color).toBe("fern");
    expect(() => writeIdentitySettings("school", { color: "sun" as "fern" }, sb.env)).toThrow(
      'color must be "ocean", "fern", "violet", "orchid", "moss", "slate"',
    );
  });

  it("leaves --color to a command when the value is not an output mode", () => {
    expect(takeGlobals(["set", "work", "--color", "ocean"])).toEqual({
      argv: ["set", "work", "--color", "ocean"],
      noInput: false,
    });
    expect(takeGlobals(["set", "work", "--color", "never"]).color).toBe("never");
    expect(() => takeGlobals(["--color", "ocean", "list"])).toThrow("use auto, always or never");
    // A command with no --color of its own keeps the global flag's own error.
    expect(() => takeGlobals(["list", "--color", "pink"])).toThrow("use auto, always or never");
  });
});

describe("identity color on the command line", () => {
  let api: BrowserFunctions;
  beforeEach(async () => {
    api = await real();
    api.addIdentity("site", sb.env);
  });

  it("set --color pins a palette, show names it, and an empty value unpins it", async () => {
    const io = fakeIo(sb.env);
    expect(await cli(api).run("set", ["site", "--color", "violet"], io)).toBe(0);
    expect(readIdentitySettings("site", sb.env)?.color).toBe("violet");
    expect(io.lines.join("\n")).toMatch(/color\s+violet #7A3FE0 #5B5BF5 #B94FE0 \(pinned with --color\)/);
    const cleared = fakeIo(sb.env);
    expect(await cli(api).run("set", ["site", "--color", ""], cleared)).toBe(0);
    expect(readIdentitySettings("site", sb.env)?.color).toBeUndefined();
    expect(cleared.lines.join("\n")).toMatch(new RegExp(`color\\s+${paletteOf("site").name} .*\\(from the id\\)`));
  });

  it("an unknown name is a usage error that lists the six", async () => {
    await expect(cli(api).run("set", ["site", "--color", "sun"], fakeIo(sb.env))).rejects.toMatchObject({
      name: "UsageError",
      message:
        '--color must be ocean, fern, violet, orchid, moss, slate, or empty for the one the id hashes to, not "sun"',
    });
    expect(readIdentitySettings("site", sb.env)?.color).toBeUndefined();
  });
});
