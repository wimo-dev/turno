import type { BrowserContext, CDPSession, Page, Request, Route } from "patchright-core";
import { type HostPattern, navigationVerdict } from "./policy.js";

/**
 * The domain check of a policy (`policy.ts`) in a running browser: every main-frame navigation of
 * every tab, whoever started it (a tool, a link, a form, a script, a popup), shows only a page of
 * an allowed host. Two layers, because Playwright routes the first request of a navigation but
 * not the hops of a redirect (patchright continues those itself, before any route or event):
 *
 * 1. A stop of the main-frame document request of a host the policy does not allow, before it
 *    leaves the browser. Chrome then shows its error page, and the tab is taken back as in 2. In
 *    Chrome, a browser-wide `Fetch` interception pauses document requests only and fails or
 *    continues the first request of a tab's navigation, as a route sees it (a redirect's later
 *    hops go on): it covers every tab and popup from its first request, and leaves the HTTP cache
 *    on, which a route turns off. Elsewhere (Firefox), and in Chrome once that interception's
 *    session is gone, a route on the whole context, registered after every other route set at
 *    launch (upstream's --allowed-origins and --blocked-origins, the resource route) so it runs
 *    first. (An empty 204
 *    would keep the tab on its page, but Playwright then waits for a navigation that never ends,
 *    and a click hangs until its timeout.)
 * 2. A check on every main-frame commit takes the tab back when it shows a page the route did
 *    not stop: a redirect to another host (that request has reached the host), a `data:` or
 *    `file:` URL, history. The tab loads its last allowed page again; a popup that never showed
 *    one is closed, any other tab goes to about:blank. Not `goBack`: Chrome restores that page
 *    from its back/forward cache, and Playwright sees no DOMContentLoaded or load for a restored
 *    page, so the tool call whose navigation was taken back (a `browser_navigate` waiting for
 *    DOMContentLoaded, a click waiting for load) waited until its timeout.
 *
 * Subresources (scripts, images, XHR) and frames inside a page are not checked.
 */

/** A navigation the guard stopped or took back. */
export interface PolicyViolation {
  /** `performance.now()` when it happened. */
  at: number;
  /** The host (or scheme) that was refused. */
  target: string;
}

/** `Fetch.requestPaused`, the fields read here. */
interface Paused {
  requestId: string;
  request: { url: string };
  frameId?: string;
  /** Set on a redirect's later hops. */
  redirectedRequestId?: string;
}

/** The browser-wide DevTools session, the commands sent here. */
type Cdp = Pick<CDPSession, "on" | "detach"> & {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
};

/** Longest a tool result waits for a tab being taken back, and each step of taking it back. */
const REVERT_WAIT_MS = 5_000;
/** How soon after an abort an error page is that abort's (a popup's request has no page yet). */
const ABORT_ERROR_MS = 3_000;

export function isMainFrameNavigation(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    // A popup's first navigation comes before its frame exists, and only a main frame has none.
    return true;
  }
}

export class NavigationGuard {
  private violations: PolicyViolation[] = [];
  private readonly pending = new Set<Promise<void>>();
  /** The last allowed http(s) page each tab showed. */
  private readonly lastGood = new WeakMap<Page, string>();
  private readonly reverts = new WeakSet<Page>();
  /** The page each tab is being taken back to, as the browser requests it (no fragment). */
  private readonly revertTo = new WeakMap<Page, string>();
  /** Tabs whose navigation the route aborted: Chrome's error page comes next. */
  private readonly aborted = new WeakSet<Page>();
  private lastAbort = Number.NEGATIVE_INFINITY;

  private constructor(private readonly patterns: readonly HostPattern[]) {}

  /**
   * Installs the guard on a context; call it after every other route of the context. `route`: stop
   * through a route even in Chrome, to run before the routes already there (they turn the cache off).
   */
  static async install(
    context: BrowserContext,
    patterns: readonly HostPattern[],
    route = false,
  ): Promise<NavigationGuard> {
    const guard = new NavigationGuard(patterns);
    if (route || !(await guard.intercept(context))) await context.route("**", (r) => guard.route(r));
    for (const page of context.pages()) guard.watch(page);
    context.on("page", (page) => guard.watch(page));
    return guard;
  }

  /** What was stopped since the last call, oldest first. */
  take(): PolicyViolation[] {
    const out = this.violations;
    this.violations = [];
    return out;
  }

