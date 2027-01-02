import type { BrowserContext, Page, Request } from "patchright-core";
import { followedTabs } from "./click-follow.js";
import type { TabView } from "./governor.js";
import { DIRECT_SESSION, type TabLockPolicy, TabLockedError, TabLocks, sessionLabel } from "./tab-locks.js";
import {
  type BrowserBackendInstance,
  type McpConfig,
  type ToolResult,
  type UpstreamContext,
  backendContext,
} from "./upstream.js";

/**
 * `"sharing": "tabs"`: several agent sessions work in one identity's browser at once, each in
 * its own tabs. mcpd relays every session's calls over the one stdio connection of a shared,
 * non-exclusive server and tells them apart by `_meta["io.turno/session"]`.
 *
 * Why one upstream `BrowserBackend` per session: upstream keeps the current tab, the tab list,
 * the modal states and the snapshot refs in the backend's `Context`, and each tool reads the
 * current tab more than once while it runs (the action, then the snapshot of the result). One
 * backend for every session would mean either a single current tab, so two sessions' calls
 * would have to run one after the other, or a current tab swapped under a call in flight.
 * Several backends on one browser context work (verified with patchright-core 1.64.3 and a
 * real Chrome, `test/tab-sharing.test.ts`): each `Context` lists every page of the context,
 * keeps its own current tab, and two sessions' navigations run at the same time on their own
 * tabs; disposing one leaves the pages and the browser alone. What turno adds:
 *
 * - The first backend (the one that launched the browser) stays the root: it owns the browser's
 *   lifetime, the idle limit and upstream's routes and init scripts. The others get a config
 *   without `initScript`, `initPage` and the network origins, so a page is not set up once per
 *   session, and their disposal closes nothing.
 * - Upstream points a backend that has no current tab at whatever page opens next, and at a
 *   neighbour when its tab closes. Before every call turno points the session's backend at the
 *   session's own tab (the one it last worked on, else the one it last used, else a free current
 *   tab no other session worked in, else a new one), and locks it (`tab-locks.ts`). A session
 *   never starts in a tab another session left: that tab holds the other session's page, maybe
 *   a form half filled in.
 * - When mcpd says a session ended, its tabs stay open (`tabLocks.ended: "keep"`, the default)
 *   or close (`"close"`). With `"keep"`, the tabs it opened itself (a first call's tab, `tabs new`) that
 *   never started loading a page and never ran page code close all the same, but for the
 *   browser's last tab: nothing in them is worth looking at, and they would pile up. A popup
 *   stays, and so does a tab code ran in: either can hold what was written into it on about:blank.
 * - A session with no tab yet gets one on its first call, except for `browser_evaluate`: a blank
 *   tab opened for it would hold nothing to run on. (`browser_run_code_unsafe` gets one: its code
 *   can navigate it.)
 * - `browser_close` closes only the session's tabs: the browser stays for the others. When they
 *   are its last tabs and Chrome has a window, a blank tab that is nobody's stays in their place,
 *   so the browser stays open; headless, it stays open with none.
 */

export type SharingMode = "session" | "tabs";

/** One session's backend and the config copy it reads on every call. */
export interface SessionView {
  backend: BrowserBackendInstance;
  config: McpConfig;
}

export interface TabSharingOptions {
  context: BrowserContext;
  /** The backend that launched the browser: it serves calls without a session id. */
  root: SessionView;
  /** A new backend on the same browser context (config from `viewConfig`). */
  createView(): Promise<SessionView>;
  dropView?(session: string, view: SessionView): Promise<void>;
  policy: TabLockPolicy;
  now?: () => number;
  /** A line for the server's log (stderr). */
  log: (line: string) => void;
  /**
   * Whether `browser_close` keeps the browser's last tab: a Chrome with a window quits when its last
   * window closes. A headless one stays up with no tab, so there a close may leave none. For a
   * Chrome reached through `--cdp-endpoint` the host asks that Chrome (`hasWindow`).
   */
  keepLastTab?: boolean;
}

/** The closing of an ended session's tabs (`tabLocks.ended: "close"`). */
interface Closing {
  /** Calls with this id or a larger one began after the session ended: they wait for `done`. */
  from: number;
  /**
   * While the close still waits for the calls under way when the session ended: those calls (and
   * their steps) do not wait for it. Once that wait is over, every call does.
   */
  draining: boolean;
  done: Promise<void>;
}

