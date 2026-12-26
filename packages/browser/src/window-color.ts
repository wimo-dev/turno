import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { replaceFileSync } from "turno-core/paths";
import { type BrowserId, browserLabel, isBrowserId, launchedBrowser } from "./browsers.js";
import { identityDir, identityStateDir } from "./ids.js";

/**
 * identity.json `windowColor`: the identity's Chrome window takes its color. Chrome keeps the
 * color picked in Customize Chrome as a signed 32-bit ARGB integer in `browser.theme.user_color2`
 * with `extensions.theme.id` set to `user_color_theme_id`, and ignores an unsigned number there
 * (measured with Chrome 159). turno writes both before launch, while Chrome is closed, only in the
 * identity's own profile folder, and keeps what it wrote outside the profile: off removes exactly
 * that, and a color the person chose is never touched. A profile signed in to Chrome gets nothing,
 * and loses a color turno wrote before the sign-in: turno's own launches run with sync off, but
 * the same profile in a Chrome with sync on (a client config that drops turno's default switches,
 * or the profile opened outside turno) would carry the color to the account's other Chromes,
 * where off cannot reach it.
 */

/** The identity palettes, in the order their hash picks them: moving one changes every identity. */
const WINDOW_PALETTES = ["ocean", "fern", "violet", "orchid", "moss", "slate"] as const;
type WindowPalette = (typeof WINDOW_PALETTES)[number];

/**
 * The color Chrome tints the window from, per palette (0xRRGGBB). A light window takes a pale tint
 * of it, and a blue or grey seed comes out close to Chrome's own blue, so ocean's is a teal and
 * slate's a warm stone (measured with Chrome for Testing 161).
 */
export const WINDOW_SEEDS: Readonly<Record<WindowPalette, number>> = Object.freeze({
  ocean: 0x00a5b5,
  fern: 0x0b7a5e,
  violet: 0x7a3fe0,
  orchid: 0xc2267e,
  moss: 0x5a8f14,
  slate: 0x7a6f64,
});

const THEME_ID = "user_color_theme_id";

/** FNV-1a, 32 bits, over the UTF-8 bytes of the text: the same number on every machine. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  return h;
}

/** The identity's palette (the pinned one, or the one its id hashes to) and its color as Chrome keeps it. */
export function windowColorOf(id: string, pinned?: WindowPalette): { palette: WindowPalette; userColor: number } {
  const palette = pinned ?? WINDOW_PALETTES[fnv1a(id) % WINDOW_PALETTES.length]!;
  return { palette, userColor: 0xff000000 | WINDOW_SEEDS[palette] | 0 };
}

type Prefs = Record<string, unknown>;
const objectAt = (o: unknown, key: string): Prefs | undefined => {
  const v = (o as Prefs | undefined)?.[key];
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Prefs) : undefined;
};

/** Whether one preferences file names a Chrome account, read only: themes sync for any signed-in profile. */
function signedInToChrome(prefs: Prefs | undefined): boolean {
  const account = objectAt(objectAt(prefs, "google"), "services")?.account_id;
  return typeof account === "string" && account !== "";
}

/**
 * Whether the profile in `userDataDir` is signed in to Chrome: true, false, or why it cannot tell.
 * Chrome keeps the account in `Default/Preferences` on Linux, and in `Default/Secure Preferences`
 * where it enforces the preference (macOS, Windows); both are read, never written. `prefs` is
 * `Preferences` as the caller already holds it. A missing file names no account.
 */
function profileSignedIn(userDataDir: string, prefs?: Prefs): boolean | string {
  if (prefs && signedInToChrome(prefs)) return true;
  for (const name of prefs ? ["Secure Preferences"] : ["Preferences", "Secure Preferences"]) {
    const file = join(userDataDir, "Default", name);
    let read: unknown;
    try {
      read = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      return `whether this profile is signed in to Chrome is unknown: ${file} cannot be read (${(err as Error).message})`;
    }
    if (signedInToChrome(read as Prefs)) return true;
  }
  return false;
}

export const SIGNED_IN_NOTE =
  "this profile is signed in to Chrome, so turno writes no window color there: in a Chrome with sync on, it would reach the account's other Chromes";
