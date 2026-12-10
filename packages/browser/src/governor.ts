import type { BrowserContext, Frame, Page } from "patchright-core";
import type { TabPolicy } from "./tuning.js";

/**
 * The tab governor. Chrome keeps every page an agent or a site opened, and each one
 * keeps running scripts, timers and network until somebody closes it; after a long session that
 * is most of the browser's memory and CPU. Per session's browser context it:
 *
 * - caps the pages open at once (`max`): when a new page goes past it, the least recently used
 *   page closes, never the agent's current tab or the new page;
 * - closes a popup (a page with an opener) that opened while no tool call was running, nor in
 *   the moments after one: ads and pop-unders, not the window a click of the agent opened
 *   (`popups: "close"`);
 * - parks a page nobody used for `parkMs`: it goes to about:blank, which stops its scripts, and
 *   keeps its URL; the next call that uses that page (it is the current tab, or `browser_tabs`
 *   selects it) loads the URL again first. After `closeMs` unused the page closes.
 *
 * A page counts as used when it is the current tab at the end of a tool call, and when its main
 * frame navigates (a person using a headed window). The current tab is never parked or closed,
 * and neither is the last page.
 *
 * With `"sharing": "tabs"` several sessions work in one browser: the cap counts each session's
 * pages apart (`owner`) and closes only that session's least recently used page, no session's
 * current tab is parked or closed (`protected`), and each note goes to the session whose page it
 * is about.
 *
 * With `ownedOnly` (attach mode, the user's own Chrome) it governs only the agent's pages, and
 * a page is the agent's on evidence, not timing: the pages handed to `own` and `ownCreated` (the
 * tab opened at connect, the ones the agent's calls create), and a popup whose opener is one of
 * the agent's pages and that opened during a tool call or in the moments after one. Every other
 * page is the user's: open before, opened between calls, opened without an opener or from one of
 * the user's tabs, or opened during a pause, while the user has the browser. The user's pages are
 * never counted, parked or closed, and no popup is closed.
 */

/** A popup that opens this long after a tool call ended still counts as the call's. */
export const POPUP_GRACE_MS = 2_000;
/** The shortest time between two reports of a navigation (`onChange`). */
export const NAVIGATION_REPORT_MS = 1_000;

interface PageState {
  lastUsed: number;
  /** The URL the page showed when it was parked. */
  parkedUrl?: string;
  /** True while the governor itself navigates the page (park, restore). */
  moving?: boolean;
}

/** One session's view of the tabs: its current tab and the indexes `browser_tabs` uses. */
export interface TabView {
  /** The page the stock tools act on (upstream's current tab), if any. */
  current(): Page | undefined;
  /** The pages in upstream's tab order (the indexes `browser_tabs` uses). */
  tabs(): Page[];
}

export interface GovernorOptions extends TabView {
  /** Pages never parked or closed: every session's current tab (default: `current()`). */
  protected?(): Page[];
  /** The session that holds a page; the cap counts each owner's pages apart (default: one group). */
  owner?(page: Page): string | undefined;
  /** Runs first for each page Chrome opens, before the popup check and the cap. */
  adopt?(page: Page): Promise<void>;
  now?: () => number;
  /** Sweep for unused pages on a timer (the default); tests call `sweep()` themselves. */
  timer?: boolean;
  /** Govern only the agent's pages (see the class comment). */
  ownedOnly?: boolean;
  /** Told about each page counted as the agent's, with `ownedOnly`. */
  onOwn?(page: Page): void;
  /** Called when `counts()` or `lastNavigation()` may have changed (`status` reads them). */
  onChange?(): void;
}

/** A URL short enough for one line of a tool result. */
function shortUrl(url: string): string {
  return url.length > 100 ? `${url.slice(0, 97)}...` : url;
}

function minutes(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
  const m = Math.round(ms / 60_000);
  return m === 1 ? "1 minute" : `${m} minutes`;
}