/**
 * The config of a session's backend: the root's, without what upstream installs on the browser
 * context for each backend (init scripts, the init page module, the allowed and blocked origin
 * routes). The root installed them already and keeps them for the life of the browser.
 */
export function viewConfig(config: McpConfig): McpConfig {
  const c = config as McpConfig & {
    browser: McpConfig["browser"] & { initScript?: unknown; initPage?: unknown };
    network?: Record<string, unknown>;
  };
  const { initScript: _script, initPage: _page, ...browser } = c.browser;
  const out: McpConfig & { network?: Record<string, unknown> } = {
    ...config,
    browser,
    timeouts: { ...config.timeouts },
    snapshot: { ...config.snapshot },
  };
  if (c.network) {
    const { allowedOrigins: _allowed, blockedOrigins: _blocked, ...network } = c.network;
    out.network = network;
  }
  return out;
}

/** Whether `promise` settled within `ms`. */
export async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true as const),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether `promise` settled before `signal` aborted. */
async function settledUnlessAborted(promise: Promise<unknown>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) {
    await promise;
    return true;
  }
  if (signal.aborted) return false;
  let onAbort = () => {};
  const aborted = new Promise<false>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise.then(() => true as const), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The answer to a `browser_evaluate` in a session with no tab yet. */
export const NO_TAB_YET = "this session has no tab yet; open <url> or tabs select <n> first";

function shortUrl(url: string): string {
  return url.length > 100 ? `${url.slice(0, 97)}...` : url;
}

export class TabSharing {
  readonly locks: TabLocks<Page>;
  private readonly views = new Map<string, Promise<SessionView>>();
  private readonly dropping = new Map<string, Promise<void>>();
  private readonly ready = new Map<string, SessionView>();
  /** The tab each session last worked on. */
  private readonly working = new Map<string, Page>();
  /** The last session that held each tab: a tab another session left is not a fresh start. */
  private readonly usedBy = new WeakMap<Page, string>();
  /** When a session last took each tab, for `tabs <id>`'s idle time. */
  private readonly usedAt = new WeakMap<Page, number>();
  /** The session that opened each tab (a new tab, or a popup of its own): not the person's. */
  private readonly openedBy = new WeakMap<Page, string>();
  /** The tabs each session opened, whether it still holds them or not (`ended: "close"`). */
  private readonly opened = new Map<string, Set<Page>>();
  /** The tabs sessions opened themselves that have not started loading a page yet. */
  private readonly blank = new WeakSet<Page>();
  /** The closes of ended sessions' tabs still under way (`ended: "close"`). */
  private readonly closing = new Set<Closing>();
  /**
   * The batch steps past their wait for the tabs and still running (`stepStarted`, `stepEnded`):
   * a close that stops waiting for the calls under way lets these end first.
   */
  private readonly steps = new Set<number>();
  /** Sessions whose call is `browser_tabs new`: the tab it ends on is one they opened. */
  private readonly opening = new Set<string>();
  private readonly watched = new WeakSet<Page>();
  private disposed = false;

  constructor(private readonly options: TabSharingOptions) {
    this.locks = new TabLocks(options.policy, options.now);
    this.views.set(DIRECT_SESSION, Promise.resolve(options.root));
    this.ready.set(DIRECT_SESSION, options.root);
  }

  /** The backend of `session`, created on its first call (`DIRECT_SESSION`: the root). */
  view(session: string): Promise<SessionView> {
    if (this.disposed) return Promise.reject(new Error("the browser closed"));
    const dropping = this.dropping.get(session);
    if (dropping) return dropping.then(() => this.view(session));
    const existing = this.views.get(session);
    if (existing) return existing;
    const slot: { promise?: Promise<SessionView> } = {};
    const created = (async () => {
      const v = await this.options.createView();
      await backendContext(v.backend)?.ensureBrowserContext();
      // Dropped while it was being made (the session ended, the browser closed): not needed.
      if (this.views.get(session) === slot.promise) this.ready.set(session, v);
      else void v.backend.dispose().catch(() => {});
      return v;
    })();
    slot.promise = created;
    created.catch(() => {
      if (this.views.get(session) === created) this.views.delete(session);
    });
    this.views.set(session, created);
    return created;
  }

  /** The tabs as one session's backend sees them, for the tab governor. */
  tabView(view: SessionView): TabView {
    return {
      current: () => backendContext(view.backend)?.currentTab()?.page,
      tabs: () =>
        backendContext(view.backend)
          ?.tabs()
          .map((t) => t.page) ?? [],
    };
  }