export const YIELD_NOTE = "the window keeps the theme color chosen in this profile: turno leaves it";
const windowColorApplies = (browser: BrowserId | "other" | undefined): boolean =>
  browser === "chrome" || browser === "chrome-for-testing";
const otherBrowserNote = (label: string): string =>
  `the window color applies to Chrome and Chrome for Testing only: ${label} keeps its own`;

interface EngineChoice {
  engine?: string;
  attach?: string;
}
/** The engine identity.json names instead of the Chrome turno launches, if it names one. */
const otherEngine = (s: EngineChoice | undefined): string | undefined =>
  s?.attach !== undefined
    ? "an attached Chrome"
    : s?.engine === "camoufox"
      ? "Camoufox"
      : s?.engine === "lightpanda"
        ? "Lightpanda"
        : undefined;
const otherEngineNote = (engine: string): string =>
  `the window color applies to the Chrome turno launches: ${engine} keeps its own`;

/**
 * What `set`, `show` and `doctor` add while the setting is on: another engine or browser, a
 * profile signed in to Chrome (or one whose preferences cannot be read) and the taskbar on Windows.
 */
export function windowColorCaveats(
  settings: ({ browser?: string } & EngineChoice) | undefined,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ["warn" | "info", string][] {
  const out: ["warn" | "info", string][] = [];
  const engine = otherEngine(settings);
  const browser = settings?.browser;
  // A path is the browser installed there: Chrome's own path is Chrome.
  const id =
    browser === undefined || isBrowserId(browser)
      ? browser
      : launchedBrowser({ executablePath: browser }, env, platform);
  if (engine) out.push(["warn", otherEngineNote(engine)]);
  else if (id !== undefined && !windowColorApplies(id)) out.push(["warn", otherBrowserNote(browserLabel(browser!))]);
  const signedIn = profileSignedIn(userDataDir);
  if (signedIn === true) out.push(["warn", SIGNED_IN_NOTE]);
  else if (signedIn !== false) out.push(["warn", signedIn]);
  if (platform === "win32") out.push(["info", "the taskbar icon stays Chrome's on Windows"]);
  return out;
}

/**
 * Edits a profile's preferences in place. On, it writes the color when the profile is not signed
 * in to Chrome (`account`: true, false, or why it cannot tell) and has no theme color or still
 * has the one turno wrote (`wrote`); any other is the person's, and stays. Off, signed in, or when
 * it cannot tell, it removes the two keys only while they hold what turno wrote. Returns its
 * notes, what turno has written now (undefined unless the profile holds it), and the color the
 * window shows when it is turno's.
 */
export function editWindowColor(
  prefs: Prefs,
  on: boolean,
  userColor: number,
  wrote: number | undefined,
  account: boolean | string = signedInToChrome(prefs),
): { notes: string[]; wrote: number | undefined; shown?: number } {
  const [browser, extensions] = [objectAt(prefs, "browser"), objectAt(prefs, "extensions")];
  const [theme, extTheme] = [objectAt(browser, "theme"), objectAt(extensions, "theme")];
  const ours = wrote !== undefined && theme?.user_color2 === wrote && extTheme?.id === THEME_ID;
  if (!on || account !== false) {
    if (ours) {
      delete theme!.user_color2;
      delete extTheme!.id;
      // An object left empty is one turno made: no object is no theme to Chrome.
      for (const [key, parent] of [["browser", browser!] as const, ["extensions", extensions!] as const]) {
        if (!Object.keys(parent.theme as Prefs).length) delete parent.theme;
        if (!Object.keys(parent).length) delete prefs[key];
      }
    }
    const why = !on ? [] : account === true ? [SIGNED_IN_NOTE] : [`${account}; turno writes no window color there`];
    return { notes: why, wrote: undefined };
  }
  if (!ours && (theme?.user_color2 !== undefined || extTheme?.id !== undefined))
    return { notes: [YIELD_NOTE], wrote: undefined };
  prefs.browser = { ...browser, theme: { ...theme, user_color2: userColor } };
  prefs.extensions = { ...extensions, theme: { ...extTheme, id: THEME_ID } };
  return { notes: [], wrote: userColor, shown: userColor };
}

/** What a launch's window color came to: lines for the log, and the color the window shows when it is turno's. */
export interface WindowColorOutcome {
  notes: string[];
  shown?: number;
}

const RECORD = "window-color.json";

/** A folder with its symbolic links followed; as written while it does not exist yet. */
function realPath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return resolve(dir);
    throw err;
  }
}