  /** Resolves once every tab being taken back is done (or after a few seconds). */
  async settled(): Promise<void> {
    if (!this.pending.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([...this.pending]),
      new Promise<void>((r) => {
        timer = setTimeout(r, REVERT_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  private note(target: string): void {
    this.violations.push({ at: performance.now(), target });
  }

  /** True for a main frame's URL the policy does not allow. */
  refuses(url: string): boolean {
    return navigationVerdict(this.patterns, url).allowed === false;
  }

  /** Whether a request is stopped: a main frame's document of a host the policy does not allow. */
  stops(url: string, mainFrame: boolean): boolean {
    const verdict = mainFrame ? navigationVerdict(this.patterns, url) : undefined;
    if (verdict?.allowed !== false) return false;
    this.note(verdict.target);
    this.lastAbort = performance.now();
    return true;
  }

  private async route(route: Route): Promise<void> {
    const request = route.request();
    if (this.stops(request.url(), isMainFrameNavigation(request))) {
      try {
        this.aborted.add(request.frame().page());
      } catch {
        /* a popup's first request: its error page is matched by time */
      }
      await route.abort("blockedbyclient").catch(() => {});
      return;
    }
    await route.fallback().catch(() => {});
  }

  /**
   * Stops in Chrome without a route; false when the browser has no DevTools session or the
   * context no tab to name it by. A tab's main frame has its target's id.
   */
  private async intercept(context: BrowserContext): Promise<boolean> {
    const browser = context.browser();
    const page = context.pages()[0];
    if (!page || browser?.browserType().name() !== "chromium") return false;
    let cdp: Cdp | undefined;
    try {
      const own = await context.newCDPSession(page);
      const info = await own.send("Target.getTargetInfo").finally(() => own.detach().catch(() => {}));
      const { browserContextId } = info.targetInfo;
      const session = (await browser.newBrowserCDPSession()) as unknown as Cdp;
      cdp = session;
      // This context's tabs. Chrome announces a tab before its first request; a frame in a page's
      // own process has no target, and is a frame.
      const tabs = new Set<string>();
      session.on("Target.targetCreated", ({ targetInfo: t }) => {
        if (t.type === "page" && t.browserContextId === browserContextId) tabs.add(t.targetId);
      });
      session.on("Target.targetDestroyed", ({ targetId }) => tabs.delete(targetId));
      session.on("Fetch.requestPaused", (event: Paused) => {
        const { requestId } = event;
        // A redirect's later hop goes on, as with a route: the commit check takes the tab back.
        const top = !event.redirectedRequestId && tabs.has(event.frameId ?? "");
        const sent = this.stops(event.request.url, top)
          ? session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
          : session.send("Fetch.continueRequest", { requestId });
        sent.catch(() => {});
      });
      await session.send("Target.setDiscoverTargets", { discover: true });
      await session.send("Fetch.enable", {
        patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
      });
      let closing = false;
      context.once("close", () => {
        closing = true;
        void session.detach().catch(() => {});
      });
      // Without its session, the guard stops through a route.
      session.on("close", () => {
        if (!closing) void context.route("**", (r) => this.route(r)).catch(() => {});
      });
      return true;
    } catch {
      await cdp?.detach().catch(() => {});
      return false;
    }
  }

  private watch(page: Page): void {
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) this.committed(page, frame.url());
    });
    // A popup can commit before the context reports it.
    this.committed(page, page.url());
  }

  private committed(page: Page, url: string): void {
    if (!url) return;
    const verdict = navigationVerdict(this.patterns, url);
    if (verdict.allowed === true) {
      if (/^https?:/.test(url)) this.lastGood.set(page, url);
      return;
    }
    if (verdict.allowed === "error-page") {
      // Chrome's error page after the route's abort goes; one for a network error stays.
      const ours = this.aborted.delete(page) || performance.now() - this.lastAbort < ABORT_ERROR_MS;
      if (ours) this.revert(page);
      return;
    }
    this.note(verdict.target);
    this.revert(page);
  }

  /** True for the navigation (`url`) that takes `page` back to its last allowed page, while it does. */
  reverting(page: Page, url: string): boolean {
    return this.revertTo.get(page) === url;
  }

  private revert(page: Page): void {
    if (this.reverts.has(page) || page.isClosed()) return;
    this.reverts.add(page);
    const run: Promise<void> = (async () => {
      // Done once the tab shows the page: a wait for its load would hold the tab's next revert.
      const options = { waitUntil: "commit", timeout: REVERT_WAIT_MS } as const;
      const good = this.lastGood.get(page);
      if (!good) {
        if (await page.opener().catch(() => null)) await page.close();
        else if (page.url() !== "about:blank") await page.goto("about:blank", options);
        return;
      }
      this.revertTo.set(page, good.split("#")[0]!);
      await page.goto(good, options).catch(() => null);
      const back = !page.isClosed() && navigationVerdict(this.patterns, page.url()).allowed === true;
      if (!back && !page.isClosed()) await page.goto("about:blank", options);
    })()
      .catch(() => {})
      .finally(() => {
        this.reverts.delete(page);
        this.revertTo.delete(page);
        this.pending.delete(run);
      });
    this.pending.add(run);
  }
}
