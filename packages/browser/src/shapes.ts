import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdirSync as mkdirFS } from "node:fs";
import { identityStateDir } from "./ids.js";
import { dirname, isAbsolute, join } from "node:path";
import { browserPaths } from "turno-core/paths";

/**
 * Browser shape profiles: the settings a bench varies on purpose (which browser, how it names
 * itself, headless or windowed, locale, humanize), written in a file and pointed at by
 * `identity.json` `shape.profile`.
 *
 * A profile file holds no secret and is read at every launch: edit it between attempts and the
 * next launch uses the new shape. That is what lets one identity be measured as "headless shell",
 * then "Chrome named coherently", then "Chrome with a window", with nothing else changed.
 *
 *     { "name": "headless-clock",
 *       "userAgent": "coherent",     // "coherent" | "off" | "auto" | { "custom": "Mozilla/5.0 …" }
 *       "engine": "chrome",          // "chrome" | "camoufox" | "lightpanda"
 *       "window": "headless",        // "headless" | "window"
 *       "locale": "es-MX",
 *       "humanize": "full" }         // "off" | "full" | "auto"
 *
 * `shape` in `identity.json` (format 21):
 *
 *     "shape": { "profile": "bench/headless-clock.json" }
 *
 * A relative `profile` is resolved against `<data>/browser/shapes/`, so a bench keeps its files
 * together and out of an identity's folder.
 */

const SHAPE_KEYS = new Set(["profile"]);
const PROFILE_KEYS = new Set(["name", "userAgent", "engine", "window", "locale", "humanize", "extraArgs"]);
const ENGINES = ["chrome", "camoufox", "lightpanda"] as const;
const WINDOWS = ["headless", "window"] as const;
const HUMANIZE = ["off", "full", "auto"] as const;
const USER_AGENTS = ["coherent", "off", "auto"] as const;

export interface ShapeProfile {
  name?: string;
  userAgent?: (typeof USER_AGENTS)[number] | { custom: string };
  engine?: (typeof ENGINES)[number];
  window?: (typeof WINDOWS)[number];
  locale?: string;
  humanize?: (typeof HUMANIZE)[number];
  /** Chrome switches an experiment needs, kept off unless a profile asks for them. */
  extraArgs?: string[];
}

/** `identity.json` `shape`. */
export interface ShapeSettings {
  profile: string;
}

export class ShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShapeError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Problems with `identity.json` `shape`; empty when valid or absent. */
export function shapeProblems(s: unknown, out: string[]): void {
  if (s === undefined) return;
  if (!isObject(s)) {
    out.push("shape must be an object");
    return;
  }
  for (const k of Object.keys(s)) if (!SHAPE_KEYS.has(k)) out.push(`shape: unknown key "${k}"`);
  if (typeof s.profile !== "string" || !s.profile.trim()) out.push("shape.profile must be a file path");
}

/** Where a relative profile lives: `<data>/browser/shapes/`. */
function shapePath(profile: string, env: NodeJS.ProcessEnv = process.env): string {
  return isAbsolute(profile) ? profile : join(browserPaths(env).browserDir, "shapes", profile);
}

/** Problems with one profile object; empty when valid. */
export function profileProblems(v: unknown): string[] {
  if (!isObject(v)) return ["a shape profile must be an object"];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!PROFILE_KEYS.has(k)) out.push(`unknown key "${k}"`);
  const ua = v.userAgent;
  if (ua !== undefined) {
    if (typeof ua === "string") {
      if (!USER_AGENTS.includes(ua as (typeof USER_AGENTS)[number]))
        out.push(`userAgent must be ${USER_AGENTS.join(", ")}`);
    } else if (!isObject(ua) || typeof ua.custom !== "string" || !ua.custom.trim()) {
      out.push('userAgent must be "coherent", "off", "auto" or { "custom": "<string>" }');
    }
  }
  if (v.engine !== undefined && !ENGINES.includes(v.engine as (typeof ENGINES)[number]))
    out.push(`engine must be one of ${ENGINES.join(", ")}`);
  if (v.window !== undefined && !WINDOWS.includes(v.window as (typeof WINDOWS)[number]))
    out.push(`window must be ${WINDOWS.join(" or ")}`);
  if (v.humanize !== undefined && !HUMANIZE.includes(v.humanize as (typeof HUMANIZE)[number]))
    out.push(`humanize must be one of ${HUMANIZE.join(", ")}`);
  if (v.extraArgs !== undefined && (!Array.isArray(v.extraArgs) || v.extraArgs.some((a) => typeof a !== "string")))
    out.push("extraArgs must be a list of Chrome switches");
  return out;
}

