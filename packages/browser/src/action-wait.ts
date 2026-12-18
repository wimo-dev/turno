import { answers, knownSilent, type ProbeFrame } from "./frame-answer.js";
import { currentClock } from "./timing.js";
import type { UpstreamTab } from "./upstream.js";

/**
 * The wait after an action, per tab. Playwright's MCP tools wait the same way after every click,
 * key press or typed text (`waitForCompletion`): they sleep `settle` (500 ms by default), wait for
 * the requests the action started (up to 5 s, or for `load` up to 10 s after a navigation), and
 * sleep `settle` again when there were any. On a page that reacts at once, most of a click is
 * that sleep.
 *
 * This wait ends as soon as the page is done with the action:
 *
 * - the requests the action started have finished, and none started for `GRACE_MS`, or none
 *   started at all in that window;
 * - after a navigation of the top document, it has committed and reached `DOMContentLoaded`;
 * - no element, attribute or text of the page changed for two animation frames (a frame or 50 ms,
 *   whichever comes first: a page behind its popup draws few frames; a hidden one draws none, so
 *   Node counts 16 ms ticks for it);
 * - a popup the action opened (`window.open`, a link with `target="_blank"`) has reached
 *   `DOMContentLoaded`, through its redirects, and its DOM was still for two animation frames too.
 *   The page says it opens one (`Page.windowOpen`) before the popup's first request starts, and
 *   Playwright reports the popup's page only after that request is answered, so the request is
 *   matched to the address on the context in between. A popup another page opens is not this
 *   action's, and one whose first answer opens no page (failed, 204, 205) is dropped. The events
 *   come on a CDP session of the page that an action waits for while it is not set up yet,
 *   `SESSION_WAIT_MS` at most: Chrome does not finish the setup while a dialog shows, and the
 *   action may be what answers it. A popup a frame of another site opens is announced on that
 *   frame's session, so it counts only once Playwright reports it.
 *
 * The ceiling is the longest `waitForCompletion` can ever wait, not what it would have waited on
 * this page: `settle`, the request cap and `settle` again whenever the action started requests.
 * After a navigation that is one `settle` longer than upstream, which returns at `load`; a popup
 * gets the same ceiling, where upstream waits only its fixed `settle` and not for the popup. A page
 * whose DOM changes on every frame never looks still, so its wait runs to the ceiling.
 * A request counts as the action's when it starts within `settle` of it, as upstream counts
 * them, so a page that polls in the background does not hold the wait open; so does a popup.
 * In the MCP server a dialog ends the wait: the tab's own, or one in a popup of the tab's family.
 * `settleAfter` ends early only for its signal.
 *
 * The DOM check runs in patchright's utility world (an isolated world), never in the page's own:
 * the page sees no global, no element and no wrapped function, and the observer is gone when the
 * check returns. On a Playwright page it runs in the page's world, and leaves nothing there either.
 *
 * Every wait ends with a `SettleReport`: how long it took after the action, and whether the page
 * was done (`settled`) or the ceiling came first (`unsettled`, with what was still going: the
 * requests, the load of a navigation, or the DOM). `settleAfter` takes the timings as options and
 * a list of requests to leave out (analytics beacons); the MCP server uses the defaults and puts
 * the report of each action under `turno.wait` in a JSON result.
 */

/** How long after the action (or its last request) a new request still counts as its. */
const GRACE_MS = 100;
/** Upstream's cap on the requests of an action, and on `load` after a navigation. */
const REQUEST_CAP_MS = 5_000;
export const NAVIGATION_CAP_MS = 10_000;
/** Animation frames without a DOM change that make the page still. */
const QUIET_FRAMES = 2;
/** Frames whose DOM the check watches: the top one first. Pages with dozens of ad frames stay cheap. */
const MAX_FRAMES = 8;
/** The longest the wait sleeps without looking at the tab again. */
const POLL_MS = 50;
/**
 * The longest a page's first action waits for the session that hears its popups. On a fresh page
 * the session was ready in 3 ms at the median and 18 ms at most over 80 setups on an idle Linux
 * machine, and in 10 ms at the median and 54 ms at most over 80 with twice as many busy processes
 * as cores: twice that worst case. The action waits only that long when the session cannot be
 * ready, which happens while a dialog shows (and then the action may be what answers it).
 */
const SESSION_WAIT_MS = 100;
/** The resource types upstream waits to finish (body read), not only to answer. */
const FINISHED_TYPES = new Set(["document", "stylesheet", "script", "xhr", "fetch"]);