  /**
   * True when `page` is another session's: one holds it now, or it is the tab another session last
   * worked on and `session` has not worked on it. A new session's backend sees the tabs already
   * open, and calls current one it has not taken yet.
   */
  othersPage(session: string, page: Page): boolean {
    const holder = this.locks.holder(page);
    if (holder !== undefined) return holder !== session;
    if (this.working.get(session) === page) return false;
    for (const [other, p] of this.working) if (other !== session && p === page) return true;
    return false;
  }

  /** Whether `session` opened `page` (a new tab, a popup of its own, a tab it followed): not the person's. */
  openedBySession(session: string, page: Page): boolean {
    return this.openedBy.get(page) === session;
  }

  /** Who holds a page, for the tab governor's cap. */
  owner(page: Page): string | undefined {
    return this.locks.holder(page);
  }

  /**
   * For `tabs <id>`: the session that holds `page` now, else the one that last worked in it (null
   * when none did), and when a session last took it.
   */
  tabInfo(page: Page): { session: string | null; held: boolean; usedAt: number | null } {
    const holder = this.locks.holder(page);
    return {
      session: holder ?? this.usedBy.get(page) ?? null,
      held: holder !== undefined,
      usedAt: this.usedAt.get(page) ?? null,
    };
  }

  /** Every page a session works on now: the governor never parks or closes them. */
  protectedPages(): Page[] {
    const out = new Set<Page>();
    for (const [session, page] of this.working) if (this.locks.active(session) && !page.isClosed()) out.add(page);
    for (const view of this.ready.values()) {
      const page = backendContext(view.backend)?.currentTab()?.page;
      if (page && !page.isClosed()) out.add(page);
    }
    return [...out];
  }

  /** A page Chrome opened: a popup belongs to the session that holds its opener. */
  async adopt(page: Page): Promise<void> {
    const opener = await page.opener().catch(() => null);
    if (!opener) return;
    const holder = this.locks.holder(opener);
    if (holder !== undefined && this.claim(holder, page)) this.noteOpened(holder, page);
  }

  /**
   * Before a stock call of `session`: points its backend at its own tab and locks the tab the call
   * acts on. Returns the error for the call when another session holds that tab past the wait.
   * `beforeNewTab` runs before a tab is opened for a session that has none.
   */
  async before(
    session: string,
    call: number,
    name: string,
    args: Record<string, unknown>,
    view: SessionView,
    signal?: AbortSignal,
    beforeNewTab?: () => Promise<void>,
    /** Why the tab does not open: run in the same turn as it opens, so nothing lands in between. */
    refusedNow?: () => string | undefined,
  ): Promise<string | undefined> {
    const ctx = backendContext(view.backend);
    if (!ctx) return undefined;
    // A tab that closes while a call reads the tab list fails the call: the closes of sessions that
    // ended before it began end first, and so does a close that no longer waits for the calls under
    // way when its session ended (a step of a long batch).
    const closes = [...this.closing].filter((c) => call >= c.from || !c.draining).map((c) => c.done);
    if (closes.length && !(await settledUnlessAborted(Promise.all(closes), signal)))
      return "The call was cancelled while it waited for the tabs of an ended agent session to close.";
    await ctx.ensureBrowserContext();
    await this.prune(session);
    if (name === "browser_tabs") {
      const index = typeof args.index === "number" ? args.index : undefined;
      if ((args.action === "select" || args.action === "close") && index !== undefined) {
        const target = ctx.tabs()[index]?.page;
        // A missing index is upstream's error ("Tab 7 not found").
        return target ? await this.lock(session, ctx, target, signal) : undefined;
      }
      if (args.action === "new") {
        this.opening.add(session);
        return undefined;
      }
    }
    let page = this.pick(session, ctx);
    // A blank tab nobody worked in (the browser's first tab) is the session's from here on; a tab
    // the person opened on a page of theirs is not.
    if (page && !this.usedBy.has(page) && !this.openedBy.has(page) && page.url() === "about:blank")
      this.noteOpened(session, page);
    if (!page) {
      if (name === "browser_evaluate") return `${name}: ${NO_TAB_YET}`;
      await beforeNewTab?.();
      const refused = refusedNow?.();
      if (refused) return refused;
      page = (await ctx.newTab()).page;
      this.noteOpened(session, page, true);
    }
    // Code run in the tab can fill it without navigating (document.write, page.setContent).
    if (name === "browser_evaluate" || name === "browser_run_code_unsafe") this.blank.delete(page);
    this.select(ctx, page);
    return await this.lock(session, ctx, page, signal);
  }