/** Reads and validates the identity's profile, when it has one. Throws loudly when it is missing or wrong. */
export function readShapeProfile(
  shape: ShapeSettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ShapeProfile | undefined {
  if (!shape) return undefined;
  const path = shapePath(shape.profile, env);
  if (!existsSync(path)) throw new ShapeError(`shape.profile "${shape.profile}" does not exist (${path})`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ShapeError(`shape.profile "${shape.profile}" is not valid JSON`);
  }
  const problems = profileProblems(raw);
  if (problems.length) throw new ShapeError(`shape.profile "${shape.profile}": ${problems.join("; ")}`);
  return raw as ShapeProfile;
}

/** Why the profile named by a `--shape` flag cannot be used; undefined when it can. */
export function shapeProfileProblem(profile: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    readShapeProfile({ profile }, env);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

/**
 * What a launch reports about its shape, for `browser_shape`: the profile read, plus the values
 * the profile left empty (the identity's own, or the launch's defaults). Never a secret.
 */
export interface LaunchedShape {
  name?: string;
  /** `"coherent"`, `"off"` or `"custom"`: what the launch asked of the user agent. */
  userAgent: string;
  engine: string;
  /** `"headless"`, `"window"`, or `"auto"` before identity.json and the launch decide. */
  window: string;
  /** The identity's locale when the profile sets none. */
  locale?: string;
  humanize?: string;
  customUserAgent?: string;
}

export function describeShape(settled: {
  name?: string;
  userAgent: "coherent" | undefined;
  customUserAgent?: string;
  engine: string;
  headless?: boolean;
  locale?: string;
  humanize?: string;
}): LaunchedShape {
  return {
    name: settled.name,
    userAgent: settled.customUserAgent !== undefined ? "custom" : (settled.userAgent ?? "off"),
    customUserAgent: settled.customUserAgent,
    engine: settled.engine,
    window: settled.headless === undefined ? "auto" : settled.headless ? "headless" : "window",
    locale: settled.locale,
    humanize: settled.humanize,
  };
}

/**
 * The Chrome switches a shape profile may not set. An exit comes from `egress`/`proxy` only, the
 * profile directory is the launch's, site isolation stays on, extensions have their own key and a
 * user agent goes through `userAgent`. Names match whatever prefix the switch was typed with (`--`,
 * `-`, `/` on Windows) and ignore case and surrounding spaces, which is how Chromium reads argv
 * entries. Every other switch is allowed, with a launch note.
 */
const FORBIDDEN_ARGS: readonly string[] = [
  "--proxy-server",
  "--proxy-bypass-list",
  "--proxy-pac-url",
  "--proxy-auto-detect",
  "--winhttp-proxy-resolver",
  "--no-proxy-server",
  "--host-resolver-rules",
  "--host-rules",
  "--ignore-certificate-errors",
  "--ignore-certificate-errors-spki-list",
  "--disable-site-isolation-trials",
  "--disable-web-security",
  "--no-sandbox",
  "--no-zygote",
  "--disable-setuid-sandbox",
  "--disable-gpu-sandbox",
  "--remote-debugging-port",
  "--remote-debugging-pipe",
  "--remote-allow-origins",
  "--load-extension",
  "--disable-extensions-except",
  "--user-agent",
  "--user-data-dir",
];
/** The features a `--disable-features` may not turn off: site isolation, under any of its names. */
const FORBIDDEN_FEATURES = ["isolateorigins", "isolate-origins", "siteperprocess"];

/** The name of a Chrome switch, as Chromium reads it: no leading spaces, any prefix, lowercased. */
function switchName(arg: string): string {
  const first = arg.trim().split(/[=\s]/, 1)[0] ?? "";
  return `--${first.replace(/^[-/]+/, "").toLowerCase()}`;
}

/** Why a switch is refused, or undefined when it is allowed. */
export function switchRefusal(arg: string): string | undefined {
  const name = switchName(arg);
  if (FORBIDDEN_ARGS.includes(name)) return name;
  if (name === "--dns-over-https-templates" || name.startsWith("--dns-over-https")) return name;
  if (name === "--disable-features") {
    const value = arg.slice(arg.indexOf("=") + 1).toLowerCase();
    // A feature may be named with a trial suffix (`IsolateOrigins<Foo:Trial`): take its head.
    const hit = FORBIDDEN_FEATURES.find((f) => value.split(",").some((v) => v.trim().split(/[<:]/, 1)[0] === f));
    if (hit) return `${name} ${hit}`;
  }
  return undefined;
}

/** What `applyShape` settles for a launch. */
export interface ShapeLaunch {
  /** What `chromeUserAgent` gets: `"coherent"`, or undefined for the browser's own name. */
  userAgent: "coherent" | undefined;
  /** The profile's typed user agent, for `launchOptions.userAgent`. */
  customUserAgent?: string;
  /** The profile's switches, to add to the launch's. */
  args: string[];
  /** `window`: `launchOptions.headless`, when the profile asks for one. */
  headless?: boolean;
  /** `locale`: `--lang` and `--accept-lang` (the engine adds them). */
  locale?: string;
  /** `humanize`: the level the launch runs with. */
  humanize?: string;
}

/**
 * Applies a shape profile to a launch, pure and loud: an engine this launch cannot run, a proxy or
 * user-data-dir switch, or a typed user agent beside a coherent one throws rather than being dropped.
 * `priorUserAgent` is what the launch would use without a profile (tuning, then identity.json).
 */
export function applyShape(profile: ShapeProfile | undefined, priorUserAgent: "coherent" | undefined): ShapeLaunch {
  const out: ShapeLaunch = { userAgent: priorUserAgent, args: [] };
  if (!profile) return out;
  // window, locale and humanize map onto what the launch runs with, so the report is what happened.
  if (profile.window !== undefined) out.headless = profile.window === "headless";
  if (profile.locale !== undefined) out.locale = profile.locale;
  if (profile.humanize !== undefined) out.humanize = profile.humanize;
  if (profile.engine !== undefined && profile.engine !== "chrome")
    throw new ShapeError(
      `shape.profile cannot pick engine "${profile.engine}"; run the chrome shape from the chrome engine`,
    );
  if (profile.userAgent !== undefined) {
    if (profile.userAgent === "coherent") out.userAgent = "coherent";
    else if (profile.userAgent === "off" || profile.userAgent === "auto") out.userAgent = undefined;
    else {
      if (out.userAgent === "coherent")
        throw new ShapeError('shape.profile userAgent { "custom" } and userAgent "coherent" are both set: keep one');
      out.customUserAgent = profile.userAgent.custom;
      out.userAgent = undefined;
    }
  }
  for (const arg of profile.extraArgs ?? []) {
    const refused = switchRefusal(arg);
    if (refused)
      throw new ShapeError(
        `shape.profile extraArgs may not set ${refused}: an exit comes from egress/proxy, site isolation stays on, extensions have their own key and a user agent goes through userAgent`,
      );
    out.args.push(arg);
  }
  return out;
}

/**
 * The shape and exit a launch used, kept in the identity's state folder (mode 0600, no credential)
 * so `browser_shape` reports what happened rather than re-reading files that may have changed. The
 * engine writes it and the tool reads it; a server that never recorded one reports the files.
 */
export interface LaunchRecord {
  at: string;
  engine: string;
  shape?: LaunchedShape;
  /** The named exit the rotation chose, when one did. */
  exit?: string;
  /** The rotation in force at this launch and its rows, as identity.json had them then. */
  egress?: { rotation: string; rows: string[]; used?: string };
}

/** Where the launch record lives: the identity's state folder, beside its other runtime files. */
function recordPath(id: string, env: NodeJS.ProcessEnv): string {
  return join(identityStateDir(id, env), "shape.json");
}

/**
 * Writes the shape and exit a launch used. Best effort: a launch never fails over this note, and a
 * folder a test made is never kept: under a test HOME (`TURNO_TEST_HOME`, set by the sandbox) a
 * failed write throws, so the test's teardown runs with the sandbox still in place.
 */
export function writeLaunchRecord(id: string, record: LaunchRecord, env: NodeJS.ProcessEnv): void {
  try {
    const path = recordPath(id, env);
    mkdirFS(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch (error) {
    if (process.env.TURNO_TEST_HOME) throw error;
    // A read-only state folder keeps the launch working; browser_shape then says nothing was recorded.
  }
}

/** The shape and exit the identity's last launch used, or undefined when none was recorded. */
export function readLaunchRecord(id: string, env: NodeJS.ProcessEnv): LaunchRecord | undefined {
  const path = recordPath(id, env);
  if (!existsSync(path)) return undefined;
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return isObject(v) ? (v as unknown as LaunchRecord) : undefined;
  } catch {
    return undefined;
  }
}