const INSTALLED = Symbol.for("turno.adaptiveWait");
/** Playwright's MCP default for `settle`. */
const DEFAULT_SETTLE_MS = 500;

/**
 * The parts of a Playwright or patchright `Page` the wait uses, so a page of either library fits
 * without a cast.
 */
export interface SettlePage {
  on(event: "request", listener: (request: SettleRequest) => void): unknown;
  on(event: "framenavigated", listener: (frame: SettleFrame) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "popup", listener: (popup: SettlePage) => void): unknown;
  off(event: "request", listener: (request: SettleRequest) => void): unknown;
  off(event: "framenavigated", listener: (frame: SettleFrame) => void): unknown;
  off(event: "close", listener: () => void): unknown;
  off(event: "popup", listener: (popup: SettlePage) => void): unknown;
  mainFrame(): SettleFrame;
  frames(): SettleFrame[];
  isClosed(): boolean;
  waitForLoadState(state: "domcontentloaded", options: { timeout: number }): Promise<unknown>;
  /**
   * The page's browser context. Without it (or without a CDP session on it, outside Chromium)
   * the wait sees a popup only once Playwright reports its page, and waits for it only when that
   * comes within `settle` of the action.
   */
  context?(): SettleContext;
}

/**
 * The parts of a page's browser context the wait uses. A popup's page is reported only once its
 * first request is answered and its document commits; the page that opens it says so at once
 * (`Page.windowOpen`, on a CDP session), and the popup's first request shows on the context.
 */
export interface SettleContext {
  on(event: "request", listener: (request: SettleRequest) => void): unknown;
  on(event: "page", listener: (page: SettlePage) => void): unknown;
  off(event: "request", listener: (request: SettleRequest) => void): unknown;
  off(event: "page", listener: (page: SettlePage) => void): unknown;
  newCDPSession?(target: SettlePage | SettleFrame): Promise<SettleCDPSession>;
}

/** The parts of a CDP session the wait uses: the page's `Page.windowOpen` events. */
export interface SettleCDPSession {
  on(event: "Page.windowOpen", listener: (event: { url: string }) => void): unknown;
  send(method: "Page.enable"): Promise<unknown>;
}

/** The parts of a frame the wait uses. */
export interface SettleFrame {
  evaluate<A, R>(fn: (arg: A) => R, arg: A, options?: undefined, isolatedContext?: boolean): Promise<Awaited<R>>;
}

/** The parts of a request the wait uses. */
export interface SettleRequest {
  url(): string;
  isNavigationRequest(): boolean;
  frame(): SettleFrame;
  resourceType(): string;
  response(): Promise<{ status(): number; finished(): Promise<unknown> } | null>;
  /** The request this one is a redirect of, for a popup whose first request redirects. */
  redirectedFrom?(): SettleRequest | null;
}

export interface SettleOptions {
  /**
   * Playwright's `settle`, in milliseconds (500 by default): a request that starts this long
   * after the action is not its, and the ceiling of the wait is counted from it.
   */
  settle?: number;
  /** How long after the action, or its last request, a new request still counts as its (100 ms by default, never past `settle`). */
  graceMs?: number;
  /** The longest wait for the action's requests, after `settle` (5,000 ms by default; `settle` again comes after it). */
  requestCapMs?: number;
  /**
   * The same after a navigation of the top document, for its `load`, or once the action opened
   * a popup, for the popup's `DOMContentLoaded` (10,000 ms by default).
   */
  navigationCapMs?: number;
  /**
   * The ceiling when the action started no request (`settle` by default): how long the DOM may
   * keep changing before the wait gives up. Raise it for a page that animates after a click.
   */
  quietCapMs?: number;
  /** Animation frames without a DOM change that make the page still (2 by default). */
  quietFrames?: number;
  /**
   * Requests left out of the wait, by URL: a string matches anywhere in it, a RegExp as it is.
   * `TELEMETRY_REQUESTS` is a starting list of analytics and beacon hosts.
   */
  ignoreRequests?: readonly (string | RegExp)[];
  /** Ends the wait early once aborted. The action's result still comes back. */
  signal?: AbortSignal;
  /** Called once the wait ends with how it ended. Not called when the action throws. */
  onReport?: (report: SettleReport) => void;
}

