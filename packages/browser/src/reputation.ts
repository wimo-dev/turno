import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page } from "patchright-core";
import { API_BLOCK_VENDORS } from "./challenge-markers.js";
import { BROWSER_IDS } from "./browsers.js";
import { type ChallengeKind, classifyChallenge } from "./detectors.js";
import type { EngineId } from "./engine.js";
import { sameSiteFrame, siteKey } from "./health.js";
import { IdentityError, identityStateDir } from "./ids.js";
import { identityExists, listIdentities } from "./identities.js";

/**
 * The reputation log: every challenge a page of an identity showed, one JSON line in
 * `<state>/browser/identities/<id>/reputation.jsonl`:
 *
 *     {"ts":"2026-11-17T16:00:00.000Z","site":"mail.example.com","kind":"verify","markers":["verify it's you"]}
 *
 * Only the host name and the matched phrases (from the fixed list in `detectors.ts`): no path,
 * no query, no page content. A site's reputation is not a score a test page gives; it is how
 * often the site stops the identity, and whether that goes up or down. `turno browser
 * reputation` shows the counts and the trend of the last 7 days against the 7 before.
 *
 * With captcha solving on (identity.json `captcha`), each attempt of `browser_solve_captcha`
 * is a line of its own, with the widget kind, the provider and whether it worked:
 *
 *     {"ts":"2026-11-19T16:00:00.000Z","site":"shop.example.com","kind":"solve","widget":"recaptcha","provider":"task-api","ok":true}
 *
 * A refused fetch or XHR of a page's own site is an `api-block` line (`watchApiBlocks`): `site` the page's host.
 * An older turno-browser skips those lines when it reads the log.
 *
 * Challenge and api-block lines say which engine and browser saw them (`engine`, and `browser`
 * for the chrome engine, see `launchedBrowser`); a line from before they were logged has neither.
 */

/** Which engine and browser saw a line; both absent on a line from before they were logged. */
interface SeenBy {
  engine?: string;
  browser?: string;
}

/** The engines a line can name; a Record so that a new engine has to be added here. */
const ENGINES: Record<EngineId, true> = {
  chrome: true,
  upstream: true,
  lightpanda: true,
  attach: true,
  camoufox: true,
  webkit: true,
};

/**
 * A line's `engine` and `browser` when both are known values (an engine, and one of `BROWSER_IDS`
 * or `other` for the chrome engine's browser); otherwise neither, so the report counts the line as
 * `unknown` and never shows what a hand edit or another tool wrote there.
 */
function knownSeenBy<T extends SeenBy>(e: T): T {
  const { engine, browser, ...rest } = e;
  const engineOk = typeof engine === "string" && Object.hasOwn(ENGINES, engine);
  const browserOk =
    browser === undefined ||
    (typeof browser === "string" && ((BROWSER_IDS as readonly string[]).includes(browser) || browser === "other"));
  return (engineOk && browserOk ? e : rest) as T;
}

/** What a page load showed: its host name, the kind and the matched phrases. */
export interface PageChallenge {
  site: string;
  kind: ChallengeKind;
  markers: string[];
}

/**
 * The kinds the log keeps: a session that ended, a sign-in that asks for its one-time code, or a
 * site that cannot serve the page right now, is not the site stopping the browser.
 */
type LoggedKind = Exclude<ChallengeKind, "signed-out" | "code" | "unavailable">;

export interface ChallengeEvent extends PageChallenge, SeenBy {
  ts: string;
  kind: LoggedKind;
}

/** One `browser_solve_captcha` attempt. Never the token, the key or the page's path. */
export interface SolveEvent {
  ts: string;
  site: string;
  kind: "solve";
  widget: string;
  provider: string;
  ok: boolean;
}

/**
 * A fetch or XHR of the page's own site that the site refused: `high` when a vendor's header says its edge refused it
 * (`API_BLOCK_VENDORS`), with `vendor`; `possible` otherwise, whatever the status: a 401 is often a session that ended.
 */
export interface ApiBlockEvent extends SeenBy {
  ts: string;
  site: string;
  kind: "api-block";
  host: string;
  path: string;
  status: number;
  confidence: "high" | "possible";
  vendor?: string;
}

