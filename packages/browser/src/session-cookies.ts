import { type Dirent, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page } from "patchright-core";
import { replaceFileSync } from "turno-core/paths";
import { identityStateDir } from "./ids.js";
import type { IdentitySettings } from "./settings.js";

/**
 * Session cookies: cookies without an expiry, which Chrome drops when it exits. A site that signs
 * in with one forgets the identity at every restart: after the idle close of a background server
 * (15 minutes by default), and as soon as the person closes the `login` window.
 *
 * identity.json `"keepSessionCookies": true` keeps them with Chrome's own session restore
 * (`--restore-last-session`, the switch form of "Continue where you left off"): Chrome then writes
 * session cookies to the profile's cookie store like any other cookie, encrypted the same way, and
 * loads them at the next launch. Measured with Chrome 157 under patchright-core 1.64 (headless
 * and headed): a session cookie survives a clean close and a SIGKILL that comes 30 seconds or
 * more after it was set (Chrome writes its cookie store every 30 seconds), and is lost in a
 * SIGKILL before that.
 *
 * Session restore also reopens the tabs of the last session, which Chrome saves in the profile's
 * `Sessions` folder. turno removes that folder before each launch with the setting
 * (`launchWithoutLastSessionTabs`): Chrome loads the session cookies from its cookie store whenever
 * session restore is on, saved tabs or not, so the sign-in stays and no tab comes back. A launch
 * that restored saved tabs now and then opened no page at all on a busy Windows machine, and
 * Playwright's launch waits for the first page, so it never finished.
 *
 * turno never handles the values: Chrome keeps them. While the setting is off, what turno keeps
 * is a note of the sign-in sites (by hand, in the vault, the health check) that had session
 * cookies, taken after each page load and before turno closes Chrome (`session-cookies.json` in
 * the identity's state folder, no cookie names or values, no other site), so `show` and `status`
 * can say when a sign-in rests on cookies that end with Chrome.
 *
 * With the default mock keychain (`keychain` unset or `"mock"`), Chrome encrypts its cookie store
 * with a fixed key, so whoever can read the profile folder can use a session kept this way, which
 * before ended with Chrome; `keychain: "system"` ties the key to the system's store.
 */

/** Chrome's switch for "Continue where you left off", which also keeps session cookies. */
const SESSION_RESTORE_SWITCH = "--restore-last-session";

/**
 * The warning when `keepSessionCookies` is on and the engine is WebKit: it has no effect there,
 * since WebKit starts each time in a fresh context, with no profile to keep session cookies in.
 * `set`, `show`, `status` and a start that goes through print it; the setting stays, as the
 * person chose it. Undefined otherwise.
 */
export function keepSessionCookiesNoEffect(
  engine: string | undefined,
  settings: Pick<IdentitySettings, "keepSessionCookies"> | undefined,
): string | undefined {
  if (engine !== "webkit" || settings?.keepSessionCookies !== true) return undefined;
  return 'keepSessionCookies has no effect with engine "webkit": WebKit does not keep session cookies across restarts, so the setting changes nothing there';
}

/** The Chrome switches for an identity's `keepSessionCookies`. */
export function sessionCookieArgs(settings: Pick<IdentitySettings, "keepSessionCookies"> | undefined): string[] {
  return settings?.keepSessionCookies === true ? [SESSION_RESTORE_SWITCH] : [];
}

/**
 * Before a Chrome launch on the profile at `userDataDir` with `keepSessionCookies`: removes the
 * tabs Chrome saved of the last session, so session restore brings back the session cookies and
 * no tab. Chrome saves them in `<profile>/Sessions` of the profile it opens, `Default` unless the
 * person made another in the `login` window or a `--profile-directory` switch picks one, so every
 * profile folder's is removed. Does nothing without the setting. A folder that is there and cannot
 * be removed (on Windows, a file another program holds open past three retries) fails with the
 * identity's name: the launch would otherwise restore those tabs.
 */