/** How one wait after an action ended. */
export interface SettleReport {
  /** Milliseconds from the end of the action to the end of the wait. */
  ms: number;
  /**
   * `settled`: the page was done with the action. `unsettled`: the ceiling came first.
   * `stopped`: the signal (or, in the MCP server, a dialog) ended it. `closed`: the page closed.
   */
  outcome: "settled" | "unsettled" | "stopped" | "closed";
  /**
   * When unsettled, what was still going: the action's requests, a navigation's or a popup's
   * load, or the DOM of the page or of a popup.
   */
  cause?: "requests" | "load" | "dom";
  /** The ceiling the wait had in the end, in milliseconds from the end of the action. */
  ceilingMs: number;
  /** Requests counted as the action's. */
  requests: number;
  /** Requests `ignoreRequests` left out. */
  ignored: number;
  /** The action's requests still open when the wait ended. */
  pending: number;
  /** True when the action navigated the top document. */
  navigated: boolean;
  /** Popups the action opened, which the wait waited for too. */
  popups: number;
}

/**
 * A starting list of analytics, tag manager, error reporting and beacon requests, for
 * `ignoreRequests`: they answer late or never, and a page's state does not wait for them. Not
 * exhaustive; a site's own beacon path needs a pattern of its own.
 */
export const TELEMETRY_REQUESTS: readonly RegExp[] = Object.freeze([
  /^https?:\/\/([^/]+\.)?google-analytics\.com\//,
  /^https?:\/\/([^/]+\.)?analytics\.google\.com\//,
  /^https?:\/\/([^/]+\.)?googletagmanager\.com\//,
  /^https?:\/\/([^/]+\.)?doubleclick\.net\//,
  /^https?:\/\/([^/]+\.)?facebook\.(com|net)\/(tr|signals)\b/,
  /^https?:\/\/([^/]+\.)?hotjar\.(com|io)\//,
  /^https?:\/\/([^/]+\.)?clarity\.ms\//,
  /^https?:\/\/([^/]+\.)?segment\.(io|com)\//,
  /^https?:\/\/([^/]+\.)?nr-data\.net\//,
  /^https?:\/\/([^/]+\.)?sentry\.io\//,
  /^https?:\/\/bat\.bing\.com\//,
  // Dynatrace RUM beacons, served from the site's own host.
  /^https?:\/\/[^/]+\/rb_[0-9a-z]+(\?|$)/i,
]);

/** The timings of one wait, checked. */
interface Timings {
  settle: number;
  grace: number;
  requestCap: number;
  navigationCap: number;
  quietCap: number;
  quietFrames: number;
  ignore: readonly (string | RegExp)[];
}

function timing(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0)
    throw new RangeError(`settleAfter: ${name} must be a number of milliseconds, 0 or more, not ${value}`);
  return value;
}

function timingsOf(options: SettleOptions, settle: number): Timings {
  const quietFrames = options.quietFrames ?? QUIET_FRAMES;
  if (!Number.isInteger(quietFrames) || quietFrames < 1)
    throw new RangeError(`settleAfter: quietFrames must be a whole number, 1 or more, not ${quietFrames}`);
  return {
    settle,
    grace: timing("graceMs", options.graceMs, GRACE_MS),
    requestCap: timing("requestCapMs", options.requestCapMs, REQUEST_CAP_MS),
    navigationCap: timing("navigationCapMs", options.navigationCapMs, NAVIGATION_CAP_MS),
    quietCap: timing("quietCapMs", options.quietCapMs, settle),
    quietFrames,
    ignore: options.ignoreRequests ?? [],
  };
}

/**
 * Runs `action` on `page` and waits until the page is done with it: the requests it started
 * finished, a navigation reached `DOMContentLoaded`, and the DOM was still for two animation
 * frames, or the ceiling passed (the longest Playwright's MCP tools wait after an action). The
 * action's result comes back; its error is thrown at once, without a wait. `onReport` hears how
 * the wait ended. A timing that is negative or not a number is an error, before the action runs.
 */
export async function settleAfter<T>(
  page: SettlePage,
  action: () => Promise<T>,
  options: SettleOptions = {},
): Promise<T> {
  const { signal, onReport } = options;
  const timings = timingsOf(options, timing("settle", options.settle, DEFAULT_SETTLE_MS));
  return await settleWith(page, timings, action, () => signal?.aborted === true, onReport);
}

/**
 * Gives one of upstream's tabs the adaptive wait in place of `waitForCompletion`. The method is
 * set on the tab itself, so every tool that waits (and every view of the tab the input layers
 * hand out) uses it. Idempotent. `familyDialog` says whether a page of the tab's family (the tab
 * and its popups) shows a dialog: a popup's dialog holds the tab's scripts too, so it ends the
 * wait as the tab's own does.
 */
