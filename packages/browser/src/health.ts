import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDomain } from "tldts";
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
 * The result is kept in `<state>/browser/identities/<id>/health.json`, for doctor and status: a
 * new launch checks again rather than trust a failure there, and a sign-in checks again too.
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
/** After a server's own check found NEEDS_AUTH, its calls fail without launching Chrome for this long. */
export const NEEDS_AUTH_HOLD_MS = 60_000;

/**
 * What a browser that waits for a sign-in (`gate`) does with a call: `open` with no gate, or with
 * no check of the identity's own any more (turned off or removed while it waits); `recheck` once
 * the gate is older than the hold; else `closed`.
 */
export function gateState(
  gate: HealthRecord | undefined,
  ownCheck: boolean,
  now = Date.now(),
): "open" | "closed" | "recheck" {
  if (!gate || !ownCheck) return "open";
  return now - Date.parse(gate.checkedAt) >= NEEDS_AUTH_HOLD_MS ? "recheck" : "closed";
}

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
  filter(options: { visible: true }): LocatorLike;
  and(locator: LocatorLike): LocatorLike;
  waitFor(options: { state: "visible" | "attached"; timeout: number }): Promise<void>;
}

interface FrameLike {
  getByText(text: string | RegExp): LocatorLike;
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

/**
 * The site of a host as browsers group it: its registrable domain under the public suffix list,
 * private suffixes included (`tldts`). `app.example.com` is `example.com`, `example.co.uk` stays
 * whole, and two tenants of a shared hosting domain (`someone.github.io`, `someone.onrender.com`)
 * are two sites. An IP address, a one-label host and a host the list has no domain for are their
 * own site.
 */
export function siteKey(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  return getDomain(h, { allowPrivateDomains: true }) ?? h;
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

/** Controls whose words prove nothing: a link, a button or a label shows signed out too. */
const CONTROLS = ["a", "button", "label", "select", "option", "summary", "textarea"]
  .concat(["link", "button", "menuitem", "tab", "option", "checkbox", "radio", "switch"].map((r) => `[role=${r}]`))
  .map((c) => `:not(${c}):not(${c} *)`)
  .join("");

/**
 * The two ways a text proof shows. The first copy of the text in the page, once visible, as
 * always (a substring, case and spacing aside). Or a visible element whose whole text is the
 * words, case and spacing aside, that is no control and in none: a signed-in page can keep a
 * hidden copy first (a closed menu) and render its visible heading later, and the first way
 * waits on the hidden copy only.
 */
function textFinds(text: string): ((frame: FrameLike) => LocatorLike)[] {
  const words = text
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const whole = new RegExp(`^\\s*${words.join("\\s+")}\\s*$`, "i");
  return [(f) => f.getByText(text), (f) => f.getByText(whole).and(f.locator(CONTROLS)).filter({ visible: true })];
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
    const proofs: [((frame: FrameLike) => LocatorLike)[], "visible" | "attached", string][] = [];
    const { text, selector } = check;
    if (text) proofs.push([textFinds(text), "visible", `the page did not show "${text}"`]);
    if (selector) proofs.push([[(f) => f.locator(selector)], "attached", `no element matched ${selector}`]);
    for (const [finds, state, missing] of proofs) {
      try {
        await Promise.any(finds.map((find) => inAnyFrame(page, find, state, waitMs))).catch((err: AggregateError) => {
          // The first way's error stands for all of them.
          throw err.errors[0];
        });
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
