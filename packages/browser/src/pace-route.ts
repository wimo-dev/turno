import { randomUUID } from "node:crypto";
import type { BrowserContext, Page, Request, Route } from "patchright-core";
import { type Holder, type PaceGate, type Reservation, UNCOUNTED } from "./pace-gate.js";
import { isMainFrameNavigation } from "./policy-guard.js";

/**
 * The pace (`pace-gate.ts`) on a browser's main-frame navigations, whoever starts them, and on its
 * pages' fetch/XHR requests: a route on the whole context holds one until its slot, or aborts it
 * when the slot is further than the longest hold. A fetch/XHR request an agent's script began
 * (browser_evaluate, browser_evaluate_page, page code of browser_run_code_unsafe) is the agent's: the
 * default's gap applies and it is never held, so a burst past the pace is aborted (`PACE_LIMIT`). It
 * is told by the frame that called fetch (Chrome's initiator, over CDP): the agent's code runs under
 * a URL of this server's own (`TAG`), which the text the agent reads leaves out (`untag`). Chrome
 * tells of a request around when the route sees it: the route waits up to WAIT_MS, then counts it as
 * the page's own, as it does at once on a page Chrome does not tell of yet (its first moment, before
 * the route's CDP session on it is on) or at all (no CDP: not Chrome). The gate's `refuse` runs first, on
 * navigations and on fetch/XHR requests: a request it refuses is aborted and takes no slot. A stopped request is aborted as a cancelled one,
 * so a tab keeps the page it was on. A hold ends with its request: when it fails, is replaced, or its
 * page or the context closes (its slot is given back: it never went).
 *
 * Order (Playwright runs the route registered last first): installed after the routes set at
 * launch and before the policy's NavigationGuard, so the guard aborts a host the policy does not
 * allow before it takes a slot, and upstream's routes see a held request only once it goes on. A
 * route the agent adds later (`browser_route`) can answer without falling back, so `install()` registers
 * this one again after it: the pace still counts and holds a request the agent's route answers
 * (never with the guard: a policy with allowedDomains turns browser_route off).
 */

/**
 * A request the pace held or stopped (`at`: `performance.now()` as a hold ended, or as the route saw a stopped
 * one), told in the result of the call it happened in, or the next; `error` is the error of that call.
 */
export type PaceEvent = { at: number; text: string; error?: string; session?: string };

/** The URL the agent's evaluated code runs under, one per server. */
const TAG = randomUUID();
/** How long the route waits for Chrome to tell who began a request (the news comes in milliseconds). */
const WAIT_MS = 1_500;
/** How long the route keeps what Chrome told of a request, and a request it stopped waiting for. */
const TELL_MS = 3_000;
/**
 * The margin the route pairs Chrome's news of a request with it by: news stamped (`wallTime`, Chrome's
 * clock) more than this many ms after `Date.now()` was as the route saw a request is a later
 * request's. It is one-sided: how far this process's clock may run behind Chrome's at that moment.
 * On Windows, V8's Date.now() extrapolates a sample of the system clock taken at the timer's
 * granularity (15.6 ms by default) for up to a minute, while Chrome samples it precisely, so a
 * request's own news can carry a time up to a tick after the route saw it: 20 ms there, 2 ms
 * elsewhere. A wider margin has a cost: a request Chrome never tells of can take the news of a later
 * one to the same URL that began within it (network.mdx says what follows).
 */
const UNSAVED = "could not save the pace log";

/**
 * The Pace section's lines. The same stop again and again (a page that polls) is one line with a
 * count, and so is a save that fails again with the same code.
 */