export function installAdaptiveWait(
  tab: UpstreamTab,
  onReport?: (report: SettleReport) => void,
  familyDialog: () => boolean = () => false,
): void {
  const marked = tab as unknown as Record<symbol, boolean>;
  if (marked[INSTALLED]) return;
  marked[INSTALLED] = true;
  // Set up now, so the tab's first action already hears the popups it opens.
  windowOpens(tab.page);
  tab.waitForCompletion = async (callback) => {
    await tab._initializedPromise;
    await tab._raceAgainstModalStates(() =>
      settleWith(
        tab.page,
        timingsOf({}, Math.max(0, tab.context.config.timeouts?.settle ?? DEFAULT_SETTLE_MS)),
        callback,
        () => tab.modalStates().length > 0 || familyDialog(),
        onReport,
      ),
    );
  };
}

/** Runs `callback` (the action) and waits for the page to be done with it, or for `stop`. */
async function settleWith<T>(
  page: SettlePage,
  timings: Timings,
  callback: () => Promise<T>,
  stop: () => boolean,
  onReport?: (report: SettleReport) => void,
): Promise<T> {
  // A single input event (a mouse click at a point, a key) reaches the page sooner than the
  // session's setup, so the action waits for it, but no longer than `SESSION_WAIT_MS`: the setup
  // does not finish while a dialog shows, and the action may be what answers it. Its events reach
  // the watch from whenever the setup is done.
  const opens = windowOpens(page);
  if (opens && !opens.ready) await opens.settled(SESSION_WAIT_MS);
  const watch = new ActionWatch(page, timings, opens);
  let result: T;
  try {
    result = await callback();
  } catch (error) {
    watch.dispose();
    throw error;
  }
  let report: SettleReport;
  // The call's clock (`timing.ts`) takes this wait as the call's `settle`, out of its `action`.
  const settling = currentClock()?.start("settle");
  try {
    report = await watch.done(stop);
  } finally {
    settling?.();
    watch.dispose();
  }
  onReport?.(report);
  return result;
}

/** Hears each `Page.windowOpen` of a page: the address of a popup it opens, before the popup exists. */
interface WindowOpens {
  listeners: Set<(url: string) => void>;
  /** True once the session hears the events (`Page.enable` answered), or failed for good. */
  ready: boolean;
  /** Resolves once `ready`, or after `ms`, whichever comes first. */
  settled(ms: number): Promise<void>;
}

const WINDOW_OPENS = new WeakMap<object, WindowOpens>();

/**
 * The page's `Page.windowOpen` events, on a CDP session of its own made once per page. The session
 * is set up in the background: its listeners hear the events once `Page.enable` is done, which
 * never happens while a dialog shows, so an action waits for it only `SESSION_WAIT_MS`. Undefined
 * for a page without `context()`; outside Chromium the session fails and no event comes. Either
 * way the wait sees a popup only once Playwright reports its page.
 */
