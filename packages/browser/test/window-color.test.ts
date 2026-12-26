import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { quietPasswordServices } from "../src/chrome-prefs.js";
import { addIdentity } from "../src/identities.js";
import { identityDir, identityStateDir } from "../src/ids.js";
import { planSettings } from "../src/session-export.js";
import { writeIdentitySettings } from "../src/settings.js";
import {
  SIGNED_IN_NOTE,
  WINDOW_SEEDS,
  type WindowColorOutcome,
  YIELD_NOTE,
  editWindowColor,
  identityWindowColor,
  windowColorOf,
} from "../src/window-color.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const { palette, userColor } = windowColorOf("work");
const chosen = (color: unknown, id: unknown = "user_color_theme_id") => ({
  browser: { theme: { user_color2: color } },
  extensions: { theme: { id } },
});
const CHROME = { channel: "chrome" };

it("identity.json windowColor is format 20, true only, and never exported", () => {
  addIdentity("work", sb.env);
  expect(writeIdentitySettings("work", { windowColor: true }, sb.env)).toMatchObject({ version: 20 });
  // Format 19 is presence's: with presence too it stays 20, and leaving windowColor out takes the
  // file back to what its other keys need.
  expect(writeIdentitySettings("work", { presence: "visual" }, sb.env).version).toBe(20);
  expect(writeIdentitySettings("work", { windowColor: null }, sb.env).version).toBe(19);
  expect(writeIdentitySettings("work", { presence: null }, sb.env).version ?? 1).toBeLessThan(19);
  expect(() => writeIdentitySettings("work", { windowColor: false as true }, sb.env)).toThrow(
    /windowColor must be true/,
  );
  expect(planSettings({ windowColor: true }, undefined).leftOut).toEqual([
    { key: "windowColor", why: expect.stringMatching(/only turno-browser set <id> --window-color on/) },
  ]);
});

it("writes the color as a signed integer with the theme id, keeps every other key, and off removes exactly that", () => {
  expect(userColor).toBeLessThan(0);
  expect(userColor >>> 0).toBe((0xff000000 | WINDOW_SEEDS[palette]) >>> 0);
  // The person's light or dark choice and every extension's state sit next to turno's two keys.
  const before = {
    profile: { name: "x" },
    browser: { has_seen_welcome_page: true, theme: { color_scheme2: 2 } },
    extensions: { settings: { abc: { state: 1 } } },
  };
  const prefs: Record<string, unknown> = structuredClone(before);
  expect(editWindowColor(prefs, true, userColor, undefined)).toEqual({ notes: [], wrote: userColor, shown: userColor });
  expect(prefs).toEqual({
    profile: { name: "x" },
    browser: { has_seen_welcome_page: true, theme: { color_scheme2: 2, user_color2: userColor } },
    extensions: { settings: { abc: { state: 1 } }, theme: { id: "user_color_theme_id" } },
  });
  expect(editWindowColor(prefs, false, userColor, userColor)).toEqual({ notes: [], wrote: undefined });
  expect(prefs).toEqual(before);
});

it("yields to a color the person chose, before or after turno wrote, and off leaves it", () => {
  // Another color, a theme extension (alone, or with turno's number), and the unsigned form
  // Chrome ignores: none is turno's.
  for (const [prefs, wrote] of [
    [chosen(-123), undefined],
    [{ extensions: { theme: { id: "some-theme-extension" } } }, undefined],
    [chosen(userColor, "some-theme-extension"), userColor],
    [chosen(4293417228), undefined],
    [chosen(-5), userColor],
  ] as const) {
    const copy: Record<string, unknown> = structuredClone(prefs);
    // The record goes too: it never claims a color the profile does not hold.
    expect(editWindowColor(copy, true, userColor, wrote)).toStrictEqual({ notes: [YIELD_NOTE], wrote: undefined });
    expect(editWindowColor(copy, false, userColor, wrote)).toEqual({ notes: [], wrote: undefined });
    expect(copy).toEqual(prefs);
  }
});