export function paceLines(events: PaceEvent[], started: number): string[] {
  const lines = new Map<string, { line: string; more: number; unsaved: boolean }>();
  for (const e of events) {
    const line = `${e.at < started ? "Before this call: " : ""}${e.text}`;
    const unsaved = !e.error && e.text.startsWith(UNSAVED);
    const key = e.error ? line.replace(/; its next slot is in .*/s, "") : unsaved ? line : `${lines.size}\n${line}`;
    const same = lines.get(key);
    if (same) same.more++;
    else lines.set(key, { line, more: 0, unsaved });
  }
  return [...lines.values()].map((l) =>
    !l.more ? l.line : l.unsaved ? `${l.line} (${l.more + 1} requests)` : `${l.line} (${l.more} more like it)`,
  );
}

export const skewFor = (platform: NodeJS.Platform): number => (platform === "win32" ? 20 : 2);
/**
 * Workers and frames in other processes tell of their requests on their own targets, attached
 * unflattened (this session cannot route a flat one's events). Playwright holds a new one until it
 * has set it up, which is after it is asked to tell (not holding it here too: a held worker's
 * requests then never reach the route).
 */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: false };
/** What the route reads of CDP's `Network.requestWillBeSent`. */
type WillBeSent = {
  wallTime: number;
  type?: string;
  redirectResponse?: object;
  request: { url: string };
  initiator: { stack?: { callFrames: { url: string }[] } };
};
type Send = (
  object: unknown,
  method: string,
  params: { expression?: unknown; isFunction?: boolean },
  ...rest: unknown[]
) => unknown;
/**
 * Every evaluation of this client (any frame, handle or world; `$eval`, `evaluateAll` and
 * `waitForFunction` too) runs under `TAG`, as written (trimmed).
 */
function tagEvaluations(context: BrowserContext): void {
  const connection = (context as unknown as { _connection: { sendMessageToServer: Send; tagged?: true } })._connection;
  if (connection.tagged) return;
  connection.tagged = true;
  const send = connection.sendMessageToServer.bind(connection);
  connection.sendMessageToServer = (object, method, params, ...rest) => {
    if (
      !/^(evaluateExpression(Handle)?|evalOnSelector(All)?|waitForFunction)$/.test(method) ||
      typeof params.expression !== "string"
    )
      return send(object, method, params, ...rest);
    let expression = params.expression.trim();
    // As Playwright reads a function (a method written short, `f() {}`, too), which the comment would hide from it.
    if (params.isFunction) {
      try {
        new Function(`(${expression})`);
      } catch {
        expression = `${expression.startsWith("async ") ? "async function " : "function "}${expression.replace(/^async /, "")}`;
      }
      expression = `(${expression})`;
    }
    return send(object, method, { ...params, expression: `//# sourceURL=${TAG}\n${expression}` }, ...rest);
  };
}

/**
 * The agent's source for a tool that compiles it in the page with `eval` (browser_evaluate,
 * browser_evaluate_page), whose code would otherwise have no URL: it runs under `TAG` + "c".
 */
export const tagSource = (source: string) => `${source}\n//# sourceURL=${TAG}c\n`;

/** Text the agent reads, without the tags: its code's place (`TAG:2:14`) reads `<anonymous>:1:14`, as with no pace. */
export const untag = (text: string) =>
  text
    .replace(new RegExp(`(\\\\n|\\n)//# sourceURL=${TAG}c(\\\\n|\\n)`, "g"), "")
    .replace(new RegExp(`${TAG}(c?):(\\d+)`, "g"), (_, c, line) => `<anonymous>:${Number(line) - (c ? 0 : 1)}`)
    .replaceAll(TAG, "<anonymous>");

// With its scheme, so the result's URL masking reads it as a URL, as everywhere else.
const where = (url: string) => {
  const u = URL.parse(url);
  return u ? `${u.origin}${u.pathname}` : url;
};

/** The tab of `request`; none for a new tab's first navigation, which comes before its frame does. */
function pageOf(request: Request): Page | undefined {
  try {
    return request.frame().page();
  } catch {
    return undefined;
  }
}

export class PaceRoute {
  private events: PaceEvent[] = [];