export function windowOpens(page: SettlePage): WindowOpens | undefined {
  const opens = WINDOW_OPENS.get(page);
  if (opens) return opens;
  const context = page.context?.();
  const newSession = context?.newCDPSession?.bind(context);
  if (!newSession) return undefined;
  const listeners = new Set<(url: string) => void>();
  const setup = (async () => {
    const session = await newSession(page);
    session.on("Page.windowOpen", ({ url }) => {
      for (const listener of listeners) listener(url);
    });
    await session.send("Page.enable");
  })().catch(() => {
    // Not Chromium (Firefox, WebKit), or the page closed meanwhile.
  });
  const made: WindowOpens = {
    listeners,
    ready: false,
    async settled(ms) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([setup, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
      clearTimeout(timer);
    },
  };
  void setup.then(() => {
    made.ready = true;
  });
  WINDOW_OPENS.set(page, made);
  return made;
}

/** Resolves with `promise`, or with undefined once `stop` holds (checked every `POLL_MS`). */
async function untilStop<R>(promise: Promise<R>, stop: () => boolean): Promise<R | undefined> {
  if (stop()) return undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stopped = new Promise<undefined>((resolve) => {
    timer = setInterval(() => {
      if (stop()) resolve(undefined);
    }, POLL_MS);
  });
  try {
    return await Promise.race([promise, stopped]);
  } finally {
    clearInterval(timer);
  }
}

/** An address as a request reads it: without its fragment. */
const withoutHash = (url: string) => {
  const at = url.indexOf("#");
  return at < 0 ? url : url.slice(0, at);
};

/**
 * A popup the action opened whose page Playwright has not reported yet: its first request, then
 * the latest hop of that request's redirects.
 */
interface Opening {
  request: SettleRequest;
}

/** The requests and navigations of one action, from its start until its wait ends. */
class ActionWatch {
  private actionEnd = 0;
  private readonly pending = new Set<SettleRequest>();
  private lastRequest = -1;
  private tracked = 0;
  private ignored = 0;
  /** What the wait is waiting for now, so a wait the ceiling ends can say what was still going. */
  private phase: "requests" | "load" | "dom" = "requests";
  /** Bumped on every request that starts or ends and every commit: a DOM check older than it is stale. */
  private activity = 0;
  private navigated = false;
  private committed = false;
  /** Popups the action opened, and those already loaded and still. */
  private readonly popups = new Set<SettlePage>();
  private readonly donePopups = new Set<SettlePage>();
  /** Addresses this page asked to open since the action began (`Page.windowOpen`), not yet matched. */
  private readonly asked: string[] = [];
  /** Popups of this page whose first request started and whose page is not reported yet. */
  private readonly openings = new Set<Opening>();
  /** Pages the context reported for one of those: the popup handler, which runs next, keeps them. */
  private readonly opened = new WeakSet<SettlePage>();
  private readonly context: SettleContext | undefined;
  private wake: (() => void) | undefined;
  private readonly onRequest = (request: SettleRequest) => this.request(request);
  private readonly onNavigated = (frame: SettleFrame) => {
    if (frame !== this.page.mainFrame()) return;
    this.committed = true;
    this.bump();
  };
  private readonly onClose = () => this.bump();
  private readonly onPopup = (popup: SettlePage) => {
    // Opened too long after the action, by no request the action started: the page's own doing.
    if (!this.opened.has(popup) && this.late()) return;
    this.popups.add(popup);
    this.bump();
  };
  private readonly onWindowOpen = (url: string) => {
    if (!this.late()) this.asked.push(withoutHash(url));
  };
  private readonly onContextRequest = (request: SettleRequest) => {
    if (!request.isNavigationRequest()) return;
    // The first request of a page that does not exist yet has no frame to give.
    try {
      request.frame();
      return;
    } catch {}
    const from = request.redirectedFrom?.();
    if (from) {
      // The next hop of a popup's redirect stands for the same popup.
      for (const opening of this.openings)
        if (opening.request === from) {
          opening.request = request;
          this.follow(opening);
          this.bump();
        }
      return;
    }
    // Only a popup this page asked for: another tab's popup is not this action's.
    const at = this.late() ? -1 : this.asked.indexOf(withoutHash(request.url()));
    if (at < 0) return;
    this.asked.splice(at, 1);
    const opening: Opening = { request };
    this.openings.add(opening);
    this.follow(opening);
    this.bump();
  };
  private readonly onContextPage = (page: SettlePage) => {
    for (const opening of this.openings) {
      let frame: SettleFrame;
      try {
        frame = opening.request.frame();
      } catch {
        continue;
      }
      if (frame !== page.mainFrame()) continue;
      // Playwright emits the context's page event before the opener's popup event.
      this.openings.delete(opening);
      this.opened.add(page);
      this.bump();
      return;
    }
  };

  private readonly settle: number;

  constructor(
    private readonly page: SettlePage,
    private readonly timings: Timings,
    private readonly opens: WindowOpens | undefined,
  ) {
    this.settle = timings.settle;
    page.on("request", this.onRequest);
    page.on("framenavigated", this.onNavigated);
    page.on("close", this.onClose);
    page.on("popup", this.onPopup);
    this.context = opens ? page.context?.() : undefined;
    this.context?.on("request", this.onContextRequest);
    this.context?.on("page", this.onContextPage);
    opens?.listeners.add(this.onWindowOpen);
  }

  /**
   * Drops a popup's first request once its answer opens no page: the request failed, or the
   * answer has no document (204, 205). A redirect's next hop comes as a request of its own.
   */
  private follow(opening: Opening): void {
    const request = opening.request;
    void request
      .response()
      .catch(() => null)
      .then((response) => {
        if (opening.request !== request || !this.openings.has(opening)) return;
        const status = response?.status();
        if (status !== undefined && status !== 204 && status !== 205) return;
        this.openings.delete(opening);
        this.bump();
      });
  }

  /** Too long after the action for a request or a popup to be its, as upstream counts requests. */
  private late(): boolean {
    return this.actionEnd > 0 && performance.now() > this.actionEnd + this.settle;
  }

  dispose(): void {
    this.page.off("request", this.onRequest);
    this.page.off("framenavigated", this.onNavigated);
    this.page.off("close", this.onClose);
    this.page.off("popup", this.onPopup);
    this.context?.off("request", this.onContextRequest);
    this.context?.off("page", this.onContextPage);
    this.opens?.listeners.delete(this.onWindowOpen);
    this.wake?.();
  }

  private bump(): void {
    this.activity++;
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private request(request: SettleRequest): void {
    const now = performance.now();
    // Started too long after the action: the page's own traffic, as upstream sees it.
    if (this.late()) return;
    if (this.timings.ignore.length) {
      const url = request.url();
      if (this.timings.ignore.some((p) => (typeof p === "string" ? url.includes(p) : p.test(url)))) {
        this.ignored++;
        return;
      }
    }
    this.tracked++;
    this.lastRequest = now;
    this.pending.add(request);
    if (request.isNavigationRequest() && request.frame() === this.page.mainFrame()) this.navigated = true;
    // A navigation counts once it is answered: its document is waited for through
    // DOMContentLoaded after the commit, and one that turns into a download never finishes.
    const answered =
      FINISHED_TYPES.has(request.resourceType()) && !request.isNavigationRequest()
        ? request.response().then((r) => r?.finished())
        : request.response();
    void answered
      .catch(() => {})
      .then(() => {
        this.pending.delete(request);
        this.bump();
      });
    this.bump();
  }

  /** The time upstream's wait would end by at the latest, from what the action started so far. */
  private ceiling(): number {
    const t = this.timings;
    const popup = this.popups.size > 0 || this.openings.size > 0;
    if (!this.tracked && !popup) return this.actionEnd + t.quietCap;
    const cap = this.navigated || popup ? t.navigationCap : t.requestCap;
    return this.actionEnd + this.settle + cap + this.settle;
  }

  /** The requests are done: none pending and none started in the last `GRACE_MS` (capped by `settle`). */
  private networkDone(now: number): boolean {
    if (this.pending.size || this.openings.size) return false;
    const grace = Math.min(this.timings.grace, this.settle);
    const since = Math.max(this.actionEnd, this.lastRequest);
    return now >= since + grace || now >= this.actionEnd + this.settle;
  }

  /** Resolves on the next request event or commit, or after `ms`. */
  private next(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          this.wake = undefined;
          resolve();
        },
        Math.max(0, ms),
      );
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** How the wait ends now: closed, stopped, at the ceiling, or not yet (undefined). */
  private ended(halt: () => boolean): SettleReport["outcome"] | undefined {
    if (this.page.isClosed()) return "closed";
    if (halt()) return "stopped";
    if (performance.now() >= this.ceiling()) return "unsettled";
    return undefined;
  }

  /**
   * What was still going at the ceiling: the action's open requests, else what the wait was on.
   * Between requests (none open, a new one may still come) the DOM check is what runs.
   */
  private cause(): NonNullable<SettleReport["cause"]> {
    if (this.pending.size) return "requests";
    if (this.openings.size) return "load";
    return this.phase === "requests" ? "dom" : this.phase;
  }

  private report(outcome: SettleReport["outcome"]): SettleReport {
    const unsettled = outcome === "unsettled";
    return {
      ms: Math.round(performance.now() - this.actionEnd),
      outcome,
      ...(unsettled ? { cause: this.cause() } : {}),
      ceilingMs: Math.round(this.ceiling() - this.actionEnd),
      requests: this.tracked,
      ignored: this.ignored,
      pending: this.pending.size,
      navigated: this.navigated,
      popups: this.popups.size,
    };
  }

  /**
   * Waits for each popup of the action not yet done: its `DOMContentLoaded`, then two still frames.
   * `busy` when one kept changing until the ceiling, `gone` when its document went away during the
   * check (it navigated again: the next round checks it again), `quiet` otherwise. A popup that
   * closed is done.
   */
  private async popupsDone(stop: () => boolean): Promise<"quiet" | "busy" | "gone"> {
    for (const popup of this.popups) {
      if (this.donePopups.has(popup)) continue;
      if (popup.isClosed()) {
        this.donePopups.add(popup);
        continue;
      }
      this.phase = "load";
      await untilStop(
        popup
          .waitForLoadState("domcontentloaded", { timeout: Math.max(1, this.ceiling() - performance.now()) })
          .catch(() => {}),
        stop,
      );
      if (stop()) return "quiet";
      this.phase = "dom";
      const quiet = await untilStop(
        domQuiet(popup, Math.max(0, this.ceiling() - performance.now()), this.timings.quietFrames, stop),
        stop,
      );
      if (stop()) return "quiet";
      if (quiet === "busy") return "busy";
      if (quiet === "gone" && !popup.isClosed()) return "gone";
      this.donePopups.add(popup);
    }
    return "quiet";
  }

  /** Waits until the action's work is done, the ceiling passes, or `halt` holds, and says which. */
  async done(halt: () => boolean): Promise<SettleReport> {
    this.actionEnd = performance.now();
    const stop = () => this.ended(halt) !== undefined;
    const end = (): SettleReport => this.report(this.ended(halt) ?? "unsettled");
    while (!stop()) {
      // The DOM check runs while the network settles: on a page that reacts at once both end
      // within a few frames.
      const before = this.activity;
      this.phase = "requests";
      const dom = domQuiet(this.page, Math.max(0, this.ceiling() - performance.now()), this.timings.quietFrames, stop);
      while (!stop() && !this.networkDone(performance.now())) {
        const now = performance.now();
        const grace = Math.min(this.timings.grace, this.settle);
        const graceEnd = Math.min(Math.max(this.actionEnd, this.lastRequest) + grace, this.actionEnd + this.settle);
        // In slices, so a dialog that opens meanwhile (upstream answers the call at once) ends it too.
        const open = this.pending.size || this.openings.size;
        await this.next(Math.min(POLL_MS, (open ? this.ceiling() : graceEnd) - now));
      }
      if (stop()) return end();
      if (this.committed) {
        this.phase = "load";
        await untilStop(
          this.page
            .waitForLoadState("domcontentloaded", { timeout: Math.max(1, this.ceiling() - performance.now()) })
            .catch(() => {}),
          stop,
        );
        this.committed = false;
        this.bump();
      }
      this.phase = "dom";
      const quiet = await untilStop(dom, stop);
      if (stop()) return end();
      // Still for two frames, with nothing started or finished since the check began.
      if (quiet === "quiet" && this.activity === before && this.networkDone(performance.now())) {
        const popups = await this.popupsDone(stop);
        if (stop()) return end();
        if (popups === "busy") return this.report("unsettled");
        // A popup, a request or a commit came while the popups were checked: look again.
        if (popups === "quiet" && this.activity === before) return this.report("settled");
        if (popups === "gone") await this.next(16);
        continue;
      }
      // The page was busy until the ceiling (an endless animation).
      if (quiet === "busy") return this.report("unsettled");
      if (quiet === "gone") await this.next(16);
    }
    return end();
  }
}

/** A hidden page's tick, counted from Node: about a frame at 60 fps. */
const HIDDEN_TICK_MS = 16;
let stillIds = 0;

/**
 * Runs in the utility world of a frame: resolves `true` once no node of the document (or of an
 * open shadow root in it) changed for `frames` animation frames, `false` at `maxMs`. A frame is
 * the next animation frame or a 50 ms timer, whichever comes first: a page behind its own popup
 * may get one frame a second. A hidden page draws no frames and Chrome runs its timers once a
 * second, so when the page is hidden, or goes hidden, it resolves `"hidden"` and leaves its
 * count of changes in the utility world (`__turnoStill`, under `id`) for Node to read every 16 ms
 * (`stillHidden`). Self-contained, as Playwright serializes it.
 */
function stillFor({ frames, maxMs, id }: { frames: number; maxMs: number; id: number }): Promise<boolean | "hidden"> {
  const FRAME_FALLBACK_MS = 50;
  return new Promise((resolve) => {
    const record = { changes: 0 };
    const observer = new MutationObserver(() => {
      record.changes++;
    });
    const options = { subtree: true, childList: true, attributes: true, characterData: true };
    const roots: Node[] = [document];
    while (roots.length) {
      const root = roots.pop() as Node;
      observer.observe(root, options);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const shadow = (n as Element).shadowRoot;
        if (shadow) roots.push(shadow);
      }
    }
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      done = true;
      document.removeEventListener("visibilitychange", hide);
      clearTimeout(timer);
      clearTimeout(fallback);
    };
    const finish = (still: boolean) => {
      stop();
      observer.disconnect();
      resolve(still);
    };
    function hide() {
      if (done || document.visibilityState !== "hidden") return;
      stop();
      const g = globalThis as unknown as Record<string, Map<number, unknown>>;
      if (!g.__turnoStill) g.__turnoStill = new Map();
      g.__turnoStill.set(id, { record, observer });
      resolve("hidden");
    }
    document.addEventListener("visibilitychange", hide);
    timer = setTimeout(() => finish(false), maxMs);
    let calm = 0;
    let seen = 0;
    const tick = () => {
      if (done) return;
      if (record.changes !== seen) {
        seen = record.changes;
        calm = 0;
      } else calm++;
      if (calm >= frames) finish(true);
      else next();
    };
    // The next frame or a 50 ms timer, whichever comes first.
    const next = () => {
      let ticked = false;
      const once = () => {
        if (ticked) return;
        ticked = true;
        clearTimeout(fallback);
        tick();
      };
      fallback = setTimeout(once, FRAME_FALLBACK_MS);
      requestAnimationFrame(once);
    };
    if (document.visibilityState === "hidden") hide();
    else next();
  });
}