it("writes nothing in a profile signed in to Chrome, takes away what it wrote before the sign-in, and only reads that", () => {
  const prefs = { google: { services: { account_id: "1234" } } };
  expect(editWindowColor(prefs, true, userColor, undefined)).toStrictEqual({
    notes: [SIGNED_IN_NOTE],
    wrote: undefined,
  });
  expect(prefs).toEqual({ google: { services: { account_id: "1234" } } });
  // turno's color from before the sign-in goes at the first launch that sees it; the person's stays.
  const signedIn: Record<string, unknown> = { ...chosen(userColor), google: { services: { account_id: "1234" } } };
  expect(editWindowColor(signedIn, true, userColor, userColor)).toStrictEqual({
    notes: [SIGNED_IN_NOTE],
    wrote: undefined,
  });
  expect(signedIn).toEqual({ google: { services: { account_id: "1234" } } });
  const theirs = { ...chosen(-5), google: { services: { account_id: "1234" } } };
  expect(editWindowColor(structuredClone(theirs), true, userColor, userColor)).toStrictEqual({
    notes: [SIGNED_IN_NOTE],
    wrote: undefined,
  });
  // The account read from elsewhere (Secure Preferences), or a file that cannot be read.
  expect(editWindowColor({}, true, userColor, undefined, true).notes).toEqual([SIGNED_IN_NOTE]);
  expect(editWindowColor({}, true, userColor, undefined, "it is unknown").notes).toEqual([
    "it is unknown; turno writes no window color there",
  ]);
  const empty = { google: { services: { account_id: "" } } };
  expect(editWindowColor(empty, true, userColor, undefined).notes).toEqual([]);
});

/** One launch's preferences pass, as engine.ts and login.ts run it. */
function launch(
  id: string,
  settings: { windowColor?: boolean },
  at = identityDir(id, sb.env),
  how: { channel?: string; executablePath?: string } = CHROME,
) {
  const out: WindowColorOutcome = { notes: [] };
  quietPasswordServices(at, identityWindowColor(id, sb.env, settings, at, how, out));
  return out;
}
const prefsOf = (id: string, folder = "Default") =>
  readFileSync(join(identityDir(id, sb.env), folder, "Preferences"), "utf8");
const record = (id: string) => join(identityStateDir(id, sb.env), "window-color.json");

it("edits only the identity's own Default profile, and on then off leaves its preferences as they were", () => {
  addIdentity("work", sb.env);
  mkdirSync(join(identityDir("work", sb.env), "Profile 1"), { recursive: true });
  writeFileSync(join(identityDir("work", sb.env), "Profile 1", "Preferences"), "{}");
  const own = { browser: { theme: { color_scheme2: 2 } }, extensions: { settings: { abc: { state: 1 } } } };
  mkdirSync(join(identityDir("work", sb.env), "Default"), { recursive: true });
  writeFileSync(join(identityDir("work", sb.env), "Default", "Preferences"), JSON.stringify(own));
  launch("work", {});
  const [plain, other] = [prefsOf("work"), prefsOf("work", "Profile 1")];
  expect(JSON.parse(plain)).toMatchObject(own);
  expect(launch("work", { windowColor: true })).toEqual({ notes: [], shown: userColor });
  expect(JSON.parse(prefsOf("work"))).toMatchObject(chosen(userColor));
  expect(JSON.parse(prefsOf("work"))).toMatchObject(own);
  expect(prefsOf("work", "Profile 1")).toBe(other);
  expect(JSON.parse(readFileSync(record("work"), "utf8"))).toEqual({ version: 1, userColor });
  expect(launch("work", {})).toEqual({ notes: [] });
  expect(prefsOf("work")).toBe(plain);
  expect(existsSync(record("work"))).toBe(false);
  // A profile folder that is not the identity's own is never handed over, and the log says so;
  // the identity's own folder reached through a symbolic link is its own.
  const elsewhere = join(sb.home, "elsewhere");
  const out: WindowColorOutcome = { notes: [] };
  expect(identityWindowColor("work", sb.env, { windowColor: true }, elsewhere, CHROME, out)).toBeUndefined();
  expect(out.notes).toEqual([
    `the window color is written only in the identity's own profile folder, and ${elsewhere} is not it`,
  ]);
  if (process.platform !== "win32") {
    symlinkSync(identityDir("work", sb.env), join(sb.home, "linked"));
    expect(identityWindowColor("work", sb.env, { windowColor: true }, join(sb.home, "linked"), CHROME, out)).toBeTypeOf(
      "function",
    );
  }
});

it("reads the account from Secure Preferences too, where macOS keeps it, and a sign-in takes turno's color away", () => {
  addIdentity("work", sb.env);
  const secure = join(identityDir("work", sb.env), "Default", "Secure Preferences");
  expect(launch("work", { windowColor: true })).toEqual({ notes: [], shown: userColor });
  writeFileSync(secure, JSON.stringify({ google: { services: { account_id: "1234" } } }));
  expect(launch("work", { windowColor: true })).toStrictEqual({ notes: [SIGNED_IN_NOTE], shown: undefined });
  expect(JSON.parse(prefsOf("work"))).not.toHaveProperty("browser.theme");
  expect(existsSync(record("work"))).toBe(false);
  // A Secure Preferences that cannot be read: no color until turno can tell.
  rmSync(secure);
  mkdirSync(secure);
  expect(launch("work", { windowColor: true }).notes).toEqual([
    expect.stringMatching(
      /^whether this profile is signed in to Chrome is unknown: .*Secure Preferences cannot be read/,
    ),
  ]);
  expect(JSON.parse(prefsOf("work"))).not.toHaveProperty("browser.theme");
});