export interface SiteSummary {
  site: string;
  total: number;
  /** Captchas a solver answered (identity.json `captcha`); not counted in `total`. */
  solved: number;
  captcha: number;
  verify: number;
  block: number;
  /** Pages that said the account is locked or suspended. */
  locked: number;
  /** Fetches or XHRs of the site's pages refused with 401, 403, 406 or 429 (`api-block`). */
  apiBlock: number;
  last7d: number;
  prev7d: number;
  trend: "up" | "down" | "flat";
  lastSeen: string;
  /** How many of `total` each engine and browser saw; null for lines from before they were logged. */
  seenBy: { engine: string | null; browser: string | null; count: number }[];
}

export interface IdentityReputation {
  id: string;
  file: string;
  total: number;
  sites: SiteSummary[];
}

/** The log keeps about this many bytes; older lines go first. */
const MAX_BYTES = 1024 * 1024;
const DAY = 86_400_000;

export function reputationPath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(identityStateDir(id, env), "reputation.jsonl");
}

export function recordChallenge(
  id: string,
  env: NodeJS.ProcessEnv,
  event: Omit<ChallengeEvent, "ts">,
  now: Date = new Date(),
): void {
  const { site, kind, markers, engine, browser } = event;
  appendLine(id, env, { ts: now.toISOString(), site, kind, markers, engine, browser });
}

/** Logs one captcha solving attempt. */
export function recordSolve(
  id: string,
  env: NodeJS.ProcessEnv,
  event: Omit<SolveEvent, "ts" | "kind">,
  now: Date = new Date(),
): void {
  const line: SolveEvent = {
    ts: now.toISOString(),
    site: event.site,
    kind: "solve",
    widget: event.widget,
    provider: event.provider,
    ok: event.ok,
  };
  appendLine(id, env, line);
}

export function recordApiBlock(id: string, env: NodeJS.ProcessEnv, e: Omit<ApiBlockEvent, "ts">, now = new Date()) {
  appendLine(id, env, { ts: now.toISOString(), ...e });
}

function appendLine(id: string, env: NodeJS.ProcessEnv, line: ChallengeEvent | SolveEvent | ApiBlockEvent): void {
  const file = reputationPath(id, env);
  mkdirSync(identityStateDir(id, env), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  try {
    // Past the cap, api-block lines go first, oldest first, so refused fetches never push a block line out.
    let over = statSync(file).size - MAX_BYTES / 2;
    if (over > MAX_BYTES / 2) {
      let lines = readFileSync(file, "utf8").trim().split("\n");
      lines = lines.filter((l) => {
        if (over <= 0 || !l.includes('"kind":"api-block"')) return true;
        over -= Buffer.byteLength(l) + 1;
        return false;
      });
      if (over > MAX_BYTES / 2) lines = lines.slice(Math.floor(lines.length / 2));
      writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
    }
  } catch {
    /* trimming is best effort */
  }
}

function isEvent(v: unknown): v is ChallengeEvent {
  const e = v as Partial<ChallengeEvent> | null;
  return (
    typeof e === "object" &&
    e !== null &&
    typeof e.ts === "string" &&
    typeof e.site === "string" &&
    (e.kind === "captcha" || e.kind === "verify" || e.kind === "block" || e.kind === "locked") &&
    Array.isArray(e.markers)
  );
}

function isSolve(v: unknown): v is SolveEvent {
  const e = v as Partial<SolveEvent> | null;
  return (
    typeof e === "object" &&
    e !== null &&
    e.kind === "solve" &&
    typeof e.ts === "string" &&
    typeof e.site === "string" &&
    typeof e.ok === "boolean"
  );
}

function readLines<T>(id: string, env: NodeJS.ProcessEnv, keep: (v: unknown) => v is T): T[] {
  let text: string;
  try {
    text = readFileSync(reputationPath(id, env), "utf8");
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (keep(v)) out.push(v);
    } catch {
      /* a torn or foreign line */
    }
  }
  return out;
}

/**
 * Every site the identity's log names, of any kind and age, for a decision that must fail closed
 * (the typing budget of `auto`): no log yet is an empty list, but a log that cannot be read, or a
 * line no site can be read from, is undefined. A line that does not parse as JSON (torn by a
 * crash mid-write) still counts when its `"site"` can be read; a line of a kind this version does
 * not know counts too.
 */
