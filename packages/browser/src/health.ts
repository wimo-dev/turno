import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFileSync } from "turno-core/paths";
import { identityStateDir } from "./ids.js";
import type { HealthCheck } from "./settings.js";
import { names } from "./names.js";

/**
 * Session health: whether an identity is still signed in where it matters. The check
 * in identity.json is a URL plus a text or selector that only a signed-in page shows, as in
 * agent-browser's `--restore-check-text` and Kernel's health checks. The host runs it in the
 * identity's own browser when it launches Chrome (at most every 30 minutes while it passes); a
 * page without the proof marks the identity NEEDS_AUTH, every tool call then fails with a
 * message that tells the user to sign in again (`turno browser login <id>`), and
 * `turno browser doctor` shows it. A page that does not load is an error, not NEEDS_AUTH.
 *
 * The result is kept in `<state>/browser/identities/<id>/health.json`; a login clears it.
 */

type HealthStatus = "ok" | "needs_auth" | "error";

export interface HealthRecord {
  status: HealthStatus;
  url: string;
  checkedAt: string;
  /** Why it is not ok. */
  detail?: string;
}

/** A passing check is trusted this long before the next launch checks again. */
const HEALTH_TTL_MS = 30 * 60_000;
/** After NEEDS_AUTH, calls fail without launching Chrome for this long (no window per call). */
export const NEEDS_AUTH_HOLD_MS = 60_000;

export function healthPath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(identityStateDir(id, env), "health.json");
}

export function readHealth(id: string, env: NodeJS.ProcessEnv = process.env): HealthRecord | undefined {
  try {
    const v = JSON.parse(readFileSync(healthPath(id, env), "utf8")) as Partial<HealthRecord>;
    if (
      (v.status === "ok" || v.status === "needs_auth" || v.status === "error") &&
      typeof v.url === "string" &&
      typeof v.checkedAt === "string"
    )
      return v as HealthRecord;
  } catch {
    /* none, or not a record */
  }
  return undefined;
}