  /** The handler registered now: one per registration, so the old one stays until the new one is on. */
  private handler?: (route: Route) => Promise<void>;
  /** Both handlers can see a request while registrations overlap. It takes only one pace slot. */
  private readonly seen = new WeakSet<Route>();
  /** Per URL, oldest first: the fetch/XHR requests Chrome told of, whether an agent's script began each. */
  private readonly told = new Map<string, { at: number; scripted: boolean }[]>();
  /** Per URL, oldest first: the requests the route waits for Chrome to tell of. */
  private readonly waiting = new Map<string, { wall: number; tell: (scripted: boolean) => void }[]>();
  /** Per URL: the requests it gave up waiting for, whose news, when it comes, is dropped. */
  private readonly late = new Map<string, { at: number; wall: number }[]>();
  private watching = false;
  /** Pages Chrome tells of (`watch` done); every request of another is the page's own at once. */
  private readonly watched = new WeakSet<Page>();
  private ends?: NodeJS.Timeout;
  private closed = false;
  private syncing: Promise<unknown> = Promise.resolve();
  /**
   * How each navigation and fetch/XHR request the route let go was charged, and the URLs it paid for,
   * for a rule that sends it elsewhere (`charge`). Other requests are not paced, so they are not here.
   */
  private readonly charged = new WeakMap<
    Request,
    { agent: boolean; maxWaitMs?: number; session?: string; paid: string[]; prior?: Reservation }
  >();
  /** A navigation the policy's guard stops after this route (in Chrome): it takes no slot and is never held. */
  stopped: (url: string) => boolean = () => false;
  /** Each session can prepay one navigation in its current step. */
  private readonly paid = new Map<string, { url: string; newTab: boolean; slot?: Reservation }>();

  constructor(
    private readonly context: BrowserContext,
    private readonly gate: PaceGate,
    /** The session whose call drives `page` now, if one does: the default's gap applies, and holds are its. */
    private readonly caller: (page: Page) => string | undefined,
    /** Marks a hold until the returned function runs, besides the gate's (the browser's idle timer). */
    private readonly holding: () => (() => void) | undefined = () => undefined,
    /** A navigation that is not the pace's: the policy's guard takes its tab back to an allowed page. */
    private readonly exempt: (page: Page, url: string) => boolean = () => false,
    /** How far behind Chrome's clock this process's may run as it sees a request (`skewFor`). */
    private readonly skewMs = skewFor(process.platform),
  ) {
    // A closed context needs no route: its cool-down's timer goes, and a sync after does nothing.
    context.once("close", () => {
      this.closed = true;
      try {
        this.gate.retrySave();
      } catch (e) {
        // Nothing may read this route's events after its browser closed: stderr says it too.
        process.stderr.write(`turno-browser-mcp: ${this.unsaved(e, undefined, true)}\n`);
      }
      clearTimeout(this.ends);
      this.handler = undefined;
    });
  }

  /** True while the route is registered: a request to the agent's code URL then counts (`tagSource`). */
  get on(): boolean {
    return this.handler !== undefined;
  }

  /** Registers the route while it is needed, or registers it again: it then runs before every route added since. */
  async install(): Promise<this> {
    return await this.sync(true);
  }

  /**
   * Keeps the route registered only while something needs it: a budget or a default gap, or a
   * cool-down (`gate.cooling`). A route on the context turns the browser's HTTP cache
   * off. Call it when a cool-down starts or is cleared; it unregisters itself as the last one ends.
   */
  async sync(again = false): Promise<this> {
    const next = this.syncing.then(() => this.apply(again));
    this.syncing = next.catch(() => {});
    await next;
    return this;
  }