it("another browser, or the login window of another engine, gets no color and loses the one turno wrote for Chrome", () => {
  addIdentity("work", sb.env);
  launch("work", { windowColor: true });
  const out = launch("work", { windowColor: true }, undefined, { channel: "msedge" });
  expect(out.notes).toEqual([expect.stringMatching(/Microsoft Edge keeps its own$/)]);
  expect(JSON.parse(prefsOf("work"))).not.toHaveProperty("browser.theme");
  expect(existsSync(record("work"))).toBe(false);
  expect(launch("work", { windowColor: true }, undefined, { channel: "chrome-beta" }).notes).toEqual([
    expect.stringMatching(/chrome-beta keeps its own$/),
  ]);
  expect(launch("work", { windowColor: true }, undefined, {}).notes).toEqual([
    expect.stringMatching(/the bundled Chromium keeps its own$/),
  ]);
  // Chromium by its own path is Chromium, not Chrome.
  const chromium = { linux: "/usr/bin/chromium", darwin: "/Applications/Chromium.app/Contents/MacOS/Chromium" }[
    process.platform as string
  ];
  if (chromium) {
    launch("work", { windowColor: true });
    expect(launch("work", { windowColor: true }, undefined, { executablePath: chromium }).notes).toEqual([
      "the window color applies to Chrome and Chrome for Testing only: Chromium keeps its own",
    ]);
    expect(JSON.parse(prefsOf("work"))).not.toHaveProperty("browser.theme.user_color2");
  }
  // Nor the login window of an identity on another engine, whatever the browser (it refuses Camoufox).
  for (const [settings, name] of [
    [{ engine: "lightpanda" }, "Lightpanda"],
    [{ attach: "auto" }, "an attached Chrome"],
  ] as const) {
    launch("work", { windowColor: true });
    expect(launch("work", { windowColor: true, ...settings }).notes).toEqual([
      `the window color applies to the Chrome turno launches: ${name} keeps its own`,
    ]);
    expect(JSON.parse(prefsOf("work"))).not.toHaveProperty("browser.theme");
  }
});

it("keeps its record until Chrome's preferences are written, and a record it cannot read never stops a launch", () => {
  addIdentity("work", sb.env);
  launch("work", { windowColor: true });
  const profile = join(identityDir("work", sb.env), "Default");
  // A folder the user cannot write to: not on Windows, and not as root, who writes anyway.
  const canDeny = process.platform !== "win32" && process.getuid?.() !== 0;
  if (canDeny) {
    chmodSync(profile, 0o500);
    try {
      expect(() => launch("work", {})).toThrow();
    } finally {
      chmodSync(profile, 0o700);
    }
  }
  expect(existsSync(record("work"))).toBe(true);
  // The record is replaced whole, never written in place: a read-only stale one is no obstacle.
  launch("work", {});
  writeFileSync(record("work"), JSON.stringify({ version: 1, userColor: -1 }));
  if (canDeny) chmodSync(record("work"), 0o400);
  expect(launch("work", { windowColor: true }).shown).toBe(userColor);
  expect(JSON.parse(readFileSync(record("work"), "utf8"))).toEqual({ version: 1, userColor });
  for (const [text, why] of [
    ["{", /window-color\.json cannot be used/],
    [JSON.stringify({ version: 1, userColor: "red" }), /not \{version: 1, userColor/],
    [JSON.stringify({ version: 1, userColor: 1.5 }), /not \{version: 1, userColor: <a 32-bit integer>\}/],
    [JSON.stringify({ version: 1, userColor: 2 ** 32 }), /not \{version: 1, userColor: <a 32-bit integer>\}/],
    [JSON.stringify({ version: 2, userColor }), /version 2, from a newer turno-browser; update turno-browser/],
  ] as const) {
    // A record turno cannot use never stops a launch, on or off: one line, and the profile and the
    // record stay as they are.
    writeFileSync(record("work"), text);
    const held = prefsOf("work");
    for (const settings of [{}, { windowColor: true }]) {
      expect(launch("work", settings)).toEqual({ notes: [expect.stringMatching(why)] });
      expect(prefsOf("work")).toBe(held);
      expect(readFileSync(record("work"), "utf8")).toBe(text);
    }
  }
  rmSync(record("work"));
  mkdirSync(record("work"));
  const out: WindowColorOutcome = { notes: [] };
  expect(identityWindowColor("work", sb.env, {}, identityDir("work", sb.env), CHROME, out)).toBeUndefined();
  expect(out.notes).toEqual([expect.stringMatching(/cannot be used .*so the window color stays as it is/)]);
});