  /** After a call of `session`: the tab its backend now points at is its own. */
  after(session: string, view: SessionView): void {
    const ctx = backendContext(view.backend);
    if (!ctx) return;
    const page = ctx.currentTab()?.page;
    const opening = this.opening.delete(session);
    if (page && !page.isClosed() && this.claim(session, page)) {
      if ((opening || followedTabs.has(page)) && !this.openedBy.has(page)) this.noteOpened(session, page, opening);
      this.working.set(session, page);
      return;
    }
    // Upstream moved the backend to another session's tab (its own tab closed): go back to one of
    // the session's own, or to none, so the next call opens one.
    const own = this.locks.pagesOf(session).find((p) => !p.isClosed());
    if (own) {
      this.select(ctx, own);
      this.working.set(session, own);
    } else {
      this.working.delete(session);
      if (page) ctx._setCurrentTab(undefined);
    }
  }

  /** `browser_close` of one session: closes its tabs and lets go of them; the browser stays. */
  async close(session: string): Promise<ToolResult> {
    // The session holds its tabs until they are closed: a session waiting for one, or selecting
    // it by number, never gets a tab that is about to close under it.
    const pages = this.locks.heldBy(session).filter((p) => !p.isClosed());
    // With a window, the browser's last tab stays, as when a session ends: Chrome quits once its
    // last window closes, and a call that comes before Playwright reports the browser gone finds
    // one that opens no tab. So a blank tab opens first. No session opened, used or holds it, so it
    // is nobody's in the tab list and in the tab cap, and the next session that needs a tab starts
    // in it (`pick`) instead of opening another.
    // Whatever happens, the `finally` lets go of the session's tabs.
    try {
      const others = this.options.context.pages().filter((p) => !p.isClosed() && !pages.includes(p));
      if (this.options.keepLastTab && pages.length && !others.length)
        await Promise.resolve()
          .then(() => this.options.context.newPage())
          .catch((error: unknown) => {
            this.options.log(`could not open a blank tab to keep the browser open: ${(error as Error).message}`);
          });
      for (const page of pages) await page.close().catch(() => {});
    } finally {
      this.locks.releaseSession(session);
    }
    this.working.delete(session);
    await this.dropView(session);
    const n = pages.length;
    return {
      content: [
        {
          type: "text",
          text: `### Result\nClosed ${n} tab${n === 1 ? "" : "s"} of this session. The browser stays open for the other agent sessions that share it ("sharing": "tabs").`,
        },
      ],
    };
  }

  /**
   * mcpd said the session ended: its tabs are free. They stay open (the tab governor parks and
   * closes them, and no new session starts in them), or, with `tabLocks.ended: "close"`, the
   * tabs the session opened close. With `"keep"`, those it opened itself that never started loading
   * a page close too. `beforeClose` runs before the first of them closes.
   */
  async endSession(
    session: string,
    before?: (pages: Page[]) => Promise<void>,
    beforeClose?: () => Promise<void>,
  ): Promise<void> {
    this.locks.sessionEnded(session);
    const opened = this.opened.get(session) ?? new Set<Page>();
    const close = this.options.policy.ended === "close";
    const closing = close ? opened : new Set([...opened].filter((p) => this.isBlank(p)));
    // While the session still holds them: a session that waits for one gets it as `before` left it.
    // A tab about to close is not waited for, so its close is not held up; it is still reset, since
    // a session already waiting can take it, and then it stays open.
    const held = this.locks.heldBy(session).filter((p) => !p.isClosed());
    const kept = held.filter((p) => !closing.has(p));
    const going = held.filter((p) => closing.has(p));
    try {
      if (going.length) before?.(going).catch(() => {});
      if (kept.length) await before?.(kept);
    } finally {
      this.locks.releaseSession(session);
    }
    this.working.delete(session);
    this.opening.delete(session);
    this.opened.delete(session);
    if (close) await this.closeEnded(session, opened, false, beforeClose);
    else if (closing.size) await this.closeEnded(session, closing, true, beforeClose);
    await this.dropView(session);
  }

  /** The batch step `call` passed its wait for the tabs (`before`) and runs now. */
  stepStarted(call: number): void {
    this.steps.add(call);
  }

  /** The batch step `call` ended. */
  stepEnded(call: number): void {
    this.steps.delete(call);
  }