/**
 * The color turno wrote in the profile, from its record; undefined when there is no record. A
 * record it cannot use throws, and the caller leaves the profile and the record as they are.
 */
function readRecord(file: string): number | undefined {
  const unusable = (why: string) =>
    new Error(
      `turno-browser's record of the window color in ${file} cannot be used (${why}), so the window color stays as it is: move the file aside to let the setting apply again`,
    );
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw unusable((err as Error).message);
  }
  let read: { version?: unknown; userColor?: unknown };
  try {
    read = JSON.parse(text);
  } catch (err) {
    throw unusable((err as Error).message);
  }
  if (typeof read?.version === "number" && read.version > 1)
    throw unusable(`it is version ${read.version}, from a newer turno-browser; update turno-browser`);
  const color = read?.userColor;
  if (read?.version !== 1 || typeof color !== "number" || (color | 0) !== color)
    throw unusable("it is not {version: 1, userColor: <a 32-bit integer>}");
  return color;
}

/**
 * The edit of `quietPasswordServices` for an identity's launch, or undefined when there is none:
 * the setting off with nothing written, or a profile folder that is not the identity's own (with
 * the setting on, a line says so). With the setting on and a browser the color does not apply to,
 * or `settings` naming another engine (`login` opens Chrome for a Lightpanda or attached
 * identity; the agent's Chrome passes only `windowColor`, since it is the Chrome turno launches),
 * it only takes away what turno wrote before, and says so in `out.notes`. What turno wrote is
 * kept in the identity's state folder: written before Chrome's preferences, so it may claim more
 * than is there, and removed only after them.
 */
export function identityWindowColor(
  id: string,
  env: NodeJS.ProcessEnv,
  settings: ({ windowColor?: boolean } & EngineChoice) | undefined,
  userDataDir: string,
  launch: { channel?: string; executablePath?: string },
  out: WindowColorOutcome,
): ((prefs: Prefs) => (() => void) | undefined) | undefined {
  if (realPath(userDataDir) !== realPath(identityDir(id, env))) {
    if (settings?.windowColor === true)
      out.notes.push(
        `the window color is written only in the identity's own profile folder, and ${userDataDir} is not it`,
      );
    return undefined;
  }
  const record = join(identityStateDir(id, env), RECORD);
  let wrote: number | undefined;
  try {
    wrote = readRecord(record);
  } catch (err) {
    // Never a reason not to start, with the setting on or off: one line, and nothing touched.
    out.notes.push((err as Error).message);
    return undefined;
  }
  let on = settings?.windowColor === true;
  const engine = otherEngine(settings);
  if (on && engine) {
    out.notes.push(otherEngineNote(engine));
    on = false;
  } else if (on) {
    const browser = launchedBrowser(launch);
    if (!windowColorApplies(browser)) {
      const label = browser && browser !== "other" ? browserLabel(browser) : (launch.channel ?? launch.executablePath);
      out.notes.push(otherBrowserNote(label ?? "the bundled Chromium"));
      on = false;
    }
  }
  if (!on && wrote === undefined) return undefined;
  return (prefs) => {
    const account = on ? profileSignedIn(userDataDir, prefs) : false;
    const done = editWindowColor(prefs, on, windowColorOf(id).userColor, wrote, account);
    out.notes.push(...done.notes);
    out.shown = done.shown;
    if (done.wrote === wrote) return undefined;
    if (done.wrote === undefined) return () => rmSync(record, { force: true });
    mkdirSync(identityStateDir(id, env), { recursive: true, mode: 0o700 });
    const tmp = `${record}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, userColor: done.wrote }), { mode: 0o600 });
    replaceFileSync(tmp, record);
    return undefined;
  };
}