/** In the utility world: the count of changes `stillFor` left under `id`, or -1 when it is gone. */
function stillChanges(id: number): number {
  const watch = (
    globalThis as unknown as Record<string, Map<number, { record: { changes: number } }>>
  ).__turnoStill?.get(id);
  return watch ? watch.record.changes : -1;
}

/** In the utility world: stops the observer `stillFor` left under `id`. */
function stillRelease(id: number): void {
  const watches = (globalThis as unknown as Record<string, Map<number, { observer: MutationObserver }>>).__turnoStill;
  watches?.get(id)?.observer.disconnect();
  watches?.delete(id);
}

/**
 * A hidden frame's still check, timed from Node: every 16 ms it reads the count of changes
 * `stillFor` keeps in the page, `quiet` once it did not move for `frames` ticks, `busy` at
 * `until` (`performance.now()` in Node) or once `stop` holds (the wait ended without it), `gone`
 * when the count went with its document.
 */
async function stillHidden(
  frame: SettleFrame,
  id: number,
  frames: number,
  until: number,
  stop: () => boolean,
): Promise<"quiet" | "busy" | "gone"> {
  try {
    let seen = 0;
    let calm = 0;
    while (performance.now() < until && !stop()) {
      await new Promise((r) => setTimeout(r, HIDDEN_TICK_MS));
      const changes = await frame.evaluate(stillChanges, id, undefined, true);
      if (changes < 0) return "gone";
      if (changes !== seen) {
        seen = changes;
        calm = 0;
      } else if (++calm >= frames) return "quiet";
    }
    return "busy";
  } catch {
    return "gone";
  } finally {
    frame.evaluate(stillRelease, id, undefined, true).catch(() => {});
  }
}