  private async apply(again: boolean): Promise<void> {
    clearTimeout(this.ends);
    if (this.closed) return;
    const until = this.gate.paces ? undefined : this.gate.cooling?.();
    const on = this.gate.paces || (until !== undefined && until > Date.now());
    if (on && until !== undefined)
      this.ends = setTimeout(() => void this.sync().catch(() => {}), Math.min(until - Date.now(), 2 ** 31 - 1)).unref();
    if (on === this.on && !(on && again)) return;
    if (on && !this.watching) {
      this.watching = true;
      tagEvaluations(this.context);
      for (const page of this.context.pages()) await this.watch(page);
      this.context.on("page", (page) => void this.watch(page));
    }
    const old = this.handler;
    if (on) {
      const next = (route: Route) => {
        if (this.seen.has(route)) return route.fallback().catch(() => {});
        this.seen.add(route);
        return this.route(route);
      };
      // Keep the old registration while the new one finishes, even if Chrome is waiting on a dialog.
      try {
        await this.context.route("**", next);
      } catch (error) {
        if (!this.closed) await this.context.unroute("**", next).catch(() => {});
        throw error;
      }
      if (this.closed) return;
      this.handler = next;
    } else this.handler = undefined;
    if (old) await this.context.unroute("**", old);
  }

  /** A step served from history or within the document may have made no request. */
  endStep(session: string): void {
    this.paid.delete(session);
  }

  /** What the pace held or stopped for `session`'s call or between calls, oldest first, as the call ends. */
  take(session: string): PaceEvent[] {
    const out = this.events.filter((e) => e.session === undefined || e.session === session);
    this.events = this.events.filter((e) => !out.includes(e));
    this.endStep(session);
    return out;
  }

  /**
   * A navigation `session`'s agent asks for (`browser_navigate`, before it starts): waits for its
   * slot here, so the navigation's own timeout does not count the hold, and the route lets it go
   * uncounted. The call's error when it may not go.
   */
  async before(url: string, session: string, newTab = false): Promise<string | undefined> {
    const u = URL.parse(url) ?? URL.parse(`${url.startsWith("localhost") ? "http" : "https"}://${url}`);
    if (!u) return undefined;
    u.hash = "";
    u.pathname = u.pathname.replaceAll("|", "%7C"); // As Chrome requests it.
    const refused = this.gate.refuse?.(u.href);
    // What a step before this one paid for went, or never asked (a page from the back/forward cache).
    this.endStep(session);
    if (refused) return refused;
    const slot = this.gate.reserve(u.href, true);
    const go = () => void this.paid.set(session, { url: u.href, slot, newTab });
    return this.pass(u.href, slot, session, undefined, go);
  }

