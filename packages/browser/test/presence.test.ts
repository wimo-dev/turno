import { readFileSync } from "node:fs";
import type { Page } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../src/api.js";
import { BrowserDrawnCursor } from "../src/agent-cursor-cdp.js";
import type { OverlayCommand } from "../src/agent-cursor-overlay.js";
import { AgentCursor, type AgentCursorOptions, presenceCursorOptions, presenceDraws } from "../src/agent-cursor.js";
import { extractTuning } from "../src/argv.js";
import { setDetails } from "../src/cli/identity.js";
import { takeGlobals } from "../src/cli/main.js";
import {
  CURSOR_DEPRECATED,
  PALETTES,
  PALETTE_NAMES,
  type PresenceLevel,
  cursorModeOf,
  paletteOf,
  presenceOf,
} from "../src/presence.js";
import { IDENTITY_FORMAT_VERSION, readIdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { resolveTuning } from "../src/tuning.js";
import { cli, ctx, fakeIo, real } from "./cli/helpers.js";
import { driveSession, recordingPage } from "./helpers/presence-drive.js";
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

  it("moves an older file to format 19 when presence or color is added, and back when both go", () => {
    expect(IDENTITY_FORMAT_VERSION).toBeGreaterThanOrEqual(19);
    expect(writeIdentitySettings("school", { cursor: "on" }, sb.env).version).toBe(12);
    const moved = writeIdentitySettings("school", { presence: "balanced", color: "moss" }, sb.env);
    expect(moved).toMatchObject({ version: 19, cursor: "on", presence: "balanced", color: "moss" });
    expect(readIdentitySettings("school", sb.env)).toMatchObject({ version: 19, presence: "balanced" });
    expect(writeIdentitySettings("school", { presence: null }, sb.env).version).toBe(19);
    expect(writeIdentitySettings("school", { color: null }, sb.env).version).toBe(12);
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

/** A page with a protocol session: what reaches the page as a script, and each protocol call. */
function chromePage() {
  const scripts: unknown[] = [];
  const calls: string[] = [];
  const metrics = {
    layoutViewport: { clientWidth: 1200, clientHeight: 800 },
    cssLayoutViewport: { clientWidth: 1200, clientHeight: 800, pageX: 0, pageY: 0 },
    cssVisualViewport: { clientWidth: 1200, clientHeight: 800, zoom: 1 },
  };
  const cdp = {
    send: async (method: string) => {
      calls.push(method);
      return method === "Page.getLayoutMetrics" ? metrics : {};
    },
  };
  const page = {
    isClosed: () => false,
    url: () => "https://example.test/",
    evaluate: async (_fn: unknown, commands: unknown) => {
      scripts.push(commands);
      return { reducedMotion: false, width: 1200, height: 800, state: { doc: 1 } };
    },
    context: () => ({ newCDPSession: async () => cdp }),
  };
  return { page: page as unknown as Page, scripts, calls };
}

/** A call of a session on one page, as the input tools drive the cursor, then a stuck session. */
async function drive(options: AgentCursorOptions) {
  const p = chromePage();
  const cursor = new BrowserDrawnCursor(options);
  const box = { x: 100, y: 100, width: 120, height: 40 };
  await cursor.begin(p.page, "s1");
  const stroke = cursor.strokeFor(p.page, cursor.glideFor(p.page, { x: 160, y: 120 }));
  await cursor.ring(p.page, box, "click");
  await cursor.glideTo(p.page, { x: 160, y: 120 });
  await cursor.hiddenDuring(p.page, async () => {});
  await cursor.end(p.page, "s1");
  await cursor.setStuck("s1");
  return { ...p, stroke };
}

describe("presence off", () => {
  const colors = PALETTES.ocean;

  it("is the default, and adds nothing to the agent cursor at off, auto or fast", () => {
    expect(presenceOf()).toBe("off");
    expect(resolveTuning(undefined).presence).toBe("off");
    for (const level of ["off", "auto", "fast"] as PresenceLevel[]) {
      expect(presenceDraws(level)).toBe(false);
      expect(presenceCursorOptions(level, colors)).toEqual({});
    }
    expect(presenceCursorOptions("balanced", colors)).toEqual({
      palette: colors,
      light: true,
      stroke: "first",
      notch: true,
    });
    expect(presenceCursorOptions("visual", colors)).toEqual({ palette: colors, stroke: "every", notch: true });
  });

  it("installs nothing in the page and makes the same protocol calls as the cursor without presence", async () => {
    const off = await drive({ title: "Codex", ...presenceCursorOptions("off", colors) });
    const before = await drive({ title: "Codex" });
    expect(off.scripts).toEqual([]);
    expect(off.stroke).toBe(0);
    expect(off.calls).toContain("Overlay.highlightRect");
    expect(off.calls).toEqual(before.calls);
    // The same drive at balanced does put the edge light in the page.
    const balanced = await drive({ title: "Codex", ...presenceCursorOptions("balanced", colors) });
    expect(balanced.scripts.length).toBeGreaterThan(0);
  });
});

/**
 * The same drive (`driveSession`, every fact the notch can be told) run on the build before the
 * notch: the protocol calls of Chrome's highlight, and the batches the page gets where Chrome
 * refuses the protocol. Recorded once from that build; record it again only for a change of the
 * off state that is meant.
 */
const BEFORE = JSON.parse(
  readFileSync(new URL("./fixtures/presence-off-before-notch.json", import.meta.url), "utf8"),
) as {
  chromeDraws: { calls: string[] };
  refused: { scripts: OverlayCommand[][] };
};

/** What only the notch sends: its ops, and the fields it adds to the others. */
const NOTCH_OPS = new Set(["notch", "rec", "run"]);
const NOTCH_FIELDS = ["doing", "turn", "idleMs", "why", "identity"];

describe("presence off and the notch", () => {
  const colors = PALETTES.ocean;
  const off = presenceCursorOptions("off", colors);

  it("tells Chrome's highlight none of the notch's facts: nothing in the page, the protocol calls of the build before", async () => {
    const told = recordingPage();
    await driveSession(new BrowserDrawnCursor({ title: "Codex", identity: "work", ...off }), told.page);
    const bare = recordingPage();
    await driveSession(new BrowserDrawnCursor({ title: "Codex", identity: "work" }), bare.page, false);
    expect(told.scripts).toEqual([]);
    expect(told.calls).toEqual(bare.calls);
    expect(told.calls).toEqual(BEFORE.chromeDraws.calls);
  });

  it("where Chrome refuses the protocol, sends the page the badge's batches of the build before, and nothing of the notch", async () => {
    const make = () => new BrowserDrawnCursor({ title: "Codex", identity: "work", sleep: async () => {}, ...off });
    const told = recordingPage(true);
    await driveSession(make(), told.page);
    const bare = recordingPage(true);
    await driveSession(
      new BrowserDrawnCursor({ title: "Codex", identity: "work", sleep: async () => {} }),
      bare.page,
      false,
    );
    expect(told.calls).toEqual([]);
    expect(told.scripts).toEqual(bare.scripts);
    expect(told.scripts).toEqual(BEFORE.refused.scripts);
    const commands = (told.scripts as OverlayCommand[][]).flat();
    expect(commands.filter((c) => NOTCH_OPS.has(c.op))).toEqual([]);
    expect(commands.filter((c) => NOTCH_FIELDS.some((f) => f in c))).toEqual([]);
  });

  it("at balanced and visual the same drive does tell the page the notch's facts", async () => {
    for (const level of ["balanced", "visual"] as PresenceLevel[]) {
      const p = recordingPage(level === "visual");
      const options = {
        title: "Codex",
        identity: "work",
        sleep: async () => {},
        ...presenceCursorOptions(level, colors),
      };
      await driveSession(level === "visual" ? new AgentCursor(options) : new BrowserDrawnCursor(options), p.page);
      const commands = (p.scripts as OverlayCommand[][]).flat();
      expect(commands.some((c) => c.op === "notch")).toBe(true);
      expect(commands.some((c) => c.op === "text")).toBe(false);
      expect(commands).toContainEqual(
        expect.objectContaining({ op: "stuck", on: true, why: { target: "Gone", count: 3 } }),
      );
    }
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

  it("documents and clears presence with an empty value", async () => {
    writeIdentitySettings("site", { presence: "visual", cursor: "on" }, sb.env);
    expect(setDetails(ctx(api).names)).toMatch(/--presence[\s\S]*?an empty value removes it/);
    expect(await cli(api).run("set", ["site", "--presence", ""], fakeIo(sb.env))).toBe(0);
    const stored = readIdentitySettings("site", sb.env);
    expect(stored?.presence).toBeUndefined();
    expect(stored?.cursor).toBeUndefined();
    const shown = fakeIo(sb.env);
    await cli(api).run("show", ["site"], shown);
    expect(shown.lines.join("\n")).toMatch(/presence\s+.*\(off\)/);
  });

  it("show resolves an old cursor to its level", async () => {
    writeIdentitySettings("site", { cursor: "off" }, sb.env);
    const io = fakeIo(sb.env);
    expect(await cli(api).run("show", ["site"], io)).toBe(0);
    expect(io.lines.join("\n")).toMatch(/presence\s+never shown: pages stay as they are \(fast\) \(from cursor off/);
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