/**
 * Whether the page's frames are still: `quiet` when every watched frame was still for two frames,
 * `busy` when one kept changing until `maxMs`, `gone` when a check could not run (a navigation
 * replaced the document). `stop` ends the polling of a hidden frame when the wait ended first;
 * the end of the check ends it too, for a child that counted as silent and answers later.
 */
async function domQuiet(
  page: SettlePage,
  maxMs: number,
  quietFrames: number = QUIET_FRAMES,
  stop: () => boolean = () => false,
): Promise<"quiet" | "busy" | "gone"> {
  if (page.isClosed()) return "gone";
  // A child frame that does not answer a trivial script (`frame-answer.ts`) is not asked again.
  const frames = page
    .frames()
    .filter((f, i) => i === 0 || !knownSilent(f as unknown as ProbeFrame))
    .slice(0, MAX_FRAMES);
  const until = performance.now() + maxMs;
  // A child that counted as silent can answer "hidden" after the check ended: its reads end then.
  let over = false;
  const halted = () => over || stop();
  const looks = await Promise.all(
    frames.map(async (frame, i) => {
      try {
        const arg = { frames: quietFrames, maxMs: Math.max(1, Math.round(maxMs)), id: ++stillIds };
        // The fourth argument is patchright's: true runs it in the utility world.
        const check = frame
          .evaluate(stillFor, arg, undefined, true)
          .then((still) =>
            still === "hidden" ? stillHidden(frame, arg.id, quietFrames, until, halted) : still ? "quiet" : "busy",
          );
        if (i === 0) return await check;
        // A child that does not answer within FRAME_ANSWER_MS is silent, and counts as still: a
        // frame whose renderer is busy for good would hold the action until its ceiling.
        const silent = answers(frame as unknown as ProbeFrame).then((ok) =>
          ok ? new Promise<never>(() => {}) : ("quiet" as const),
        );
        check.catch(() => {});
        return await Promise.race([check, silent]);
      } catch {
        // A child frame that went away does not make the page busy; the top document does.
        return i === 0 ? "gone" : "quiet";
      }
    }),
  );
  over = true;
  if (looks.includes("gone")) return "gone";
  return looks.includes("busy") ? "busy" : "quiet";
}
