import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { runDoctor } from "../../src/doctor.js";
import { SIGNED_IN_NOTE, windowColorCaveats, windowColorOf } from "../../src/window-color.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

let sb: Sandbox;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  api = await real();
  api.addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

const set = async (args: string[], env = sb.env) => {
  const io = fakeIo(env);
  await cli(api).run("set", ["work", ...args], io);
  return io.lines.join("\n");
};

it("set --window-color on is the person's only, show says so, another browser gets a warning, and off removes it", async () => {
  const agent = { ...sb.env, CLAUDECODE: "1" };
  await expect(set(["--window-color", "on"], agent)).rejects.toThrow(/only in your own terminal/);
  await expect(set(["--window-color", "blue"])).rejects.toThrow(/--window-color takes on or off/);
  const on = await set(["--window-color", "on"]);
  expect(on).toMatch(/window color +\w+ \(--window-color on\)/);
  expect(on).toContain("the window takes the identity's color at the next start of browser-work");
  expect(await set(["--browser", "edge", "--force"])).toContain("Microsoft Edge keeps its own");
  const off = await set(["--window-color", "off"], agent);
  expect(off).toContain("the window color goes at the next start of browser-work");
  expect(off).toContain("window color: off (default; only turno-browser");
  expect(api.checkIdentitySettings("work", sb.env).settings?.windowColor).toBeUndefined();
});

it("show, doctor and the caveats say what keeps the color off: a sign-in, unreadable preferences, another engine, and the taskbar on Windows", async () => {
  const dir = api.identityDir("work", sb.env);
  const io = fakeIo(sb.env);
  await cli(api).run("show", ["work"], io);
  expect(io.lines.join("\n")).toContain("window color: off (default; only turno-browser set work --window-color on");
  await expect(set([])).rejects.toThrow(/--window-color/);

  expect(windowColorCaveats(undefined, dir, "win32")).toEqual([["info", "the taskbar icon stays Chrome's on Windows"]]);
  mkdirSync(join(dir, "Default", "Preferences"), { recursive: true });
  expect(windowColorCaveats(undefined, dir, "linux")).toEqual([
    [
      "warn",
      expect.stringMatching(/^whether this profile is signed in to Chrome is unknown: .*Preferences cannot be read/),
    ],
  ]);
  rmSync(join(dir, "Default", "Preferences"), { recursive: true });
  // macOS keeps the account in Secure Preferences only.
  const secure = join(dir, "Default", "Secure Preferences");
  writeFileSync(secure, JSON.stringify({ google: { services: { account_id: "1" } } }));
  expect(windowColorCaveats(undefined, dir, "darwin")).toEqual([["warn", SIGNED_IN_NOTE]]);
  rmSync(secure);
  // Another engine, whatever the browser; Chrome by its path is Chrome.
  expect(windowColorCaveats({ engine: "camoufox" }, dir, "linux")).toEqual([
    ["warn", "the window color applies to the Chrome turno launches: Camoufox keeps its own"],
  ]);
  expect(windowColorCaveats({ attach: "auto", browser: "chrome" }, dir, "linux")).toEqual([
    ["warn", "the window color applies to the Chrome turno launches: an attached Chrome keeps its own"],
  ]);
  expect(windowColorCaveats({ browser: "/opt/google/chrome/chrome" }, dir, "linux", sb.env)).toEqual([]);
  expect(windowColorCaveats({ browser: "/opt/other/browser" }, dir, "linux", sb.env)).toEqual([
    ["warn", expect.stringMatching(/\/opt\/other\/browser keeps its own$/)],
  ]);
  writeFileSync(join(dir, "Default", "Preferences"), JSON.stringify({ google: { services: { account_id: "1" } } }));
  await set(["--window-color", "on"]);
  const { checks } = await runDoctor({
    env: sb.env,
    platform: "win32",
    chrome: () => ({ path: "C:\\chrome.exe", version: "157.0.8103.79" }),
    otherBrowsers: () => [],
    smoke: async () => 840,
    memory: async () => "normal",
    fontFamilies: () => [],
  });
  expect(checks.filter((c) => c.area === "identity work" && /window color|Chrome's on Windows/.test(c.text))).toEqual([
    { area: "identity work", level: "ok", text: `window color: ${windowColorOf("work").palette} (--window-color on)` },
    { area: "identity work", level: "warn", text: SIGNED_IN_NOTE },
    { area: "identity work", level: "info", text: "the taskbar icon stays Chrome's on Windows" },
  ]);
});
