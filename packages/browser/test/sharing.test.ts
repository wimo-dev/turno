import { EventEmitter } from "node:events";
import type { BrowserContext, Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { NO_TAB_YET, type SessionView, TabSharing, viewConfig } from "../src/sharing.js";
import type { BrowserBackendInstance, McpConfig } from "../src/upstream.js";
import type { TabLockPolicy } from "../src/tab-locks.js";

/**
 * How `"sharing": "tabs"` points each session's backend at its own tab, with fake pages and
 * fake upstream contexts that behave like upstream's (every context lists every page; one with
 * no current tab takes the next page that opens). The real Chrome runs are in tab-sharing.test.ts.
 */

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";
const C = "cccccccc-0000-4000-8000-00000000000c";

class FakePage extends EventEmitter {
  closed = false;
  constructor(public address: string) {
    super();
  }
  url(): string {
    return this.address;
  }
  /** The page is its own main frame. */
  mainFrame(): this {
    return this;
  }
  /** A navigation starts: its request goes out, and the address changes once it commits. */
  goto(url: string, commit = true): void {
    this.emit("request", { isNavigationRequest: () => true, frame: () => this });
    if (commit) this.address = url;
  }
  isClosed(): boolean {
    return this.closed;
  }
  async opener(): Promise<null> {
    return null;
  }
  async close(): Promise<void> {
    this.closed = true;
    this.emit("close");
  }
}

/** The browser context: its pages, shared by every fake upstream context. */
class Browser {
  readonly pages: FakePage[] = [];
  readonly contexts: FakeContext[] = [];
  open(url: string): FakePage {
    const page = new FakePage(url);
    this.pages.push(page);
    for (const c of this.contexts) c.added(page);
    page.once("close", () => {
      this.pages.splice(this.pages.indexOf(page), 1);
      for (const c of this.contexts) c.removed(page);
    });
    return page;
  }
}

/** Called as a fake context starts to open a tab. */
let openingTab: (() => void) | undefined;

/** Upstream's `Context`, as far as turno uses it. */
class FakeContext {
  private list: { page: FakePage }[] = [];
  private current: { page: FakePage } | undefined;
  constructor(private readonly browser: Browser) {
    browser.contexts.push(this);
  }
  async ensureBrowserContext(): Promise<void> {
    if (this.list.length) return;
    for (const page of this.browser.pages) this.added(page);
  }
  tabs() {
    return this.list;
  }
  currentTab() {
    return this.current;
  }
  async newTab() {
    openingTab?.();
    const page = this.browser.open("about:blank");
    this.current = this.list.find((t) => t.page === page);
    return this.current!;
  }
  _setCurrentTab(tab: { page: FakePage } | undefined): void {
    this.current = tab;
  }
  added(page: FakePage): void {
    const tab = { page };
    this.list.push(tab);
    this.current ??= tab;
  }
  removed(page: FakePage): void {
    const i = this.list.findIndex((t) => t.page === page);
    if (i === -1) return;
    const [tab] = this.list.splice(i, 1);
    if (this.current === tab) this.current = this.list[Math.min(i, this.list.length - 1)];
  }
}

function fakeView(browser: Browser): SessionView & { disposed: () => boolean; ctx: FakeContext } {
  const ctx = new FakeContext(browser);
  let disposed = false;
  const backend = {
    _context: ctx,
    dispose: async () => {
      disposed = true;
    },
  } as unknown as BrowserBackendInstance;
  return { backend, config: {} as McpConfig, disposed: () => disposed, ctx };
}

function setup(
  policy: TabLockPolicy = { waitMs: 0, releaseMs: 60_000 },
  options: { keepLastTab?: boolean; newPage?: (browser: Browser) => Promise<FakePage> } = {},
) {
  let t = 1_000_000;
  const browser = new Browser();
  browser.open("about:blank");
  const root = fakeView(browser);
  const views: ReturnType<typeof fakeView>[] = [];
  const logged: string[] = [];
  const sharing = new TabSharing({
    context: {
      pages: () => browser.pages,
      newPage: async () => (options.newPage ? options.newPage(browser) : browser.open("about:blank")),
    } as unknown as BrowserContext,
    keepLastTab: options.keepLastTab ?? true,
    root,
    policy,
    now: () => t,
    log: (line) => logged.push(line),
    createView: async () => {
      const v = fakeView(browser);
      views.push(v);
      return v;
    },
  });
  /** One call of `session`, the way the host runs it: begin, view, before, the tool, after, end. */
  const call = async (
    session: string,
    name: string,
    args: Record<string, unknown> = {},
    tool?: (ctx: FakeContext) => void | Promise<void>,
  ) => {
    const id = sharing.locks.begin(session, name);
    const view = (await sharing.view(session)) as ReturnType<typeof fakeView>;
    try {
      const refused = await sharing.before(session, id, name, args, view);
      if (refused) return { refused, view };
      await tool?.(view.ctx);
      return { refused: undefined, view, current: view.ctx.currentTab()?.page };
    } finally {
      sharing.after(session, view);
      sharing.locks.end(session, id);
    }
  };
  return { browser, root, views, sharing, call, logged, advance: (ms: number) => (t += ms) };
}

describe("tab sharing: each session's own tab", () => {
  it("checks why a tab must not open in the same turn as it opens, after the wait before it", async () => {
    // The call ends (`ended`) some microtasks after the wait before the new tab is over: at every
    // depth the tab is refused, or it started to open before the call ended, never after.
    const outcomes = new Set<string>();
    for (let depth = 0; depth < 12; depth++) {
      const s = setup();
      await s.call(A, "browser_navigate");
      let ended = false;
      let endedAtOpen: boolean | undefined;
      openingTab = () => {
        endedAtOpen = ended;
      };
      const id = s.sharing.locks.begin(B, "browser_navigate");
      const view = await s.sharing.view(B);
      const wait = async () => {
        let n = depth;
        const tick = () => (n-- > 0 ? queueMicrotask(tick) : (ended = true));
        queueMicrotask(tick);
      };
      const refused = await s.sharing.before(B, id, "browser_navigate", {}, view, undefined, wait, () =>
        ended ? "ended" : undefined,
      );
      openingTab = undefined;
      s.sharing.locks.end(B, id);
      expect(refused === undefined ? endedAtOpen : undefined, `at depth ${depth}`).not.toBe(true);
      expect(refused === undefined || endedAtOpen === undefined, `at depth ${depth}`).toBe(true);
      outcomes.add(refused ?? "opened");
    }
    expect([...outcomes].sort()).toEqual(["ended", "opened"]);
  });

  it("gives the first session the free tab and the next one a new tab, never the first one's", async () => {
    const s = setup();
    const first = await s.call(A, "browser_navigate");
    expect(first.current).toBe(s.browser.pages[0]);
    // B's backend lists every page, and upstream made A's page its current tab.
    const second = await s.call(B, "browser_navigate");
    expect(second.current).not.toBe(first.current);
    expect(s.browser.pages).toHaveLength(2);
    expect(s.sharing.owner(first.current as unknown as Page)).toBe(A);
    expect(s.sharing.owner(second.current as unknown as Page)).toBe(B);
  });

  it("points a session back at its own tab when upstream moved it to another session's", async () => {
    const s = setup();
    const a1 = (await s.call(A, "browser_navigate")).current!;
    const b1 = (await s.call(B, "browser_navigate")).current!;
    const a2 = (await s.call(A, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab())).current!;
    expect(a2).not.toBe(a1);
    // A closes its current tab: upstream moves A's current tab to a neighbour, which may be B's.
    const after = await s.call(A, "browser_tabs", { action: "close" }, async (ctx) => {
      await ctx.currentTab()!.page.close();
    });
    expect(after.view.ctx.currentTab()?.page).toBe(a1);
    expect((await s.call(A, "browser_snapshot")).current).toBe(a1);
    expect((await s.call(B, "browser_snapshot")).current).toBe(b1);
  });

  it("refuses another session's tab by index, and never locks a new tab", async () => {
    const s = setup();
    await s.call(A, "browser_navigate");
    await s.call(B, "browser_navigate");
    const refused = await s.call(B, "browser_tabs", { action: "select", index: 0 });
    expect(refused.refused).toContain("tab 0 (about:blank) is in use by another agent session, session aaaaaaaa");
    const closing = await s.call(B, "browser_tabs", { action: "close", index: 0 });
    expect(closing.refused).toContain("is in use by another agent session");
    const fresh = await s.call(B, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab());
    expect(fresh.refused).toBeUndefined();
    expect(s.sharing.owner(fresh.current as unknown as Page)).toBe(B);
  });

  it("stops counting a working tab once another session holds it", async () => {
    const s = setup();
    const page = (await s.call(A, "browser_navigate")).current as unknown as Page;
    expect(s.sharing.hasTab(A)).toBe(true);
    s.advance(61_000);
    expect(s.sharing.locks.claim(B, page)).toBe(true);
    expect(s.sharing.hasTab(A)).toBe(false);
    expect(s.sharing.hasTab(B)).toBe(true);
  });

  it("waits for the idle session's recordings to finish before opening its next view", async () => {
    const s = setup();
    const first = await s.call(A, "browser_navigate");
    let begin = () => {};
    let finish = () => {};
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    first.view.backend.dispose = async () => {
      begin();
      await gate;
    };
    s.advance(61_000);
    const pruning = s.call(B, "browser_navigate");
    await started;
    const next = s.sharing.view(A);
    expect(s.views).toHaveLength(2);
    finish();
    await pruning;
    expect(await next).not.toBe(first.view);
  });

  it("frees a session's tabs and drops its backend when it ends; a lapsed session's backend goes too", async () => {
    const s = setup();
    const a = (await s.call(A, "browser_navigate")).current!;
    await s.call(B, "browser_navigate");
    await s.sharing.endSession(A);
    expect(s.views[0]!.disposed()).toBe(true);
    expect(s.sharing.owner(a as unknown as Page)).toBeUndefined();
    expect((await s.call(B, "browser_tabs", { action: "select", index: 0 })).refused).toBeUndefined();
    // B goes quiet past releaseMs; A's next call prunes B's backend.
    s.advance(61_000);
    await s.call(A, "browser_navigate");
    expect(s.views[1]!.disposed()).toBe(true);
    expect(s.root.disposed()).toBe(false);
  });

  it("with ended \"close\", closes a session's tabs only after the other sessions' calls under way end", async () => {
    const s = setup({ waitMs: 5_000, releaseMs: 60_000, ended: "close" });
    const a = (await s.call(A, "browser_navigate")).current!;
    let finish = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const b = s.call(B, "browser_tabs", { action: "list" }, () => gate);
    // B's call is under way when A ends: A's tab stays open until it ends.
    await new Promise((r) => setTimeout(r, 10));
    const ended = s.sharing.endSession(A);
    await new Promise((r) => setTimeout(r, 10));
    expect(a.isClosed()).toBe(false);
    finish();
    await b;
    await ended;
    expect(a.isClosed()).toBe(true);
  });

  it('with ended "close", a close that never ends holds other calls only up to the lock wait, and a cancelled call stops waiting', async () => {
    const s = setup({ waitMs: 100, releaseMs: 60_000, ended: "close" });
    const a = (await s.call(A, "browser_navigate")).current!;
    a.close = () => new Promise<void>(() => {});
    const ended = s.sharing.endSession(A);
    const view = await s.sharing.view(B);
    const abort = new AbortController();
    const cancelled = s.sharing.before(
      B,
      s.sharing.locks.nextCall,
      "browser_tabs",
      { action: "list" },
      view,
      abort.signal,
    );
    abort.abort();
    expect(await cancelled).toContain("cancelled while it waited for the tabs of an ended agent session to close");
    const started = Date.now();
    expect((await s.call(B, "browser_tabs", { action: "list" })).refused).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    await ended;
    expect(s.logged).toEqual([expect.stringContaining("took over 100 ms; other calls no longer wait for it")]);
  });

  it('with ended "close", two sessions ending with calls under way do not wait for each other', async () => {
    const s = setup({ waitMs: 5_000, releaseMs: 60_000, ended: "close" });
    const a = (await s.call(A, "browser_navigate")).current!;
    const b = (await s.call(B, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab())).current!;
    const hung = new Promise<void>(() => {});
    void s.call(A, "browser_navigate", {}, () => hung);
    void s.call(B, "browser_navigate", {}, () => hung);
    await new Promise((r) => setTimeout(r, 10));
    const started = Date.now();
    await Promise.all([s.sharing.endSession(A), s.sharing.endSession(B)]);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect([a.isClosed(), b.isClosed()]).toEqual([true, true]);
    expect((await s.call(C, "browser_tabs", { action: "list" })).refused).toBeUndefined();
    expect(s.logged).toEqual([]);
  });

  it('with ended "close", closes the tabs once another session\'s call has run past the lock wait, and says so', async () => {
    const s = setup({ waitMs: 100, releaseMs: 60_000, ended: "close" });
    const a = (await s.call(A, "browser_navigate")).current!;
    void s.call(B, "browser_navigate", {}, () => new Promise<void>(() => {}));
    await new Promise((r) => setTimeout(r, 10));
    await s.sharing.endSession(A);
    expect(a.isClosed()).toBe(true);
    expect(s.logged).toEqual([
      expect.stringContaining("calls of other sessions were under way; they were still running after 100 ms"),
    ]);
  });

  it('with ended "close", the steps of a call still running once the wait for it is over wait for the close', async () => {
    // The close waits up to 500 ms for B's batch, then up to 500 ms more for the tabs to close: a
    // step asked at 550 ms meets the close, and at 570 ms it still waits, 430 ms before the close
    // stops waiting on its own.
    const s = setup({ waitMs: 500, releaseMs: 60_000, ended: "close" });
    const a = (await s.call(A, "browser_navigate")).current!;
    const view = await s.sharing.view(B);
    let release = () => {};
    const closing = new Promise<void>((resolve) => {
      release = resolve;
    });
    a.close = async () => {
      await closing;
      a.closed = true;
    };
    // B's batch began before A ended: while the close waits for it, its steps go on.
    const batch = s.sharing.locks.begin(B, "browser_batch");
    const ended = s.sharing.endSession(A);
    expect(await s.sharing.before(B, batch, "browser_snapshot", {}, view)).toBeUndefined();
    s.sharing.after(B, view);
    // Past the wait, the close begins: a step now waits for it.
    await new Promise((r) => setTimeout(r, 550));
    let stepDone = false;
    const step = s.sharing.before(B, batch, "browser_snapshot", {}, view).then(() => {
      stepDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(stepDone).toBe(false);
    release();
    await step;
    await ended;
    s.sharing.after(B, view);
    s.sharing.locks.end(B, batch);
    expect(a.isClosed()).toBe(true);
  });

  it('with ended "close", says once that tabs could not close', async () => {
    const s = setup({ waitMs: 5_000, releaseMs: 60_000, ended: "close" });
    const a1 = (await s.call(A, "browser_navigate")).current!;
    const a2 = (await s.call(A, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab())).current!;
    for (const p of [a1, a2]) p.close = async () => Promise.reject(new Error("Target closed"));
    await s.sharing.endSession(A);
    expect(s.logged).toEqual(["could not close 2 tabs of session aaaaaaaa after it ended: Target closed"]);
  });

  it('closes the tabs an ended session opened itself that never started loading a page, with ended "keep" too', async () => {
    const s = setup();
    const goto = (url: string) => (ctx: FakeContext) => ctx.currentTab()!.page.goto(url);
    const first = (await s.call(A, "browser_navigate", {}, goto("https://a.example/"))).current!;
    const blank = (await s.call(A, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab())).current!;
    const parked = (await s.call(A, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab())).current!;
    parked.goto("https://a2.example/");
    // The tab governor parked it on about:blank: it loaded a page before, so it stays.
    parked.goto("about:blank");
    // A navigation under way, not committed yet: the tab stays and its page loads.
    const loading = (await s.call(A, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab())).current!;
    loading.goto("https://a3.example/", false);
    const theirs = (await s.call(B, "browser_navigate")).current!;
    const person = s.browser.open("about:blank");
    await s.sharing.endSession(A);
    expect(blank.isClosed()).toBe(true);
    expect([first, parked, loading, theirs, person].map((p) => p.isClosed())).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    // Code ran in it, so it can hold what the code wrote without navigating: it stays.
    const code = setup();
    await code.call(B, "browser_navigate"); // so A's first call opens a tab of its own
    const set = (await code.call(A, "browser_run_code_unsafe", { code: "async (page) => page.setContent('x')" }))
      .current!;
    const wrote = (await code.call(A, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab())).current!;
    await code.call(A, "browser_evaluate", { function: "() => document.write('x')" });
    const unused = (await code.call(A, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab())).current!;
    await code.sharing.endSession(A);
    expect([set, wrote, unused].map((p) => p.isClosed())).toEqual([false, false, true]);
    // The browser's last tab stays open, blank or not.
    const only = setup();
    const last = (await only.call(A, "browser_snapshot")).current!;
    await only.sharing.endSession(A);
    expect(last.isClosed()).toBe(false);
  });

  it("refuses a first browser_evaluate when the session has no tab, opening none", async () => {
    const s = setup();
    await s.call(B, "browser_navigate");
    expect((await s.call(A, "browser_evaluate", { function: "() => 1" })).refused).toBe(
      `browser_evaluate: ${NO_TAB_YET}`,
    );
    expect(s.browser.pages).toHaveLength(1);
    // Code run with the page can navigate it itself: it gets a tab.
    expect((await s.call(A, "browser_run_code_unsafe", { code: "async (page) => 1" })).refused).toBeUndefined();
    expect(s.browser.pages).toHaveLength(2);
    expect((await s.call(A, "browser_evaluate", { function: "() => 1" })).refused).toBeUndefined();
  });

  it("marks the tabs other sessions hold in a tab list", async () => {
    const s = setup();
    await s.call(A, "browser_navigate");
    const b = await s.call(B, "browser_navigate");
    const text = "### Result\n- 0: [](about:blank)\n- 1: (current) [](about:blank)";
    expect(s.sharing.annotate(text, B, b.view)).toBe(
      "### Result\n- 0: [](about:blank) (in use by session aaaaaaaa)\n- 1: (current) [](about:blank)",
    );
  });

  it("closes only the calling session's tabs on browser_close", async () => {
    const s = setup();
    await s.call(A, "browser_navigate");
    await s.call(A, "browser_tabs", { action: "new" }, (ctx) => void ctx.newTab());
    const b = (await s.call(B, "browser_navigate")).current!;
    const result = await s.sharing.close(A);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Closed 2 tabs of this session") });
    expect(s.browser.pages).toEqual([b]);
  });
});

describe("tab sharing: browser_close of the browser's last tabs", () => {
  it("keeps a blank tab that is nobody's, and the session's next call starts in it", async () => {
    const s = setup();
    const first = (await s.call(A, "browser_navigate", {}, (ctx) => ctx.currentTab()?.page.goto("http://a/"))).current!;
    const result = await s.sharing.close(A);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Closed 1 tab of this session") });
    expect(s.browser.pages).toHaveLength(1);
    const kept = s.browser.pages[0]!;
    expect(kept).not.toBe(first);
    expect(kept.url()).toBe("about:blank");
    expect(s.sharing.tabInfo(kept as unknown as Page)).toEqual({ session: null, held: false, usedAt: null });
    expect(s.sharing.owner(kept as unknown as Page)).toBeUndefined();
    const again = await s.call(A, "browser_navigate");
    expect(again.current).toBe(kept);
    expect(s.browser.pages).toEqual([kept]);
  });

  it("opens no tab when another tab stays open", async () => {
    const s = setup();
    await s.call(A, "browser_navigate");
    const b = (await s.call(B, "browser_navigate")).current!;
    await s.sharing.close(A);
    expect(s.browser.pages).toEqual([b]);
  });

  it("leaves no tab without a window, and the next call opens one", async () => {
    const s = setup(undefined, { keepLastTab: false });
    const first = (await s.call(A, "browser_navigate")).current!;
    await s.sharing.close(A);
    expect(s.browser.pages).toEqual([]);
    const again = (await s.call(A, "browser_navigate")).current!;
    expect(again).not.toBe(first);
    expect(s.browser.pages).toEqual([again]);
  });

  it("lets go of the session's tabs when the blank tab cannot open", async () => {
    const s = setup(undefined, {
      newPage: () => {
        throw new Error("no new tab");
      },
    });
    const a = (await s.call(A, "browser_navigate")).current!;
    await s.sharing.close(A);
    expect(s.logged).toContain("could not open a blank tab to keep the browser open: no new tab");
    expect(a.isClosed()).toBe(true);
    expect(s.sharing.locks.heldBy(A)).toEqual([]);
    expect(s.sharing.owner(a as unknown as Page)).toBeUndefined();
  });

  it("never gives a session waiting for the closing session's tab a tab that then closes", async () => {
    let opened: (() => void) | undefined;
    const s = setup(
      { waitMs: 60_000, releaseMs: 60_000 },
      {
        newPage: (browser) =>
          new Promise((resolve) => {
            opened = () => resolve(browser.open("about:blank"));
          }),
      },
    );
    const a = (await s.call(A, "browser_navigate")).current!;
    // B selects A's tab by number and waits for A to let go of it.
    const id = s.sharing.locks.begin(B, "browser_tabs");
    const view = await s.sharing.view(B);
    let answered = false;
    const waiting = s.sharing.before(B, id, "browser_tabs", { action: "select", index: 0 }, view).finally(() => {
      answered = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(answered).toBe(false);
    // A closes it: the blank tab that keeps the browser open is still opening.
    const closing = s.sharing.close(A);
    while (!opened) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(answered).toBe(false);
    expect(s.sharing.owner(a as unknown as Page)).toBe(A);
    opened();
    await closing;
    const refused = await waiting;
    s.sharing.locks.end(B, id);
    expect(a.isClosed()).toBe(true);
    expect(refused).toContain("was closed while this call waited for it");
    expect(s.sharing.locks.heldBy(B)).toEqual([]);
  });
});

describe("viewConfig", () => {
  it("leaves out what the root backend already installed on the browser context", () => {
    const config = {
      browser: { browserName: "chromium", launchOptions: {}, initScript: ["a.js"], initPage: ["p.js"] },
      network: { allowedOrigins: ["example.com"], blockedOrigins: ["ads.example"] },
      timeouts: { idle: 1 },
      snapshot: { mode: "full" },
      server: {},
    } as unknown as McpConfig;
    const view = viewConfig(config) as McpConfig & { network?: unknown; browser: Record<string, unknown> };
    expect(view.browser).not.toHaveProperty("initScript");
    expect(view.browser).not.toHaveProperty("initPage");
    expect(view.network).toEqual({});
    expect(view.snapshot).not.toBe(config.snapshot);
    expect(view.snapshot).toEqual({ mode: "full" });
  });
});