  /**
   * The URL `page` goes back to, as Chrome's history has it (CDP: Chrome only); none when it is of the
   * same document (a `#` or `history.pushState` away), as Chrome then requests nothing. The Navigation
   * API says so, read in a world of its own; with no answer (another origin's entry), the URL.
   */
  async backUrl(page: Page): Promise<string | undefined> {
    const cdp = await this.context.newCDPSession(page).catch(() => undefined);
    const history = await cdp?.send("Page.getNavigationHistory").catch(() => undefined);
    const same = await cdp
      ?.send("Page.getFrameTree")
      .then(({ frameTree }) => cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id }))
      .then(({ executionContextId: contextId }) => {
        const expression = "navigation.entries()[navigation.currentEntry.index - 1]?.sameDocument";
        return cdp.send("Runtime.evaluate", { expression, contextId, returnByValue: true });
      })
      .then(
        ({ result }) => result.value === true,
        () => false,
      );
    await cdp?.detach().catch(() => {});
    return same ? undefined : history?.entries[history.currentIndex - 1]?.url;
  }

  // A new tab can request its first URL before it has a frame or a session lock.
  // Only an unambiguous tabs new payment can identify the session in that gap.
  private openingSession(url: string): string | undefined {
    let owner: string | undefined;
    for (const [session, payment] of this.paid) {
      if (!payment.newTab || payment.url !== url) continue;
      if (owner !== undefined) return undefined;
      owner = session;
    }
    return owner;
  }

  private async route(route: Route): Promise<void> {
    const request = route.request();
    const url = request.url();
    // A stop counts from here: a call that began while Chrome's news of it was awaited did not start it.
    const seen = performance.now();
    const navigation = isMainFrameNavigation(request);
    if (navigation && this.stopped(url)) return void (await route.fallback().catch(() => {}));
    const page = pageOf(request);
    const session = (page && this.caller(page)) ?? (navigation ? this.openingSession(url) : undefined);
    const fetched = !navigation && ["fetch", "xhr"].includes(request.resourceType());
    try {
      // Only a budget or a gap tells the agent's request from the page's: with none, none waits for Chrome.
      const scripted = fetched && this.gate.paces && (await this.scripted(url.split("#")[0]!, page));
      const refused = navigation || fetched ? this.gate.refuse?.(url) : undefined;
      if (refused) return await this.stop(route, refused, session, seen);
      const payment = navigation && session !== undefined ? this.paid.get(session) : undefined;
      const prepaid = payment?.url === url;
      const prior = prepaid ? payment.slot : undefined;
      if (prepaid && session !== undefined) this.paid.delete(session);
      let slot: Reservation | undefined;
      // Uncounted: what `before` waited for, and the guard's way back to a tab's last allowed page.
      if (navigation && !prepaid && !(page && this.exempt(page, url)))
        slot = this.gate.reserve(url, session !== undefined);
      // The agent's script is never held (past its slot, PACE_LIMIT at once); a page's own request is.
      else if (fetched) slot = this.gate.reserve(url, scripted, scripted ? 0 : undefined);
      if (navigation || fetched)
        this.charged.set(
          request,
          navigation
            ? { agent: session !== undefined, session, prior: prior ?? slot, paid: [url] }
            : { prior: slot, agent: !!scripted, ...(scripted ? { maxWaitMs: 0 } : {}), paid: [url] },
        );
      const go = () => route.fallback().catch(() => {});
      const error = await this.pass(url, slot, navigation ? session : undefined, request, go, prior);
      if (error) await this.stop(route, error, session, seen);
    } catch (error) {
      const why = `PACE_ERROR: ${error instanceof Error ? error.message : String(error)}`;
      return await this.stop(route, why, session, seen);
    }
  }

  /** The line for a failed save; `closing` when it was the last try, as the browser closed. */
  private unsaved(e: unknown, session?: string, closing = false): string {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown";
    const text = closing
      ? `${UNSAVED} (${code}) as the browser closed: until this server saves again, a server started now will not count the requests it could not save`
      : `${UNSAVED} (${code}): the next save writes this request, at the latest as the browser closes; a later server misses it only if that fails too`;
    this.events.push({ at: performance.now(), text, session });
    return text;
  }

  /**
   * Waits for a slot, or says why the request may not go (its error, not yet told); "" when
   * `request` failed while it waited (nothing goes on, nothing is told).
   */
  private async pass(
    url: string,
    slot: Reservation | undefined,
    session: string | undefined,
    request: Request | undefined,
    go: () => void | Promise<void>,
    prior?: Reservation,
  ): Promise<string | undefined> {
    let start: number;
    let waited = false;
    let sent: void | Promise<void>;
    try {
      start = Date.now();
      while (slot) {
        const until = slot.taken ? this.gate.required(slot) : slot.at;
        const remaining = until - Date.now();
        if (slot.taken && remaining <= 0) break;
        // reserve already checked the first sleep. Recheck only if the slot moved or the timer woke early.
        if (!slot.taken || ((waited || until > slot.at) && performance.now() + remaining > slot.deadline)) {
          const next = `in ${Math.ceil(remaining / 1000)}s (${new Date(until).toISOString()})`;
          const shared =
            slot.rewriteWaitMs === undefined
              ? ""
              : `. The rewrite had ${Math.floor(slot.rewriteWaitMs) / 1000} s left of 60 s in all. The rest went to the first URL`;
          return `PACE_LIMIT: ${where(url)} waits for ${slot.why}; its next slot is ${next}${shared}`;
        }
        waited = true;
        if (!(await this.wait(request, { session, agent: session !== undefined, until }, Math.ceil(remaining))))
          return "";
      }
      if (slot?.hits.length || slot?.site || prior?.hits.length || prior?.site) this.gate.probe();
      sent = go();
    } finally {
      if (slot) this.gate.unreserve(url, slot);
    }
    try {
      if (slot || prior) this.gate.release(...[slot, prior].filter((s) => !!s));
    } catch (e) {
      this.unsaved(e, session);
    }
    const wait = Date.now() - start;
    await sent;
    if (!waited || !slot) return undefined;
    const what = request && !isMainFrameNavigation(request) ? "a request" : "a navigation";
    const text = `held ${what} to ${where(url)} ${(wait / 1000).toFixed(1)}s: ${slot.why}`;
    this.events.push({ at: performance.now(), text, session });
    return undefined;
  }

  /** Holds for `ms`, or until `request` fails (false then): Chrome fails it when its page or context closes too. */
  private async wait(request: Request | undefined, holder: Holder, ms: number): Promise<boolean> {
    let done = (_went: boolean) => {};
    const ended = new Promise<boolean>((resolve) => (done = resolve));
    const failed = (r: Request) => request !== undefined && r === request && done(false);
    const timer = setTimeout(() => done(true), ms);
    this.context.on("requestfailed", failed);
    const end = this.holding();
    try {
      return await this.gate.held(holder, () => ended);
    } finally {
      clearTimeout(timer);
      this.context.off("requestfailed", failed);
      end?.();
    }
  }

  /**
   * Whether an agent's script began a request to `url` of `page`, as Chrome tells over CDP on its
   * page's target or its worker's or frame's, awaited up to WAIT_MS. One with no page (a service
   * worker's), or no news by then, is the page's own, and so, at once, is one of a page not watched.
   */
  private async scripted(url: string, page: Page | undefined): Promise<boolean> {
    const told = this.fresh(this.told, url).shift();
    if (told) return told.scripted;
    if (!page) return false;
    // When the route saw it (epoch ms), to tell it from a later request's news (`began` below).
    const wall = Date.now();
    // Chrome's news of a request a page sends before it is watched, if any, is dropped as a late one's.
    if (!this.watched.has(page)) {
      this.fresh(this.late, url).push({ at: performance.now(), wall });
      return false;
    }
    const waiting = this.waiting.get(url) ?? this.waiting.set(url, []).get(url)!;
    const scripted = await new Promise<boolean | undefined>((resolve) => {
      // Off the list as it times out, so Chrome's news of it, if it comes, is dropped.
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(entry), 1);
        resolve(undefined);
      }, WAIT_MS);
      const entry = {
        wall,
        tell: (scripted: boolean) => {
          clearTimeout(timer);
          resolve(scripted);
        },
      };
      waiting.push(entry);
    });
    if (!waiting.length) this.waiting.delete(url);
    if (scripted !== undefined) return scripted;
    this.fresh(this.late, url).push({ at: performance.now(), wall });
    return false;
  }

  /** `url`'s list in `map`, which it keeps; what is older than TELL_MS is dropped, for every URL. */
  private fresh<T extends { at: number }>(map: Map<string, T[]>, url: string): T[] {
    const now = performance.now();
    for (const [u, list] of map) {
      const kept = list.filter((t) => t.at > now - TELL_MS);
      if (kept.length) map.set(u, kept);
      else map.delete(u);
    }
    return map.get(url) ?? map.set(url, []).get(url)!;
  }

  private tell(e: WillBeSent): void {
    // A redirect goes on as the same request, which the route saw once.
    if (!["Fetch", "XHR"].includes(e.type ?? "") || e.redirectResponse) return;
    const url = e.request.url;
    // News of a request that began after the route saw another to this URL is not that one's: Chrome
    // never tells of some (a new tab's first moment). Those are the page's own, and their place goes.
    const began = e.wallTime * 1_000;
    const late = this.fresh(this.late, url);
    while (late.length && late[0]!.wall + this.skewMs < began) late.shift();
    if (late.shift()) return;
    const queue = this.waiting.get(url) ?? [];
    while (queue.length && queue[0]!.wall + this.skewMs < began) queue.shift()!.tell(false);
    // Chrome gives one frame, the frame that called fetch (the Runtime agent, which would give more, is off).
    const scripted = !!e.initiator.stack?.callFrames[0]?.url.startsWith(TAG);
    const waiting = queue.shift();
    if (waiting) waiting.tell(scripted);
    else this.fresh(this.told, url).push({ at: performance.now(), scripted });
  }

  /** Has Chrome tell of the fetch/XHR requests of `page`, its workers and its frames in other processes (CDP: Chrome only). */
  private async watch(page: Page): Promise<void> {
    const cdp = await this.context.newCDPSession(page).catch(() => undefined);
    if (!cdp) return;
    type Post = (method: string, params: object) => void;
    let id = 0;
    const to = (send: Post, sessionId: string) => (method: string, params: object) =>
      send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id: ++id, method, params }) });
    // biome-ignore lint/suspicious/noExplicitAny: CDP messages of any target, unwrapped as they come.
    const on = (method: string, params: any, send: Post): void => {
      if (method === "Network.requestWillBeSent") this.tell(params);
      else if (method === "Target.attachedToTarget" && ["iframe", "worker"].includes(params.targetInfo.type)) {
        for (const [m, p] of [
          ["Network.enable", {}],
          ["Target.setAutoAttach", AUTO_ATTACH],
        ] as const)
          to(send, params.sessionId)(m, p);
      } else if (method === "Target.receivedMessageFromTarget") {
        const message = JSON.parse(params.message);
        if (message.method) on(message.method, message.params, to(send, params.sessionId));
      }
    };
    const send: Post = (method, params) =>
      void cdp.send(method as "Target.sendMessageToTarget", params as never).catch(() => {});
    for (const method of ["Network.requestWillBeSent", "Target.attachedToTarget", "Target.receivedMessageFromTarget"])
      cdp.on(method as "Target.attachedToTarget", (params) => on(method, params, send));
    await Promise.all([cdp.send("Network.enable"), cdp.send("Target.setAutoAttach", AUTO_ATTACH)]).then(
      () => this.watched.add(page),
      () => {},
    );
  }

  /**
   * A request a rule sends to `to` pays the budgets of `to` that none of the URLs it already paid
   * for matched (its own, and those of rules before): why it may not go (told; the caller aborts
   * it), "" when it failed while held, undefined when it goes, or when the pace does not count it.
   */
  async charge(request: Request, to: string, go: () => void): Promise<string | undefined> {
    const by = this.charged.get(request);
    if (!by) return undefined;
    // Errors before dispatch stop the request. A later save error is reported by pass itself.
    let error: string | undefined;
    try {
      // A rule's handler runs once the pace's returned, so `pass` has stamped the hand-off by now;
      // checked before the new slot is taken, so a refusal leaves no slot behind.
      if (by.prior && by.prior.released === undefined) throw new Error(UNCOUNTED);
      const slot = this.gate.reserve(to, by.agent, by.maxWaitMs, by.paid, by.prior?.deadline);
      if (by.prior && slot) this.gate.requeue(by.prior, slot.at);
      error = await this.pass(to, slot, by.session, request, go, by.prior);
    } catch (e) {
      error = `PACE_ERROR: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      if (by.prior) {
        try {
          this.gate.restore(by.prior);
        } catch (e) {
          this.unsaved(e, by.session);
        }
      }
    }
    if (error) this.events.push({ at: performance.now(), text: `stopped: ${error}`, error, session: by.session });
    else if (error === undefined) by.paid.push(to);
    return error;
  }

  private async stop(route: Route, error: string, session: string | undefined, at: number): Promise<void> {
    this.events.push({ at, text: `stopped: ${error}`, error, session });
    await route.abort("aborted").catch(() => {});
  }
}