export class TabGovernor {
  private readonly pages = new Map<Page, PageState>();
  private calls = 0;
  private lastCallEnd = Number.NEGATIVE_INFINITY;
  /** Pauses held (the user has the browser): nothing is swept, and what opens is the user's. */
  private pauses = 0;
  private lastPauseEnd = Number.NEGATIVE_INFINITY;
  /** Notes for the next result, per owner of the page they are about (undefined: whoever calls next). */
  private notes = new Map<string | undefined, string[]>();
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly adopting = new Set<Promise<void>>();
  /** Pages opened during a call: the cap is applied once the call returns (`afterCall`). */
  private readonly opened = new Set<Page>();
  /** When a governed page's main frame last navigated, not counting the governor's own moves. */
  private navigatedAt: number | undefined;
  private navigationToldAt = Number.NEGATIVE_INFINITY;
  private navigationTimer: NodeJS.Timeout | undefined;
  private readonly onPage = (page: Page) => {
    const done = this.adopt(page)
      .catch(() => {})
      .finally(() => this.adopting.delete(done));
    this.adopting.add(done);
  };

  constructor(
    private readonly context: BrowserContext,
    private readonly policy: TabPolicy,
    private readonly options: GovernorOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (!this.options.ownedOnly) for (const page of this.context.pages()) this.track(page);
    this.context.on("page", this.onPage);
    const stages = [this.policy.parkMs, this.policy.closeMs].filter((ms) => ms > 0);
    if (stages.length && this.options.timer !== false) {
      const every = Math.min(60_000, Math.max(1_000, Math.min(...stages) / 5));
      this.timer = setInterval(() => void this.sweep().catch(() => {}), every);
      this.timer.unref();
    }
  }

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    clearTimeout(this.navigationTimer);
    this.navigationTimer = undefined;
    this.context.off("page", this.onPage);
  }

  /** The pages it governs, and how many of them are parked on about:blank. */
  counts(): { open: number; parked: number } {
    let parked = 0;
    for (const state of this.pages.values()) if (state.parkedUrl !== undefined) parked++;
    return { open: this.pages.size, parked };
  }

  /** When a governed page last navigated (the clock of `now`), parking and restoring left out. */
  lastNavigation(): number | undefined {
    return this.navigatedAt;
  }

  /**
   * A navigation changes only `lastNavigation`: told at once when none was told in the last
   * `NAVIGATION_REPORT_MS`, else once when that window ends, so a page that navigates in a burst
   * (redirects, a single-page app) does not rewrite the status report on each one.
   */
  private navigationChanged(): void {
    const since = this.now() - this.navigationToldAt;
    if (since >= NAVIGATION_REPORT_MS) {
      this.navigationToldAt = this.now();
      this.changed();
      return;
    }
    if (this.navigationTimer) return;
    this.navigationTimer = setTimeout(() => {
      this.navigationTimer = undefined;
      this.navigationToldAt = this.now();
      this.changed();
    }, NAVIGATION_REPORT_MS - since);
    this.navigationTimer.unref?.();
  }

  private changed(): void {
    try {
      this.options.onChange?.();
    } catch {
      /* a listener never breaks the governor */
    }
  }

  /** Resolves once every page opened so far has been looked at (popup check, cap). */
  async settled(): Promise<void> {
    await Promise.all([...this.adopting]);
  }

  /**
   * The stock call returned: apply the cap to the pages it opened. Not during the call, since
   * upstream reads every tab (title, console) to build the result and a page closed under it
   * fails the call.
   */
  async afterCall(): Promise<void> {
    await this.settled();
    const opened = [...this.opened];
    this.opened.clear();
    for (const page of opened) if (!page.isClosed()) await this.enforceCap(page);
  }

  /** A tool call starts: nothing is swept and popups count as asked for until it ends. */
  beginCall(): void {
    this.calls++;
  }

  /**
   * The user paused the agent and has the browser: nothing is swept and no popup is closed until
   * `endPause`, and with `ownedOnly` a page that opens meanwhile is the user's.
   */
  beginPause(): void {
    this.pauses++;
  }

  /** The pause ended: the current tab (of `view`) was used now. */
  endPause(view: TabView = this.options): void {
    this.pauses = Math.max(0, this.pauses - 1);
    this.lastPauseEnd = this.now();
    this.touch(view);
  }

  /**
   * Resolves once nothing the governor started before the call is still in flight: a popup
   * check or a sweep may be closing a page right now, and upstream reads every tab (title,
   * console) to build a result, so a page closing under the call fails it with "Target page,
   * context or browser has been closed". Call after `beginCall`, which keeps new work from
   * starting.
   */
  async quiet(): Promise<void> {
    await Promise.all([...this.adopting, this.sweeping]);
  }

  /** A tool call ended: its current tab (of `view`, by default the governor's) was used now. */
  endCall(view: TabView = this.options): void {
    this.calls = Math.max(0, this.calls - 1);
    this.lastCallEnd = this.now();
    this.touch(view);
  }

  private touch(view: TabView): void {
    const current = view.current();
    if (!current || current.isClosed()) return;
    // A tab of the user's that the agent selected stays the user's.
    if (this.options.ownedOnly && !this.pages.has(current)) return;
    this.track(current).lastUsed = this.now();
  }

  /** True for a page the governor counts as the agent's (with `ownedOnly`, not the user's own tabs). */
  governs(page: Page): boolean {
    return this.pages.has(page);
  }

  /** Counts a page as the agent's (attach mode: the tab the host opens at connect). */
  own(page: Page): void {
    if (this.pages.has(page)) return;
    this.track(page);
    this.options.onOwn?.(page);
  }

  /**
   * A page the agent's call created itself (attach mode: `browser_tabs` new, a navigation with
   * no tab open): the agent's, and counted for the cap once the call returns.
   */
  ownCreated(page: Page): void {
    if (page.isClosed() || this.pages.has(page)) return;
    this.own(page);
    if (this.holding()) this.opened.add(page);
  }

  /** What the governor did since the last call, one line each, for the next tool result of `owner`. */
  takeNotes(owner?: string): string[] {
    const out = [...(this.notes.get(owner) ?? []), ...(owner === undefined ? [] : (this.notes.get(undefined) ?? []))];
    this.notes.delete(owner);
    this.notes.delete(undefined);
    return out;
  }

  /** The URL a parked page will load again, or undefined when it is not parked. */
  parkedUrl(page: Page): string | undefined {
    return this.pages.get(page)?.parkedUrl;
  }

  /**
   * Before a stock tool runs: when the page it is about to use is parked, load its URL again.
   * That page is the tab `browser_tabs` is about to select, else the current tab.
   */
  async prepare(name: string, args: Record<string, unknown>, view: TabView = this.options): Promise<void> {
    if (name === "browser_tabs") {
      if (args.action !== "select" || typeof args.index !== "number") return;
      const page = view.tabs()[args.index];
      if (page) await this.restore(page);
      return;
    }
    const current = view.current();
    if (!current) return;
    if (name === "browser_navigate") {
      // The call replaces the page anyway.
      const state = this.pages.get(current);
      if (state) state.parkedUrl = undefined;
      return;
    }
    await this.restore(current);
  }

  /** Marks parked tabs in a tab list of a tool result (`- 2: [](about:blank)`). */
  annotateTabs(text: string, view: TabView = this.options): string {
    if (!text.includes("](about:blank)")) return text;
    const tabs = view.tabs();
    return text.replace(/^(- (\d+):.*\]\(about:blank\))$/gm, (line, _all, index: string) => {
      const page = tabs[Number(index)];
      const url = page ? this.parkedUrl(page) : undefined;
      return url ? `${line} (parked, was ${shortUrl(url)}: selecting it loads that page again)` : line;
    });
  }

  /** Parks and closes pages that went unused too long. Never while a tool call runs. */
  async sweep(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    this.sweeping = this.sweepOnce().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async sweepOnce(): Promise<void> {
    const { parkMs, closeMs } = this.policy;
    const kept = this.protectedPages();
    for (const [page, state] of [...this.pages]) {
      if (this.holding()) return;
      if (kept.includes(page) || page.isClosed() || state.moving) continue;
      const unused = this.now() - state.lastUsed;
      if (closeMs > 0 && unused >= closeMs && this.openPages().length > 1) {
        const url = state.parkedUrl ?? page.url();
        const owner = this.options.owner?.(page);
        await page.close().catch(() => {});
        this.note(`closed a tab unused for ${minutes(unused)} (${shortUrl(url)})`, owner);
        continue;
      }
      if (parkMs > 0 && unused >= parkMs && state.parkedUrl === undefined) await this.park(page, state, unused);
    }
  }

  private openPages(): Page[] {
    return [...this.pages.keys()].filter((p) => !p.isClosed());
  }

  private protectedPages(): Page[] {
    if (this.options.protected) return this.options.protected();
    const current = this.options.current();
    return current ? [current] : [];
  }

  private track(page: Page): PageState {
    let state = this.pages.get(page);
    if (state) return state;
    const created: PageState = { lastUsed: this.now() };
    state = created;
    this.pages.set(page, created);
    page.once("close", () => {
      this.pages.delete(page);
      this.changed();
    });
    page.on("framenavigated", (frame: Frame) => {
      if (created.moving || frame !== page.mainFrame()) return;
      // Navigated by someone else (the agent through a stock tool, or a person): in use again.
      created.lastUsed = this.now();
      created.parkedUrl = undefined;
      this.navigatedAt = created.lastUsed;
      this.navigationChanged();
    });
    this.changed();
    return created;
  }

  /** A page Chrome just opened. */
  private async adopt(page: Page): Promise<void> {
    const now = this.now();
    const inCall = this.calls > 0 || now - this.lastCallEnd < POPUP_GRACE_MS;
    if (this.options.ownedOnly) {
      // Read when the page opened: a pause that starts while the opener is looked up changes nothing.
      if (!inCall || this.pauses > 0) return;
      const opener = await page.opener().catch(() => null);
      // A tab without an opener is the agent's only when its call created it (`ownCreated`).
      if (!opener || !this.pages.has(opener) || page.isClosed() || this.pages.has(page)) return;
      this.own(page);
      if (this.holding()) this.opened.add(page);
      else await this.enforceCap(page);
      return;
    }
    this.track(page);
    const asked = inCall || this.pauses > 0 || now - this.lastPauseEnd < POPUP_GRACE_MS;
    if (this.options.adopt) await this.options.adopt(page);
    if (this.policy.popups === "close" && !asked) {
      const opener = await page.opener().catch(() => null);
      if (opener) {
        await page.close().catch(() => {});
        this.note(`closed a popup that ${shortUrl(opener.url())} opened while no tool call was running`);
        return;
      }
    }
    // While a call runs or the person has the browser, the cap waits for the next call's end.
    if (this.holding()) this.opened.add(page);
    else await this.enforceCap(page);
  }

  /** A call runs or a pause is held: no page is closed under it. */
  private holding(): boolean {
    return this.calls > 0 || this.pauses > 0;
  }

  private async enforceCap(added: Page): Promise<void> {
    const { max } = this.policy;
    if (max <= 0) return;
    const owner = this.options.owner?.(added);
    const open = this.openPages().filter((p) => this.options.owner?.(p) === owner);
    const excess = open.length - max;
    if (excess <= 0) return;
    const kept = this.protectedPages();
    const lastUsed = (p: Page) => this.pages.get(p)?.lastUsed ?? 0;
    const victims = open
      .filter((p) => !kept.includes(p) && p !== added)
      .sort((a, b) => lastUsed(a) - lastUsed(b))
      .slice(0, excess);
    for (const page of victims) {
      const url = this.pages.get(page)?.parkedUrl ?? page.url();
      await page.close().catch(() => {});
      this.note(
        `closed the least recently used tab (${shortUrl(url)}): more than ${max} were open; tab numbers changed, list them again before selecting one`,
        owner,
      );
    }
  }

  private async park(page: Page, state: PageState, unused: number): Promise<void> {
    const url = page.url();
    if (!url || url.startsWith("about:")) return;
    state.moving = true;
    try {
      await page.goto("about:blank", { timeout: 5_000 });
      state.parkedUrl = url;
      this.changed();
      this.note(
        `parked a tab unused for ${minutes(unused)} on about:blank (${shortUrl(url)}); using it again loads that page`,
        this.options.owner?.(page),
      );
    } catch {
      /* the page would not leave (a slow unload): try again on the next sweep */
    } finally {
      state.moving = false;
    }
  }

  private async restore(page: Page): Promise<void> {
    const state = this.pages.get(page);
    const url = state?.parkedUrl;
    if (!state || url === undefined || page.isClosed()) return;
    state.moving = true;
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      this.note(`loaded ${shortUrl(url)} again in a tab that was parked`, this.options.owner?.(page));
    } catch (error) {
      this.note(
        `could not load ${shortUrl(url)} again in a parked tab: ${String((error as Error).message ?? error).split("\n")[0]}`,
        this.options.owner?.(page),
      );
    } finally {
      state.moving = false;
      state.parkedUrl = undefined;
      state.lastUsed = this.now();
      this.changed();
    }
  }

  private note(text: string, owner?: string): void {
    const list = this.notes.get(owner) ?? [];
    list.push(text);
    if (list.length > 20) list.splice(0, list.length - 20);
    this.notes.set(owner, list);
  }
}