export function readLoggedSites(id: string, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  let text: string;
  try {
    text = readFileSync(reputationPath(id, env), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  const sites = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let site: unknown;
    try {
      site = (JSON.parse(line) as { site?: unknown } | null)?.site;
    } catch {
      site = /"site"\s*:\s*"([^"\\]+)"/.exec(line)?.[1];
    }
    if (typeof site !== "string" || !site) return undefined;
    sites.add(site);
  }
  return [...sites];
}

/** Every refused fetch or XHR of the identity's log, oldest first. */
export function readApiBlocks(id: string, env: NodeJS.ProcessEnv = process.env): ApiBlockEvent[] {
  const ok = (e: Partial<ApiBlockEvent> | null) => e?.kind === "api-block" && typeof e.ts === "string" && !!e.site;
  return readLines(id, env, (v): v is ApiBlockEvent => ok(v as Partial<ApiBlockEvent> | null)).map(knownSeenBy);
}

/** Every challenge of the identity's log, oldest first. Lines that do not parse are skipped. */
export function readChallenges(id: string, env: NodeJS.ProcessEnv = process.env): ChallengeEvent[] {
  return readLines(id, env, isEvent).map(knownSeenBy);
}

/** Every captcha solving attempt of the identity's log, oldest first. */
export function readSolves(id: string, env: NodeJS.ProcessEnv = process.env): SolveEvent[] {
  return readLines(id, env, isSolve);
}

/** Counts per site, most recent first, with the trend of the last 7 days against the 7 before. */
export function summarizeChallenges(
  events: readonly (ChallengeEvent | ApiBlockEvent)[],
  now: Date = new Date(),
  solves: readonly SolveEvent[] = [],
): SiteSummary[] {
  const bySite = new Map<string, SiteSummary>();
  const t = now.getTime();
  const empty = (site: string, ts: string): SiteSummary => ({
    site,
    total: 0,
    solved: 0,
    captcha: 0,
    verify: 0,
    block: 0,
    locked: 0,
    apiBlock: 0,
    last7d: 0,
    prev7d: 0,
    trend: "flat",
    lastSeen: ts,
    seenBy: [],
  });
  for (const e of events) {
    const s = bySite.get(e.site) ?? empty(e.site, e.ts);
    s.total++;
    const [engine, browser] = [e.engine ?? null, e.browser ?? null];
    const seen = s.seenBy.find((x) => x.engine === engine && x.browser === browser);
    if (seen) seen.count++;
    else s.seenBy.push({ engine, browser, count: 1 });
    s[e.kind === "api-block" ? "apiBlock" : e.kind]++;
    const age = t - Date.parse(e.ts);
    if (age <= 7 * DAY) s.last7d++;
    else if (age <= 14 * DAY) s.prev7d++;
    if (e.ts > s.lastSeen) s.lastSeen = e.ts;
    bySite.set(e.site, s);
  }
  for (const e of solves) {
    if (!e.ok) continue;
    const s = bySite.get(e.site) ?? empty(e.site, e.ts);
    s.solved++;
    if (e.ts > s.lastSeen) s.lastSeen = e.ts;
    bySite.set(e.site, s);
  }
  for (const s of bySite.values()) s.trend = s.last7d > s.prev7d ? "up" : s.last7d < s.prev7d ? "down" : "flat";
  return [...bySite.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || a.site.localeCompare(b.site));
}

/**
 * The report of `turno browser reputation`: the identities asked for, or every one; with `site`,
 * only the lines of that site (`siteKey`: `mail.example.com` and `example.com` are one site).
 */
export function reputationReport(
  env: NodeJS.ProcessEnv = process.env,
  ids?: readonly string[],
  now: Date = new Date(),
  site?: string,
): { identities: IdentityReputation[] } {
  const keep = (e: { site: string }) => site === undefined || siteKey(e.site) === siteKey(site);
  const list = ids?.length ? [...ids] : listIdentities(env).map((i) => i.id);
  for (const id of list) if (!identityExists(id, env)) throw new IdentityError(`identity "${id}" does not exist`);
  return {
    identities: list.map((id) => {
      const events = [...readChallenges(id, env), ...readApiBlocks(id, env)].filter(keep);
      return {
        id,
        file: reputationPath(id, env),
        total: events.length,
        sites: summarizeChallenges(events, now, readSolves(id, env).filter(keep)),
      };
    }),
  };
}