export function writeHealth(id: string, env: NodeJS.ProcessEnv, record: HealthRecord): void {
  const file = healthPath(id, env);
  mkdirSync(identityStateDir(id, env), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  replaceFileSync(tmp, file);
}

/** Forget the last result (after a login), so the next launch checks again. */
export function clearHealth(id: string, env: NodeJS.ProcessEnv = process.env): void {
  rmSync(healthPath(id, env), { force: true });
}

/** Whether a launch should run the check: no result, a failure, another URL, or an old pass. */
export function healthDue(record: HealthRecord | undefined, check: HealthCheck, now: Date = new Date()): boolean {
  if (!record || record.status !== "ok" || record.url !== check.url) return true;
  return now.getTime() - Date.parse(record.checkedAt) > HEALTH_TTL_MS;
}

/** The tool error for an identity that is not signed in. Written for the agent to relay. */
export function needsAuthMessage(id: string, record: HealthRecord): string {
  return (
    `NEEDS_AUTH: browser identity "${id}" is not signed in: ${record.detail ?? "the check failed"} at ${record.url} (checked ${record.checkedAt}). ` +
    `Ask the user to run \`${names().browser} login ${id}\`, sign in and close the window, then call this tool again.`
  );
}

interface LocatorLike {
  first(): LocatorLike;
  waitFor(options: { state: "visible" | "attached"; timeout: number }): Promise<void>;
}

interface FrameLike {
  getByText(text: string): LocatorLike;
  locator(selector: string): LocatorLike;
  url(): string;
}

interface PageLike {
  goto(url: string, options: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
  mainFrame(): FrameLike;
  frames(): FrameLike[];
  on(event: "frameattached", listener: (frame: FrameLike) => void): unknown;
  off(event: "frameattached", listener: (frame: FrameLike) => void): unknown;
  close(): Promise<void>;
}

/** The part of a Playwright BrowserContext the check uses. */
export interface HealthContext {
  newPage(): Promise<PageLike>;
}

export interface HealthOptions {
  navigationTimeoutMs?: number;
  /** How long the proof may take to show after the page loaded. */
  waitMs?: number;
  now?: () => Date;
}

const firstLine = (e: unknown) => String((e as Error).message ?? e).split("\n")[0]!;

/** Second-level labels under a country code that are a public suffix (`example.co.uk`). */
const SHORT_SLD = new Set(["ac", "co", "com", "edu", "gob", "gov", "go", "mil", "ne", "net", "or", "org"]);
/** Hosting domains whose every subdomain is someone else's site. */
const SHARED_HOSTS = new Set([
  "appspot.com",
  "azurewebsites.net",
  "blogspot.com",
  "cloudfront.net",
  "firebaseapp.com",
  "github.io",
  "herokuapp.com",
  "netlify.app",
  "pages.dev",
  "vercel.app",
  "web.app",
  "workers.dev",
]);

/**
 * The site of a host as browsers group it, without a public suffix list: the last two labels
 * (`app.example.com` is `example.com`), three under a country code's public second level
 * (`example.co.uk`) or under a shared hosting domain (`someone.github.io`). An IP address or a
 * one-label host is its own site.
 */
export function siteKey(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(h) || h.includes(":")) return h;
  const labels = h.split(".");
  if (labels.length <= 2) return h;
  const two = labels.slice(-2).join(".");
  const take = SHARED_HOSTS.has(two) || (labels.at(-1)!.length === 2 && SHORT_SLD.has(labels.at(-2)!)) ? 3 : 2;
  return labels.slice(-take).join(".");
}

/**
 * True when a frame at `url` belongs to the site of the page at `page` (`siteKey`):
 * `inbox.example.com` in `www.example.com` does. A frame of another site (an ad, a support chat,
 * a widget with its own account) does not prove the page's sign-in, even when it shows a
 * sign-out link of its own.
 */
export function sameSiteFrame(url: string, page: string): boolean {
  let a: string;
  let b: string;
  try {
    a = new URL(url).hostname;
    b = new URL(page).hostname;
  } catch {
    return false;
  }
  return !!a && !!b && siteKey(a) === siteKey(b);
}

/**
 * Waits until `find` matches in the page or in any of its frames of the page's own site, a frame
 * that attaches while it waits included: a signed-in app often lives in an iframe of the page the
 * check loads. The page's own frame waits the whole time, so its timeout (or its error, such as a
 * selector that does not parse) is the answer when no frame matched; a frame that goes away,
 * never matches or belongs to another site (`sameSiteFrame`, read when it matches, since a frame
 * attaches before it loads its address) is not.
 */
function inAnyFrame(
  page: PageLike,
  find: (frame: FrameLike) => LocatorLike,
  state: "visible" | "attached",
  timeout: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const main = page.mainFrame();
    const deadline = Date.now() + timeout;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      page.off("frameattached", watch);
      if (error) reject(error);
      else resolve();
    };
    const watch = (frame: FrameLike) => {
      const left = frame === main ? timeout : deadline - Date.now();
      if (left <= 0) return;
      find(frame)
        .first()
        .waitFor({ state, timeout: left })
        .then(
          () => {
            if (frame === main || sameSiteFrame(frame.url(), main.url())) finish();
          },
          (err: Error) => {
            if (frame === main) finish(err);
          },
        );
    };
    page.on("frameattached", watch);
    for (const frame of page.frames()) watch(frame);
  });
}

/** Runs the check in a new tab of the identity's browser and closes the tab. */
export async function runHealthCheck(
  context: HealthContext,
  check: HealthCheck,
  opts: HealthOptions = {},
): Promise<HealthRecord> {
  const now = opts.now ?? (() => new Date());
  const done = (status: HealthStatus, detail?: string): HealthRecord => ({
    status,
    url: check.url,
    checkedAt: now().toISOString(),
    ...(detail ? { detail } : {}),
  });
  const page = await context.newPage();
  try {
    try {
      await page.goto(check.url, { waitUntil: "domcontentloaded", timeout: opts.navigationTimeoutMs ?? 20_000 });
    } catch (err) {
      return done("error", `could not load the page: ${firstLine(err)}`);
    }
    const waitMs = opts.waitMs ?? 10_000;
    const proofs: [(frame: FrameLike) => LocatorLike, "visible" | "attached", string][] = [];
    const { text, selector } = check;
    if (text) proofs.push([(f) => f.getByText(text), "visible", `the page did not show "${text}"`]);
    if (selector) proofs.push([(f) => f.locator(selector), "attached", `no element matched ${selector}`]);
    for (const [find, state, missing] of proofs) {
      try {
        await inAnyFrame(page, find, state, waitMs);
      } catch (err) {
        if ((err as Error).name === "TimeoutError") return done("needs_auth", missing);
        return done("error", firstLine(err));
      }
    }
    return done("ok");
  } finally {
    await page.close().catch(() => {});
  }
}