  /**
   * Closes the tabs `session` opened (with `blankOnly`, those it opened itself that never started
   * loading a page), even those its locks let go of while it was idle, unless another session took
   * one since (or, with `blankOnly`, it started loading a page since): checked right before each
   * close. Never a tab the person opened.
   * The calls of other sessions already under way read the tabs, so they end first (or their
   * session ends); calls that begin meanwhile wait for the closes. Each wait is bounded by the lock
   * wait (`tabLocks.waitMs`), and the log says which one ran over.
   */
  private async closeEnded(
    session: string,
    opened: Set<Page>,
    blankOnly: boolean,
    beforeClose?: () => Promise<void>,
  ): Promise<void> {
    const { waitMs } = this.options.policy;
    const label = sessionLabel(session);
    const from = this.locks.nextCall;
    const inFlight = this.locks.othersInFlight(session);
    const closes = async () => {
      await beforeClose?.();
      const failed: string[] = [];
      for (const page of opened) {
        if (page.isClosed() || this.openedBy.get(page) !== session) continue;
        const holder = this.locks.holder(page);
        if (holder !== undefined && holder !== session) continue;
        if ((this.usedBy.get(page) ?? session) !== session) continue;
        // The browser's last tab stays: headed Chrome can quit when its last window closes.
        if (blankOnly && (!this.isBlank(page) || this.options.context.pages().length < 2)) continue;
        await page.close().catch((error: unknown) => failed.push((error as Error).message));
      }
      if (failed.length)
        this.options.log(
          `could not close ${failed.length} tab${failed.length === 1 ? "" : "s"} of ${label} after it ended: ${failed[0]}`,
        );
    };
    const entry: Closing = { from, draining: true, done: Promise.resolve() };
    entry.done = (async () => {
      if (inFlight.length && !(await settledWithin(Promise.all(inFlight), waitMs)))
        this.options.log(
          `${label} ended while calls of other sessions were under way; they were still running after ${waitMs} ms, and its tabs close now`,
        );
      // A step of a call still under way waits for the close from here on, and the step already
      // running ends first: a batch stops at its first failed step, so one that met a tab closing
      // would end the batch. Steps are short, so this wait seldom runs long; a call on its own
      // (a long navigation) gets no second wait.
      entry.draining = false;
      const running = this.locks.inFlightOf(this.steps, session);
      if (running.length && !(await settledWithin(Promise.all(running), waitMs)))
        this.options.log(
          `the batch steps of other sessions under way when ${label}'s tabs were to close were still running after ${waitMs} ms; its tabs close now`,
        );
      if (!(await settledWithin(closes(), waitMs)))
        this.options.log(
          `closing the tabs of ${label} after it ended took over ${waitMs} ms; other calls no longer wait for it`,
        );
    })();
    const work = entry.done;
    this.closing.add(entry);
    try {
      await work;
    } finally {
      this.closing.delete(entry);
    }
  }

  /**
   * Whether `page` is a tab a session opened itself that never started loading a page nor ran
   * page code. One that did and is back on about:blank (the tab governor parks there) is not; nor
   * is one whose navigation has not committed yet.
   */
  private isBlank(page: Page): boolean {
    return this.blank.has(page) && page.url() === "about:blank";
  }

  /** `page` is a tab `session` opened: `created` when the session made it (not a popup). */
  private noteOpened(session: string, page: Page, created = false): void {
    if (created && !this.openedBy.has(page) && page.url() === "about:blank") {
      this.blank.add(page);
      const started = (request: Request) => {
        if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
        this.blank.delete(page);
        page.off("request", started);
      };
      page.on("request", started);
    }
    this.openedBy.set(page, session);
    const pages = this.opened.get(session) ?? new Set<Page>();
    this.opened.set(session, pages);
    for (const p of pages) if (p.isClosed()) pages.delete(p);
    pages.add(page);
  }

  /** Marks, in a tab list of a result, the tabs other sessions hold. */
  annotate(text: string, session: string, view: SessionView): string {
    if (!/^- \d+: /m.test(text)) return text;
    const ctx = backendContext(view.backend);
    if (!ctx) return text;
    const tabs = ctx.tabs();
    return text.replace(/^- (\d+): .*$/gm, (line, index: string) => {
      const page = tabs[Number(index)]?.page;
      const holder = page ? this.locks.holder(page) : undefined;
      return holder !== undefined && holder !== session ? `${line} (in use by ${sessionLabel(holder)})` : line;
    });
  }