export function forgetLastSessionTabs(
  userDataDir: string,
  settings: Pick<IdentitySettings, "keepSessionCookies"> | undefined,
  identity?: string,
): void {
  if (settings?.keepSessionCookies !== true) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(userDataDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const saved = join(userDataDir, entry.name, "Sessions");
    try {
      rmSync(saved, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      const who = identity ? `identity "${identity}"` : "this profile";
      throw new Error(
        `keepSessionCookies of ${who}: could not remove the tabs Chrome saved of the last session (${saved}): ${(err as Error).message}. Close what holds the folder open, then start again.`,
      );
    }
  }
}

/**
 * Launches Chrome with `launch` after `forgetLastSessionTabs`, so every launch on the profile
 * starts without the last session's tabs: a launch that restored them could open no page at all
 * on a busy Windows machine, and Playwright's launch waits for the first page. That includes a
 * launch right after another one on the same profile, whose own tab Chrome has just saved.
 */
export async function launchWithoutLastSessionTabs<T>(
  userDataDir: string,
  settings: Pick<IdentitySettings, "keepSessionCookies"> | undefined,
  identity: string | undefined,
  launch: () => Promise<T>,
): Promise<T> {
  forgetLastSessionTabs(userDataDir, settings, identity);
  return await launch();
}

/**
 * The host names of the cookies that end with Chrome, as `cookies()` lists them (`expires` -1);
 * with `signIns`, only those of a sign-in site (the same host or a parent or child domain).
 */
export function sessionCookieHosts(
  cookies: readonly { domain: string; expires: number }[],
  signIns?: readonly string[],
): string[] {
  const hosts = new Set<string>();
  for (const c of cookies) if (c.expires === -1 && c.domain) hosts.add(c.domain.replace(/^\./, "").toLowerCase());
  const kept = signIns ? [...hosts].filter((c) => signIns.some((h) => covers(c, h.toLowerCase()))) : [...hosts];
  return kept.sort();
}

/** What turno saw the last time it closed the identity's Chrome. */
export interface SessionCookieNote {
  at: string;
  /** Host names that had session cookies, without a leading dot. */
  hosts: string[];
}

function notePath(id: string, env: NodeJS.ProcessEnv): string {
  return join(identityStateDir(id, env), "session-cookies.json");
}

export function readSessionCookieNote(id: string, env: NodeJS.ProcessEnv = process.env): SessionCookieNote | undefined {
  try {
    const v = JSON.parse(readFileSync(notePath(id, env), "utf8")) as Partial<SessionCookieNote>;
    if (typeof v.at === "string" && Array.isArray(v.hosts) && v.hosts.every((h) => typeof h === "string"))
      return { at: v.at, hosts: v.hosts };
  } catch {
    /* none, or not a note */
  }
  return undefined;
}

export function writeSessionCookieNote(id: string, env: NodeJS.ProcessEnv, hosts: readonly string[]): void {
  const file = notePath(id, env);
  mkdirSync(identityStateDir(id, env), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const note: SessionCookieNote = { at: new Date().toISOString(), hosts: [...hosts] };
  writeFileSync(tmp, `${JSON.stringify(note, null, 2)}\n`, { mode: 0o600 });
  replaceFileSync(tmp, file);
}

/**
 * Notes the hosts with session cookies before turno closes the identity's Chrome. Best effort: a
 * Chrome that is already gone, or a state folder that cannot be written, leaves the last note.
 */
export async function noteSessionCookies(
  context: BrowserContext,
  id: string,
  env: NodeJS.ProcessEnv,
  signIns: () => readonly string[],
): Promise<void> {
  try {
    writeSessionCookieNote(id, env, sessionCookieHosts(await context.cookies(), signIns()));
  } catch {
    /* the note is a hint for show and status; closing goes on */
  }
}

/**
 * Keeps the note current while Chrome runs: after each page load, the hosts with session
 * cookies, written when they changed. Chrome can close without turno asking first (the MCP client
 * goes away and Playwright closes every browser at exit), so a note taken only at close would miss
 * those. One read at a time; loads that come during one are covered by one more read after it.
 */
export function watchSessionCookies(
  context: BrowserContext,
  id: string,
  env: NodeJS.ProcessEnv,
  signIns: () => readonly string[],
): void {
  let last = readSessionCookieNote(id, env)?.hosts.join(" ");
  let running = false;
  let again = false;
  const note = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        const hosts = sessionCookieHosts(await context.cookies(), signIns());
        if (hosts.join(" ") !== last) {
          writeSessionCookieNote(id, env, hosts);
          last = hosts.join(" ");
        }
      } while (again);
    } catch {
      /* closed meanwhile: the note stays as it was */
    } finally {
      running = false;
    }
  };
  const watch = (page: Page) => page.on("load", () => void note());
  for (const page of context.pages()) watch(page);
  context.on("page", watch);
}