interface WatchedPage {
  url(): string;
  content(): Promise<string>;
  on(event: "load", listener: () => void): unknown;
  off?(event: "load", listener: () => void): unknown;
}

interface WatchedContext {
  pages(): WatchedPage[];
  on(event: "page", listener: (page: WatchedPage) => void): unknown;
  off?(event: "page", listener: (page: WatchedPage) => void): unknown;
}

export interface WatchOptions {
  /** The same site and kind within this long counts once (a reload loop). */
  dedupeMs?: number;
  now?: () => number;
  /**
   * Hears every check of a page load as it starts, with what it will find (any challenge, also
   * one the log counts once), so a tool result can say the page it ended on is one.
   */
  onCheck?: (page: WatchedPage, found: Promise<PageChallenge | undefined>) => void;
}

/**
 * Whether browser_login can answer a code page from the vault: the page asks for a code an
 * authenticator app makes (not one sent by email or text message, which a TOTP cannot be), the
 * vault keeps a TOTP secret for the page's site (`totpHosts`, a parent or child domain counts),
 * and the identity's policy does not turn TOTP off.
 */
export function vaultAnswersCode(
  page: { kind: ChallengeKind; site: string; markers: readonly string[] },
  totpHosts: readonly string[],
  totpOff: boolean,
): boolean {
  if (page.kind !== "code" || totpOff) return false;
  if (page.markers.some((m) => m === "channel: email" || m === "channel: sms")) return false;
  return sameSite(page.site, totpHosts);
}

/**
 * Whether browser_login can answer a code page through the person's one-time code helper
 * (`code-helper.ts`): one is set (`helperSet`), the vault keeps a sign-in without a TOTP secret
 * for the page's site (`hostsWithoutTotp`), and the identity's policy does not turn one-time codes
 * off. That is when browser_login asks the helper, whatever channel the page names.
 */
export function helperAnswersCode(
  page: { kind: ChallengeKind; site: string; markers: readonly string[] },
  hostsWithoutTotp: readonly string[],
  totpOff: boolean,
  helperSet: boolean,
): boolean {
  if (page.kind !== "code" || totpOff || !helperSet) return false;
  return sameSite(page.site, hostsWithoutTotp);
}

/** Whether `site` is one of `hosts`, or a parent or child domain of one. */
function sameSite(site: string, hosts: readonly string[]): boolean {
  return hosts.some((h) => h === site || site.endsWith(`.${h}`) || h.endsWith(`.${site}`));
}

/**
 * Whether a challenge page needs the person (a notification, and the page kept for a person
 * step): not a captcha a configured solver answers, not a session that ended, which the agent
 * signs in to again with browser_login (it asks the person itself when the vault has no
 * credentials for the site), and not a site that cannot serve the page, which a person cannot
 * answer either: the agent tries again later.
 */
export function needsPerson(kind: ChallengeKind, solver: boolean, codeByLogin = false): boolean {
  if (kind === "signed-out" || kind === "unavailable") return false;
  // A one-time code the vault keeps (TOTP), or one the person's helper finds, is browser_login's to type.
  if (kind === "code") return !codeByLogin;
  return kind !== "captcha" || !solver;
}

/**
 * Looks at every page the context loads (each main frame `load`, popups included) and reports
 * a challenge page: its host name, kind and matched phrases. A page that says the session ended,
 * or that the site is unavailable, goes to `onCheck` only: it is not the site stopping the
 * browser. Returns a function that stops.
 */