  /** The browser closed: every session's backend goes (the root is the host's). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [session, view] of this.views) {
      if (session === DIRECT_SESSION) continue;
      void view.then((v) => v.backend.dispose()).catch(() => {});
    }
    this.views.clear();
    this.ready.clear();
    this.working.clear();
  }

  private usable(session: string, page: Page | undefined): page is Page {
    if (!page || page.isClosed()) return false;
    const holder = this.locks.holder(page);
    return holder === undefined || holder === session;
  }

  private ownTab(session: string): Page | undefined {
    const working = this.working.get(session);
    return this.usable(session, working) ? working : this.locks.pagesOf(session).find((p) => !p.isClosed());
  }

  hasTab(session: string): boolean {
    return this.ownTab(session) !== undefined;
  }

  /** The tab `session` should act on, or undefined when it needs a new one. */
  private pick(session: string, ctx: UpstreamContext): Page | undefined {
    const own = this.ownTab(session);
    if (own) return own;
    // A free tab, but only one no other session worked in (the browser's first tab, a tab the
    // person opened): a tab another session left is a new tab's job.
    const current = ctx.currentTab()?.page;
    if (!this.usable(session, current)) return undefined;
    const last = this.usedBy.get(current);
    return last === undefined || last === session ? current : undefined;
  }

  /** Points the backend at `page` without bringing it to the front. */
  private select(ctx: UpstreamContext, page: Page): void {
    if (ctx.currentTab()?.page === page) return;
    const tab = ctx.tabs().find((t) => t.page === page);
    if (tab) ctx._setCurrentTab(tab);
  }

  private async lock(
    session: string,
    ctx: UpstreamContext,
    page: Page,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const index = ctx.tabs().findIndex((t) => t.page === page);
    const what = `tab ${index} (${shortUrl(page.url())})`;
    try {
      await this.locks.acquire(session, page, what, signal);
    } catch (error) {
      if (error instanceof TabLockedError) return error.message;
      throw error;
    }
    // The session that held it closed it while this call waited (`browser_close`).
    if (page.isClosed()) {
      this.locks.release(page);
      return `${what} was closed while this call waited for it. Call browser_tabs with action "list" to see the open tabs.`;
    }
    this.usedBy.set(page, session);
    this.usedAt.set(page, (this.options.now ?? Date.now)());
    this.watch(page);
    return undefined;
  }

  private claim(session: string, page: Page): boolean {
    if (!this.locks.claim(session, page)) return false;
    this.usedBy.set(page, session);
    this.usedAt.set(page, (this.options.now ?? Date.now)());
    this.watch(page);
    return true;
  }

  private watch(page: Page): void {
    if (this.watched.has(page)) return;
    this.watched.add(page);
    page.once("close", () => this.locks.release(page));
  }

  /** Backends of sessions that lapsed (no call for `releaseMs`) go; a new call makes a new one. */
  private async prune(caller: string): Promise<void> {
    for (const session of [...this.ready.keys()]) {
      if (session === DIRECT_SESSION || session === caller || this.locks.active(session)) continue;
      await this.dropView(session);
    }
  }

  private async dropView(session: string): Promise<void> {
    if (session === DIRECT_SESSION) return;
    const view = this.views.get(session);
    if (!view) return this.dropping.get(session);
    this.views.delete(session);
    this.ready.delete(session);
    const done = view
      .then(
        (ready) => (this.options.dropView ? this.options.dropView(session, ready) : ready.backend.dispose()),
        () => undefined,
      )
      .finally(() => this.dropping.delete(session));
    this.dropping.set(session, done);
    await done;
  }
}

/**
 * Whether a Chrome turno did not launch (reached through `--cdp-endpoint`) has a window, as Chrome
 * itself reports it: a headless Chrome's own user agent says HeadlessChrome (measured with Chrome
 * 159: `Browser.getVersion` gives `product` "Chrome/…" and `userAgent` "… HeadlessChrome/…" for
 * `--headless=new`; the old headless also says it in `product`). The local options do not tell for
 * such a Chrome. A Chrome turno launched is not asked: it may carry a headed user agent on purpose
 * (`userAgent: "coherent"`), and its options are the ones it was launched with.
 */
export async function hasWindow(context: BrowserContext): Promise<boolean> {
  const browser = context.browser();
  if (!browser) throw new Error("the context has no browser to ask");
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { product, userAgent } = (await cdp.send("Browser.getVersion")) as { product: string; userAgent: string };
    return !/HeadlessChrome\//.test(product) && !/HeadlessChrome\//.test(userAgent);
  } finally {
    await cdp.detach().catch(() => {});
  }
}