/**
 * True when a cookie host and a sign-in host belong together: the same host, a parent domain's
 * cookie, or a cookie of a host under the sign-in site (sign-in sites are kept without "www.").
 */
function covers(cookieHost: string, host: string): boolean {
  return host === cookieHost || host.endsWith(`.${cookieHost}`) || cookieHost.endsWith(`.${host}`);
}

/**
 * The sites an identity signs in to whose cookies, at the last close, included session cookies:
 * the hosts of the sign-ins by hand, the vault's origins and the health check, matched against the
 * note. Empty without a note.
 */
export function signInOnSessionCookies(note: SessionCookieNote | undefined, signInHosts: readonly string[]): string[] {
  if (!note?.hosts.length) return [];
  const out = new Set<string>();
  for (const host of signInHosts) {
    const h = host.toLowerCase();
    if (note.hosts.some((c) => covers(c, h))) out.add(h);
  }
  return [...out].sort();
}

/** The host of a URL, or undefined. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The note a sign-in window leaves when it closes: the hosts of its session cookies that are a
 * sign-in's (`signIns`, as `signInHosts` gives them), or undefined while the identity keeps its
 * session cookies (nothing ends with Chrome, so there is nothing to note).
 */
export function loginSessionNote(
  cookies: readonly { domain: string; expires: number }[],
  signIns: readonly string[],
  keep: boolean,
): string[] | undefined {
  return keep ? undefined : sessionCookieHosts(cookies, signIns);
}

/** Where an identity signs in: the hosts of its sign-ins by hand, its vault and its health check. */
export function signInHosts(
  login: readonly string[],
  vault: readonly string[],
  healthUrl: string | undefined,
): string[] {
  const health = healthUrl ? hostOf(healthUrl) : undefined;
  return [...new Set([...login, ...vault, ...(health ? [health] : [])].map((h) => h.toLowerCase()))];
}

/**
 * The line for `keepSessionCookies` on an engine that is not the Chrome turno starts (attach mode,
 * read mode, Camoufox), in the form of `keepSessionCookiesNoEffect`: the setting is Chrome's
 * session restore, so it applies only there.
 */
function keepSessionCookiesNotChrome(engine: string): string {
  const where = engine === "attach" ? "in attach mode" : `with engine "${engine}"`;
  return `keepSessionCookies has no effect ${where}: it applies only to the Chrome turno starts`;
}

/**
 * What `show` and `status` say about session cookies, or undefined when there is nothing to say:
 * that they are kept, or which sign-ins end when Chrome closes and how to keep them. `engines` are
 * the ones the identity starts on (`launchEngines`). Only the Chrome turno starts keeps them; on
 * WebKit the setting changes nothing, said with the same line as `set` and the launch, and on the
 * other engines it applies only to that Chrome. With no engine that starts, there is nothing to say.
 */
export function sessionCookieLine(
  keep: boolean,
  signIns: readonly string[],
  setFlag: string,
  engines: readonly string[],
): { kept: boolean; endWithChrome: string[]; text: string } | undefined {
  if (keep) {
    const onChrome = engines.includes("chrome");
    const lines = [
      ...(onChrome ? ["kept when Chrome closes (Chrome's session restore, without the last session's tabs)"] : []),
      ...engines
        .filter((e) => e !== "chrome")
        .map((e) =>
          e === "webkit"
            ? (keepSessionCookiesNoEffect("webkit", { keepSessionCookies: true }) as string)
            : keepSessionCookiesNotChrome(e),
        ),
    ];
    return lines.length ? { kept: onChrome, endWithChrome: [], text: lines.join("; ") } : undefined;
  }
  if (!signIns.length) return undefined;
  const list =
    signIns.length > 4 ? `${signIns.slice(0, 4).join(", ")} and ${signIns.length - 4} more` : signIns.join(", ");
  return {
    kept: false,
    endWithChrome: [...signIns],
    text: `the sign-in on ${list} uses cookies that end when Chrome closes (at an idle close too); ${setFlag} keeps them`,
  };
}
