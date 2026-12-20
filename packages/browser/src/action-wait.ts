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
 *   Node counts 16 ms ticks for it; a 50 ms tick with no frame since the last one counts only
 *   once the page has drawn none for 300 ms), leaving out what the page changes on its own: a part of a
 *   node it kept changing before the action's first input (a clock, a ticker, a carousel) and the
 *   previous action's checks did not count as that action's, or, in a document the action
 *   navigated to or opened, one that has changed in every frame (or every other one) for 500 ms.
 *   Nodes the action adds to a node's children count (`stillFor`); a replacement, one child removed
 *   for each added, on a part the page was already changing does not;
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
 * whose DOM changes on every frame settles on the action's own changes; one that starts changing
 * only after the action, or a child frame that never stops, still holds the wait to the ceiling.
 * A request counts as the action's when it starts within `settle` of it, as upstream counts
 * them, so a page that polls in the background does not hold the wait open; so does a popup.
 * In the MCP server a dialog ends the wait: the tab's own, or one in a popup of the tab's family.
 * `settleAfter` ends early only for its signal.
 *
 * The DOM check, and the sample of the page before the action, run in patchright's utility world
 * (an isolated world), never in the page's own: the page sees no global, no element and no wrapped
 * function, and the observers are gone when the check returns (the sample's at the action's first
 * input or when the check starts, and 15 s after it started at the latest). A page of stock
 * Playwright (Camoufox's included), whose `evaluate` refuses the fourth argument that picks the
 * utility world (`isolates`), gets no sample: its check runs in the page's world, counts every
 * change, and leaves nothing there either.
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
  const sample = await startSample(page, stop);
  const watch = new ActionWatch(page, timings, opens, sample);
  let result: T;
  try {
    result = await callback();
  } catch (error) {
    watch.dispose();
    stopSample(page, sample);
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
    /** The sample taken before the action (`startSample`), for the top document's DOM check. */
    private readonly sample: SampleRef | undefined,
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
        domQuiet(popup, Math.max(0, this.ceiling() - performance.now()), this.timings.quietFrames, stop, {
          id: NEW_DOCUMENT,
          trusted: true,
        }),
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
    const check = (bound: number) =>
      domQuiet(this.page, Math.max(0, bound - performance.now()), this.timings.quietFrames, stop, this.sample);
    // Set once a check ended busy before a request heard after it began raised the ceiling.
    let heardLate = false;
    while (!stop()) {
      // The DOM check runs while the network settles: on a page that reacts at once both end
      // within a few frames. After a request heard late, it waits for the requests instead.
      let before = this.activity;
      this.phase = "requests";
      // The ceiling as the check begins: a request heard after that raises it.
      let bound = this.ceiling();
      let dom = heardLate ? undefined : check(bound);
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
      if (!dom) {
        // The time an action that starts no request gets, from now that its requests are done,
        // and not past the ceiling.
        before = this.activity;
        bound = Math.min(this.ceiling(), performance.now() + this.timings.quietCap);
        dom = check(bound);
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
      if (quiet === "busy") {
        // The page was busy until the ceiling (an endless animation), or for its time once a
        // request heard late was done.
        if (heardLate || this.ceiling() <= bound) return this.report("unsettled");
        // The check began before the action's request was heard, with the ceiling of an action
        // that starts none: it looks again once the requests are done.
        heardLate = true;
      }
      if (quiet === "gone") await this.next(16);
    }
    return end();
  }
}

/** A hidden page's tick, counted from Node: about a frame at 60 fps. */
const HIDDEN_TICK_MS = 16;
let stillIds = 0;

/**
 * The longest an action waits for its sample (`sampleStart`) to start, as long as for the session
 * that hears its popups: a head start, so the sample sees the frames before the action's first
 * input. It starts in 1 to 3 ms in a document that ran a script in the utility world before, and
 * in about 12 ms in a new one, where that world is made first (a loaded laptop). A sample that
 * starts later may come after the action's input, so its checks count every change.
 */
const SAMPLE_WAIT_MS = SESSION_WAIT_MS;
/** `stillFor`'s `sample` id for a document no action of this page sampled: a popup's. */
const NEW_DOCUMENT = 0;
/** Sample ids, from a random start above `NEW_DOCUMENT`: a page outlives the process that sampled it. */
let sampleIds = 1 + Math.floor(Math.random() * 2 ** 30);

/**
 * The sample of an action, for its checks: its id, and whether it started in time (within
 * `SAMPLE_WAIT_MS`, its script set up). One that did not leaves its checks counting every change.
 */
interface SampleRef {
  id: number;
  trusted: boolean;
}

const ISOLATES = new WeakMap<object, boolean>();

/**
 * Whether `frame.evaluate` is patchright's, whose fourth argument runs a script in the utility
 * world: `evaluate(pageFunction, arg, options, isolatedContext = true)`. Playwright's own
 * (`evaluate(pageFunction, arg, options)`, Camoufox's included) has as many declared parameters
 * and refuses a fourth argument, so the parameter's name tells them apart. A page of Playwright's
 * own gets no sample, and its checks run in the page's world (`inFrame`).
 */
export function isolates(frame: SettleFrame): boolean {
  const evaluate = frame.evaluate as unknown;
  if (typeof evaluate !== "function") return false;
  let known = ISOLATES.get(evaluate);
  if (known === undefined) {
    known = Function.prototype.toString.call(evaluate).includes("isolatedContext");
    ISOLATES.set(evaluate, known);
  }
  return known;
}

/** Runs `fn` in the frame's utility world, or in the page's world on a page of Playwright's own. */
function inFrame<A, R>(frame: SettleFrame, fn: (arg: A) => R, arg: A): Promise<Awaited<R>> {
  return isolates(frame) ? frame.evaluate(fn, arg, undefined, true) : frame.evaluate(fn, arg);
}

/**
 * Starts the sample of the page's top document before an action (`sampleStart`), and gives it up
 * to `SAMPLE_WAIT_MS` to start. Undefined when there is none: the page is closed, has no utility
 * world (`isolates`), or `stop` holds (a dialog shows, which the action may answer).
 */
async function startSample(page: SettlePage, stop: () => boolean): Promise<SampleRef | undefined> {
  let frame: SettleFrame;
  try {
    if (page.isClosed() || stop()) return undefined;
    frame = page.mainFrame();
  } catch {
    return undefined;
  }
  if (!isolates(frame)) return undefined;
  const id = ++sampleIds;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = await Promise.race([
    frame.evaluate(sampleStart, id, undefined, true).then(
      (ok) => ok === true,
      () => false,
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), SAMPLE_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  return { id, trusted: started };
}

/** Stops an action's sample when the action threw, so it does not run on until the next input. */
function stopSample(page: SettlePage, sample: SampleRef | undefined): void {
  if (!sample) return;
  try {
    void page
      .mainFrame()
      .evaluate(sampleStop, sample.id, undefined, true)
      .catch(() => {});
  } catch {}
}

/** In the utility world: stops the sample `id`, if it is the one running. */
function sampleStop(id: number): void {
  const sample = (globalThis as unknown as { __turnoSample?: { id: number; stop(): void } }).__turnoSample;
  if (sample?.id === id) sample.stop();
}

/**
 * Runs in the utility world of the top document before an action: for each node, counts the
 * frames in which each part of it changed (its children and text, or one of its attributes) until
 * the first input event of the action reaches the page, a check of `stillFor` stops it, or 15 s
 * pass. A part that changed in two frames or more is the page's own activity (a clock, a ticker, a
 * carousel), which the checks after the action leave out, unless the previous action's checks
 * counted it as that action's own (`ownRead`, what they kept in `ownWrite`): an action that goes
 * on changing what the one before it started is still waited for, and the action after it no
 * longer. Only a sample an input event stopped, after two
 * frames at least, counts (`input`, `frames`): it saw nothing of the action, whenever it started.
 * One that ran into the action without one (a sample that started late, an action with no click,
 * key or fill) may have counted the action's own changes, and is left out. The counts stay in the
 * utility world's global (`__turnoSample`), which the page's scripts cannot reach, for the checks
 * of this action; once it stops, no observer, listener or timer is left. True once it runs.
 * Self-contained, as Playwright serializes it.
 */
function sampleStart(id: number): boolean {
  type Parts = WeakMap<Node, Map<string, { n: number; at: number }>>;
  type Sample = {
    id: number;
    parts?: Parts;
    input?: boolean;
    frames?: number;
    ownRead?: WeakMap<Node, Set<string>>;
    ownWrite?: WeakMap<Node, Set<string>>;
    stop(): void;
  };
  const g = globalThis as unknown as { __turnoSample?: Sample };
  const old = g.__turnoSample;
  // A check of this action got here first: it already runs without a sample, and none may start
  // after the action reached the page.
  if (old?.id === id) return false;
  old?.stop();
  const parts: Parts = new WeakMap();
  const sample: Sample = {
    id,
    parts,
    input: false,
    frames: 0,
    ownRead: old?.ownWrite ?? new WeakMap(),
    ownWrite: new WeakMap(),
    stop: () => stop(),
  };
  let frame = 0;
  const count = (records: MutationRecord[]) => {
    for (const r of records) {
      const node = r.type === "characterData" ? r.target.parentNode : r.target;
      if (!node) continue;
      const part = r.type === "attributes" ? `a:${r.attributeName}` : "c";
      let mine = parts.get(node);
      if (!mine) {
        mine = new Map();
        parts.set(node, mine);
      }
      const seen = mine.get(part);
      if (!seen) mine.set(part, { n: 1, at: frame });
      else if (seen.at !== frame) {
        seen.n++;
        seen.at = frame;
      }
    }
  };
  const observer = new MutationObserver((records) => {
    try {
      count(records);
    } catch {
      stop();
    }
  });
  // The events an action's input starts with: a click, a tap, a key, a wheel, a field filled.
  const types = [
    "pointerdown",
    "mousedown",
    "touchstart",
    "wheel",
    "keydown",
    "beforeinput",
    "input",
    "click",
    "focusin",
  ];
  let stopped = false;
  let raf = 0;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const onInput = () => {
    sample.input = true;
    stop();
  };
  function stop() {
    if (stopped) return;
    stopped = true;
    sample.frames = frame;
    try {
      count(observer.takeRecords());
    } catch {}
    observer.disconnect();
    for (const t of types) window.removeEventListener(t, onInput, true);
    cancelAnimationFrame(raf);
    clearTimeout(fallback);
    clearTimeout(expiry);
  }
  // A frame as `stillFor` counts them: the next animation frame or a 50 ms timer, whichever first.
  const next = () => {
    let ticked = false;
    const once = () => {
      if (ticked || stopped) return;
      ticked = true;
      cancelAnimationFrame(raf);
      clearTimeout(fallback);
      frame++;
      next();
    };
    fallback = setTimeout(once, 50);
    raf = requestAnimationFrame(once);
  };
  try {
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
    for (const t of types) window.addEventListener(t, onInput, true);
    next();
    expiry = setTimeout(stop, 15_000);
  } catch {
    // Nothing is left running, and the action's checks count every change.
    stop();
    return false;
  }
  g.__turnoSample = sample;
  return true;
}

/**
 * Runs in the utility world of a frame: resolves `true` once no node of the document (or of an
 * open shadow root in it) changed for `frames` animation frames, `false` at `maxMs`. A frame is
 * the next animation frame or a 50 ms timer, whichever comes first, then a message the check
 * posts to itself (`next`): a page behind its own popup may get one frame a second. A tick the
 * timer brought, with no animation frame since the tick before, counts toward `frames` only once
 * the page has drawn no frame for `FRAMELESS_MS` (300 ms): a page that changes in its animation
 * frames changes nothing while they are held back, so a stall of the compositor would otherwise
 * look still. A hidden page
 * draws no frames and Chrome runs its timers once a second, so when the page is hidden, or goes
 * hidden, it resolves `"hidden"` and leaves its count of changes in the utility world
 * (`__turnoStill`, under `id`) for Node to read every 16 ms (`stillHidden`). Self-contained, as
 * Playwright serializes it.
 *
 * With a `sample` that started in time, the top document's check leaves out the changes the page
 * makes on its own, so a page that never stops changing still settles once the action's own
 * changes are done:
 *
 * - in the document the sample (`sampleStart`, under that id) looked at, a part of a node that
 *   changed in two frames or more before the action's first input, unless the previous action's
 *   checks counted it as that action's own (`ownRead`);
 * - in a document no action sampled (`NEW_DOCUMENT`, or a navigation replaced the one sampled), a
 *   part once it has changed in every frame the page draws, or every other one (a 30 fps
 *   animation), for `STREAK_MS` and `STREAK_CHANGES` times. The runs are kept on the document's
 *   mark, so the action's later checks go on with them when the part last changed less than
 *   `RUN_GAP_MS` before (within one check, a long task of the page does not end a run);
 * - never a change that adds nodes: a node that gained children in one batch of changes, net of
 *   those it lost (a rotating item swapped for a new one gains none);
 * - nothing when the sample did not start in time, did not end at an input event, or another
 *   sample is found: every change counts, as without a sample.
 *
 * A part is a node's children and text, or one of its attributes: the action's change to an
 * attribute the page's animation does not touch counts. The parts a check counts as the action's
 * own and that were still before it (`ownWrite`) are read by the next action's checks only: in a
 * new document, once the check ends quiet, not cut at its ceiling or hidden. A check that counts
 * every change keeps every part it saw change.
 */
export function stillFor({
  frames,
  maxMs,
  id,
  sample,
}: {
  frames: number;
  maxMs: number;
  id: number;
  sample?: { id: number; trusted: boolean };
}): Promise<boolean | "hidden"> {
  const FRAME_FALLBACK_MS = 50;
  const FRAMELESS_MS = 300;
  const SAMPLE_FRAMES = 2;
  const STREAK_MS = 500;
  const STREAK_CHANGES = 5;
  const RUN_GAP_MS = 150;
  return new Promise((resolve) => {
    const record = { changes: 0 };
    type Parts = WeakMap<Node, Map<string, { n: number }>>;
    type Own = WeakMap<Node, Set<string>>;
    type Runs = WeakMap<Node, Map<string, { start: number; last: number; lastAt: number; count: number }>>;
    let mode: "all" | "sample" | "streak" = "all";
    let parts: Parts | undefined;
    let ownRead: Own | undefined;
    let ownWrite: Own | undefined;
    /** In a new document: each part's run of changing ticks, from the action's checks so far. */
    let runs: Runs = new WeakMap();
    const ticks = { n: 0 };
    if (sample) {
      const g = globalThis as unknown as {
        __turnoSample?: {
          id: number;
          parts?: Parts;
          input?: boolean;
          frames?: number;
          ownRead?: Own;
          ownWrite?: Own;
          runs?: Runs;
          ticks?: { n: number };
          stop(): void;
        };
      };
      // No sample in this document: a new one. The mark keeps it new for the action's later checks,
      // and keeps its sample from starting if that comes after this check.
      if (!g.__turnoSample) g.__turnoSample = { id: sample.id, stop() {} };
      const found = g.__turnoSample;
      found.stop();
      if (!found.ownWrite) found.ownWrite = new WeakMap();
      ownRead = found.ownRead;
      ownWrite = found.ownWrite;
      if (sample.trusted && found.id === sample.id) {
        if (!found.parts) {
          mode = "streak";
          if (!found.runs) found.runs = new WeakMap();
          if (!found.ticks) found.ticks = { n: 0 };
          runs = found.runs;
          ticks.n = found.ticks.n;
          found.ticks = ticks;
        } else if (found.input && (found.frames ?? 0) >= SAMPLE_FRAMES) {
          mode = "sample";
          parts = found.parts;
        }
      }
    }
    /** This check's first tick: a run that ended before it was carried from an earlier check. */
    const firstTick = ticks.n + 1;
    const keep = (into: Map<Node, Set<string>> | Own | undefined, node: Node, part: string) => {
      const mine = into?.get(node);
      if (mine) mine.add(part);
      else into?.set(node, new Set([part]));
    };
    /** Whether a change since the last tick counts, and the parts that changed since then (`streak`). */
    let real = false;
    let changed = new Map<Node, Set<string>>();
    /** In a new document: the parts counted as the action's, kept once the check ends quiet. */
    const counted = new Map<Node, Set<string>>();
    // What a tick waits for (`next`): a message the check posts to itself. Made before anything
    // observes: on a page of stock Playwright the check runs in the page's world, whose
    // MessageChannel the page may have replaced. Without a usable one a tick runs at its frame or
    // timer, as it did before.
    // Each port on its own: a replaced channel may lack one, or throw when one closes.
    const closeChannel = (c: MessageChannel | undefined) => {
      try {
        c?.port1.close();
      } catch {}
      try {
        c?.port2.close();
      } catch {}
    };
    let posted: MessageChannel | undefined;
    try {
      posted = new MessageChannel();
      posted.port1.onmessage = () => tick();
    } catch {
      closeChannel(posted);
      posted = undefined;
    }
    const observer = new MutationObserver((records) => {
      if (mode === "all") {
        record.changes++;
        // Every change counts as the action's, so the next action's checks count it too: without
        // the mark they would leave out a part this action changed in every frame, and end before
        // the next action's own change to it. The cost: a part the page changes on its own holds
        // the next action once, as one this action started.
        if (ownWrite)
          for (const r of records) {
            const node = r.type === "characterData" ? r.target.parentNode : r.target;
            if (node) keep(ownWrite, node, r.type === "attributes" ? `a:${r.attributeName}` : "c");
          }
        return;
      }
      const gained = new Map<Node, number>();
      for (const r of records)
        if (r.type === "childList")
          gained.set(r.target, (gained.get(r.target) ?? 0) + r.addedNodes.length - r.removedNodes.length);
      for (const r of records) {
        const node = r.type === "characterData" ? r.target.parentNode : r.target;
        if (!node || (r.type === "childList" && (gained.get(node) ?? 0) > 0)) {
          real = true;
          continue;
        }
        const part = r.type === "attributes" ? `a:${r.attributeName}` : "c";
        if (mode === "sample") {
          // Still in the sample: this action's own change, for the next action too, even when the
          // action before it had changed the same part.
          const n = parts?.get(node)?.get(part)?.n ?? 0;
          if (n === 0) keep(ownWrite, node, part);
          if (n < SAMPLE_FRAMES || ownRead?.get(node)?.has(part)) real = true;
          continue;
        }
        const set = changed.get(node);
        if (set) set.add(part);
        else changed.set(node, new Set([part]));
      }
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
      closeChannel(posted);
      document.removeEventListener("visibilitychange", hide);
      clearTimeout(timer);
      clearTimeout(fallback);
    };
    const finish = (still: boolean) => {
      stop();
      observer.disconnect();
      if (still) for (const [node, set] of counted) for (const part of set) keep(ownWrite, node, part);
      resolve(still);
    };
    function hide() {
      if (done || document.visibilityState !== "hidden") return;
      stop();
      // Node's ticks see only a count of changes, with no frames to tell the page's own from the
      // action's: from here every change counts, as without a sample.
      if (real) record.changes++;
      mode = "all";
      const g = globalThis as unknown as Record<string, Map<number, unknown>>;
      if (!g.__turnoStill) g.__turnoStill = new Map();
      g.__turnoStill.set(id, { record, observer });
      resolve("hidden");
    }
    document.addEventListener("visibilitychange", hide);
    timer = setTimeout(() => finish(false), maxMs);
    let calm = 0;
    let seen = 0;
    // Whether an animation frame ran since the last tick, and when the last one ran.
    let framed = false;
    let lastFrame = performance.now();
    const tick = () => {
      if (done) return;
      // Diagnostic only: what this tick saw, kept below in a ring buffer (`__turnoDiag`).
      const diagFramed = framed;
      const diagChanged = changed.size;
      let diagBest:
        | { start: number; age: number; count: number; last: number | null; gap: number | null; goesOn: boolean }
        | undefined;
      let diagBroke = 0;
      let diagBrokeGap = 0;
      if (mode !== "all") {
        // A part that changed in this tick counts until its run is `STREAK_MS` long and holds
        // `STREAK_CHANGES` changes, so a few changes far apart are not an animation. A run goes on
        // through one tick without a change (a 30 fps animation, a 33 ms timer); two end it, and so
        // does a pause of `RUN_GAP_MS` between the action's checks, whose ticks it does not see.
        // Within one check a long task of the page (hydration) is no such pause: the run goes on.
        // A tick with no frame and no change is not counted: a page that draws a frame every 150 ms
        // gets two or three of them between its changes, which would end every run.
        const now = performance.now();
        const n = framed || changed.size > 0 ? ++ticks.n : ticks.n;
        for (const [node, set] of changed) {
          let mine = runs.get(node);
          if (!mine) {
            mine = new Map();
            runs.set(node, mine);
          }
          for (const part of set) {
            const run = mine.get(part);
            const carried = run && run.last < firstTick;
            const goesOn = run && run.last >= n - 2 && (!carried || now - run.lastAt < RUN_GAP_MS);
            const start = goesOn ? run.start : now;
            const count = goesOn ? run.count + 1 : 1;
            if (run && !goesOn) {
              diagBroke++;
              diagBrokeGap = Math.max(diagBrokeGap, n - run.last);
            }
            if (!diagBest || count > diagBest.count)
              diagBest = {
                start: Math.round(start * 10) / 10,
                age: Math.round((now - start) * 10) / 10,
                count,
                last: run ? run.last : null,
                gap: run ? n - run.last : null,
                goesOn: !!goesOn,
              };
            mine.set(part, { start, last: n, lastAt: now, count });
            if (now - start < STREAK_MS || count < STREAK_CHANGES) {
              real = true;
              keep(counted, node, part);
            } else {
              counted.get(node)?.delete(part);
              ownWrite?.get(node)?.delete(part);
            }
          }
        }
        changed = new Map();
        if (real) record.changes++;
        real = false;
      }
      // A tick with no frame since the last one is still only once the page has drawn nothing for
      // `FRAMELESS_MS`: a page that changes in its frames changes nothing while the compositor
      // holds them back, so the timer alone would find it still. A hidden page draws no frame.
      const counts = framed || document.visibilityState === "hidden" || performance.now() - lastFrame >= FRAMELESS_MS;
      framed = false;
      if (record.changes !== seen) {
        seen = record.changes;
        calm = 0;
      } else if (counts) calm++;
      // Diagnostic only: the last 400 ticks of this document's checks, read by the tests.
      const dg = globalThis as unknown as { __turnoDiag?: unknown[] };
      if (!dg.__turnoDiag) dg.__turnoDiag = [];
      dg.__turnoDiag.push({
        t: Math.round(performance.now() * 10) / 10,
        id,
        mode,
        framed: diagFramed,
        changed: diagChanged,
        n: ticks.n,
        changes: record.changes,
        calm,
        best: diagBest ?? null,
        broke: diagBroke,
        brokeGap: diagBrokeGap,
      });
      if (dg.__turnoDiag.length > 400) dg.__turnoDiag.splice(0, dg.__turnoDiag.length - 400);
      if (calm >= frames) finish(true);
      else next();
    };
    // A tick runs once a message the check posts to itself has run, after the next frame or a
    // 50 ms timer, whichever comes first. The page's messages posted before it (`postMessage`,
    // and the next one of each MessageChannel) have run by then, so a renderer that draws the
    // frames a long task held back first cannot make two ticks with none of them in between. Not
    // covered: work the page defers with a timer (`setTimeout`), which has its own queue, and the
    // later messages queued at once on one MessageChannel, which Chrome runs one per task.
    const next = () => {
      let ticked = false;
      const once = () => {
        if (ticked || done) return;
        ticked = true;
        clearTimeout(fallback);
        if (posted)
          try {
            posted.port2.postMessage(0);
            return;
          } catch {}
        tick();
      };
      fallback = setTimeout(once, FRAME_FALLBACK_MS);
      requestAnimationFrame(() => {
        framed = true;
        lastFrame = performance.now();
        once();
      });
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
  const g = globalThis as unknown as Record<string, Map<number, { observer: MutationObserver }> | undefined>;
  const watches = g.__turnoStill;
  watches?.get(id)?.observer.disconnect();
  watches?.delete(id);
  // On a page of Playwright's own this is the page's world: nothing is left there.
  if (watches && !watches.size) delete g.__turnoStill;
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
      const changes = await inFrame(frame, stillChanges, id);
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
    inFrame(frame, stillRelease, id).catch(() => {});
  }
}

/**
 * Whether the page's frames are still: `quiet` when every watched frame was still for two frames,
 * `busy` when one kept changing until `maxMs`, `gone` when a check could not run (a navigation
 * replaced the document). `stop` ends the polling of a hidden frame when the wait ended first;
 * the end of the check ends it too, for a child that counted as silent and answers later.
 * `sample` is the top document's (`stillFor`); without it every change of every frame counts.
 */
async function domQuiet(
  page: SettlePage,
  maxMs: number,
  quietFrames: number = QUIET_FRAMES,
  stop: () => boolean = () => false,
  sample?: SampleRef,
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
        const arg = {
          frames: quietFrames,
          maxMs: Math.max(1, Math.round(maxMs)),
          id: ++stillIds,
          // Only the top document was sampled; a child frame counts every change, and so does a
          // page with no utility world, where nothing of the sample may be written.
          ...(i === 0 && sample && isolates(frame) ? { sample } : {}),
        };
        // In patchright's utility world (`inFrame`).
        const check = inFrame(frame, stillFor, arg).then((still) =>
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