export function watchChallenges(
  context: WatchedContext,
  onChallenge: (event: Omit<ChallengeEvent, "ts">) => void,
  opts: WatchOptions = {},
): () => void {
  const dedupeMs = opts.dedupeMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const last = new Map<string, number>();
  const listeners = new Map<WatchedPage, () => void>();
  let stopped = false;
  const inspect = async (page: WatchedPage): Promise<PageChallenge | undefined> => {
    let site: string;
    try {
      const url = new URL(page.url());
      if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
      site = url.hostname;
    } catch {
      return undefined;
    }
    const html = await page.content().catch(() => undefined);
    if (stopped || html === undefined) return undefined;
    const found = classifyChallenge(html);
    if (!found) return undefined;
    if (found.kind === "signed-out" || found.kind === "code" || found.kind === "unavailable")
      return { site, kind: found.kind, markers: found.markers };
    const event = { site, kind: found.kind, markers: found.markers };
    const key = `${site}\n${found.kind}`;
    const t = now();
    const previous = last.get(key);
    if (previous !== undefined && t - previous < dedupeMs) return event;
    last.set(key, t);
    onChallenge(event);
    return event;
  };
  const attach = (page: WatchedPage) => {
    if (listeners.has(page)) return;
    const listener = () => {
      const found = inspect(page).catch(() => undefined);
      opts.onCheck?.(page, found);
    };
    listeners.set(page, listener);
    page.on("load", listener);
  };
  for (const p of context.pages()) attach(p);
  context.on("page", attach);
  return () => {
    stopped = true;
    context.off?.("page", attach);
    for (const [page, listener] of listeners) page.off?.("load", listener);
    listeners.clear();
  };
}

/** A path without its query, 3 segments at most: each but a version (`v2`) or a lowercase word (`a-b` too, 24
 * characters at most, not a run of 12 or more hex letters) as `*`. */
function pathPattern(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean);
  const word = (p: string) => p.length <= 24 && /^(v\d{1,2}|(?![a-f]{12,}$)[a-z]+(?:[-_][a-z]+)*)$/.test(p);
  const kept = parts.slice(0, 3).map((p) => (word(p) ? p : "*"));
  return `/${kept.join("/")}${parts.length > 3 ? "/…" : ""}`;
}

/**
 * Reports a fetch or XHR of any page of the context refused with 401, 403, 406 or 429 whose host is of its top frame's
 * site (`sameSiteFrame`). Only those four statuses' headers are read, never a body. A dedicated worker's request
 * counts for its page; a service worker's own has no page. `fresh` is false for the same site, host, path and status
 * within `dedupeMs` (1,000 keys at most). A page `hears` refuses (a person's tab in attach mode) is passed over first.
 */
export function watchApiBlocks(
  context: Pick<BrowserContext, "on">,
  opts: { dedupeMs?: number; now?: () => number; hears?: (page: Page) => boolean },
  onBlock: (event: Omit<ApiBlockEvent, "ts">, page: Page, fresh: boolean) => void,
): void {
  const last = new Map<string, number>();
  context.on("response", (response) => {
    const status = response.status();
    if (![401, 403, 406, 429].includes(status)) return;
    let page: Page, url: URL, site: string;
    try {
      const request = response.request();
      if (request.resourceType() !== "fetch" && request.resourceType() !== "xhr") return;
      page = request.frame().page();
      url = new URL(response.url());
      site = new URL(page.url()).hostname.replace(/\.$/, "");
      if (!/^https?:$/.test(url.protocol) || !sameSiteFrame(url.href, page.url()) || opts.hears?.(page) === false)
        return;
    } catch {
      return; // a service worker's request (no frame), or a page already gone
    }
    const host = url.hostname.replace(/\.$/, "");
    const event = { site, kind: "api-block", host, path: pathPattern(url.pathname), status } as const;
    const key = `${site}\n${event.host}\n${event.path}\n${status}`;
    const t = (opts.now ?? Date.now)();
    const fresh = t - (last.get(key) ?? -Infinity) >= (opts.dedupeMs ?? 60_000);
    if (fresh) {
      last.delete(key); // set again last, so past 1,000 keys the oldest goes first
      last.set(key, t);
      if (last.size > 1000) last.delete(last.keys().next().value as string);
    }
    const headers = response.headers();
    const vendor = API_BLOCK_VENDORS.find(
      (v) => headers[v.header] !== undefined && (!v.value || headers[v.header]?.toLowerCase() === v.value),
    )?.vendor;
    onBlock(vendor ? { ...event, confidence: "high", vendor } : { ...event, confidence: "possible" }, page, fresh);
  });
}
