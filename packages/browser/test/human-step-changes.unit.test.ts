import { EventEmitter } from "node:events";
import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { type StepReport, type StepView, humanStepWait } from "../src/human-step-overlay.js";
import { type StepParams, runStep } from "../src/human-step.js";
import type { VaultGuard } from "../src/redact.js";
import { serverLine } from "../src/cli/identity.js";
import { changeWaitsSetting } from "../src/step-wait.js";
import { PlainWatch } from "../src/watch.js";

/**
 * Change waits (`--change-waits on`) of a person step, against a page stand-in that answers the
 * banner's reads and waits as the page side does (`human-step-overlay.ts`): the step waits for a
 * change instead of reading every 150 ms, and a change that lands between its read and its wait
 * is never missed (the version counter, page side and host side).
 */

const FOREVER = 60_000;

class FakePage extends EventEmitter {
  version = 0;
  reads = 0;
  visible = false;
  href = "http://127.0.0.1/a";
  /** Called inside the selector check, after the read: where a racing change lands. */
  onCheck: (() => void) | undefined;
  readonly waiters = new Set<() => void>();
  /** Page side waits started, and the most out at once. */
  waitCalls = 0;
  mostOut = 0;
  /** Held page side waits, answered by the test (`held: true`): the version they wait from, and how to answer. */
  held: { since: number; answer: (moved: boolean) => void }[] | undefined;
  private readonly frame = {};

  isClosed() {
    return false;
  }
  url() {
    return this.href;
  }
  mainFrame() {
    return this.frame;
  }
  async bringToFront() {}
  /** A change in the page: the version moves and a wait out wakes. */
  change() {
    this.version++;
    for (const w of [...this.waiters]) w();
  }
  async evaluate(
    _fn: unknown,
    arg: { cmd?: { op: string; view?: StepView }; doc?: string; since?: number; ms?: number },
  ) {
    if (arg.cmd) {
      if (arg.cmd.op === "banner") this.reads++;
      const report: StepReport = {
        doc: "doc-1",
        shown: true,
        done: false,
        clicks: 0,
        fields: 0,
        sensitive: false,
        doneBox: null,
        ...(arg.cmd.view?.wake ? { version: this.version } : {}),
      };
      return report;
    }
    this.waitCalls++;
    const held = this.held;
    if (held) return await new Promise<boolean>((answer) => held.push({ since: arg.since!, answer }));
    if (arg.doc !== "doc-1" || arg.since !== this.version) return true;
    return await new Promise<boolean>((resolve) => {
      const end = (v: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve(v);
      };
      const wake = () => end(true);
      const timer = setTimeout(() => end(false), arg.ms);
      this.waiters.add(wake);
      this.mostOut = Math.max(this.mostOut, this.waiters.size);
    });
  }
  locator() {
    return {
      count: async () => 1,
      first: () => ({
        isVisible: async () => {
          const shown = this.visible;
          const hook = this.onCheck;
          this.onCheck = undefined;
          hook?.();
          return shown;
        },
      }),
    };
  }
}

const params = (o: Partial<StepParams> = {}): StepParams => ({
  instruction: "Sign in yourself.",
  urlChanges: false,
  done: false,
  timeoutMs: FOREVER,
  requireHumanClick: false,
  ...o,
});

function run(page: FakePage, p: StepParams, o: { changes: boolean; pollMs?: number }) {
  const watch = new PlainWatch();
  return runStep(p, {
    page: page as unknown as Page,
    watch,
    guard: { mark() {} } as unknown as VaultGuard,
    window: false,
    json: false,
    currentPage: () => page as unknown as Page,
    drainMs: 0,
    changes: o.changes,
    changeFallbackMs: FOREVER,
    ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}),
  });
}

describe("change waits of a person step", () => {
  it("is off by default, and on with the flag or TURNO_BROWSER_CHANGE_WAITS", () => {
    expect(changeWaitsSetting(undefined, {})).toBe(false);
    expect(changeWaitsSetting(undefined, { TURNO_BROWSER_CHANGE_WAITS: "on" })).toBe(true);
    expect(changeWaitsSetting("off", { TURNO_BROWSER_CHANGE_WAITS: "on" })).toBe(false);
    expect(changeWaitsSetting("on", {})).toBe(true);
  });

  it("shows in a running server's line when it is on", () => {
    const view = {
      v: 1 as const,
      pid: 42,
      startedAt: "2026-12-27T10:00:00Z",
      updatedAt: "2026-12-27T10:00:00Z",
      browsers: [],
      memory: null,
    };
    expect(serverLine({ ...view, on: ["change-waits"] })).toContain(
      "person steps wait for changes (--change-waits on)",
    );
    expect(serverLine(view)).not.toContain("change-waits");
  });

  it("never misses a page change that lands between the read and the wait (100 of 100)", async () => {
    for (let i = 0; i < 100; i++) {
      const page = new FakePage();
      // The selector shows right after the step read the page and before it waits.
      page.onCheck = () => {
        page.visible = true;
        page.change();
      };
      const started = Date.now();
      const out = await run(page, params({ selector: "#late" }), { changes: true });
      expect("error" in out ? out.error : out.ended).toBe("selector");
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it("never misses a navigation that lands between the read and the wait (100 of 100)", async () => {
    for (let i = 0; i < 100; i++) {
      const page = new FakePage();
      page.onCheck = () => {
        page.href = "http://127.0.0.1/b";
        page.emit("framenavigated", page.mainFrame());
      };
      const started = Date.now();
      // The selector never shows: the check only gives the navigation its moment.
      const out = await run(page, params({ urlChanges: true, selector: "#never" }), { changes: true });
      expect("error" in out ? out.error : out.ended).toBe("url-changed");
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it("waits for a change instead of reading the page every 150 ms, and wakes on one", async () => {
    const page = new FakePage();
    const out = run(page, params({ selector: "#late" }), { changes: true });
    await new Promise((r) => setTimeout(r, 600));
    // The first read draws the banner, the next one is the wait's: nothing since.
    expect(page.reads).toBeLessThanOrEqual(3);
    const before = page.reads;
    page.visible = true;
    page.change();
    const done = await out;
    expect("error" in done ? done.error : done.ended).toBe("selector");
    expect(page.reads).toBeGreaterThan(before);
  });

  it("starts one page side wait per version for a burst of URL changes, and each answer ends its own round", async () => {
    const page = new FakePage();
    const out = run(page, params({ selector: "#late" }), { changes: true });
    await new Promise((r) => setTimeout(r, 50));
    // 50 history.pushState changes, spaced between reads, without a DOM change.
    for (let i = 0; i < 50; i++) {
      page.emit("framenavigated", page.mainFrame());
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(page.reads).toBeGreaterThan(40);
    expect(page.waitCalls).toBe(1);
    expect(page.mostOut).toBe(1);
    page.visible = true;
    page.change();
    const done = await out;
    expect("error" in done ? done.error : done.ended).toBe("selector");
    expect(page.waiters.size).toBe(0);
  });

  it("a late answer to an earlier version's wait does not end the wait from the next version", async () => {
    const page = new FakePage();
    page.held = [];
    const out = run(page, params({ selector: "#late" }), { changes: true });
    const settle = () => new Promise((r) => setTimeout(r, 30));
    await settle();
    expect(page.held.map((w) => w.since)).toEqual([0]);
    // The page changed, and a URL change woke the step: it reads version 1 and waits from it.
    page.version = 1;
    page.emit("framenavigated", page.mainFrame());
    await settle();
    expect(page.held.map((w) => w.since)).toEqual([0, 1]);
    const reads = page.reads;
    // The wait from version 0 answers now: the round that waits from version 1 goes on waiting.
    page.held[0]!.answer(true);
    await settle();
    expect(page.reads).toBe(reads);
    // Its own answer ends it.
    page.visible = true;
    page.held[1]!.answer(true);
    const done = await out;
    expect("error" in done ? done.error : done.ended).toBe("selector");
    expect(page.reads).toBe(reads + 2);
  });

  it("page side: 50 waits from one version all end on the next change, none left", async () => {
    const doc = {};
    const changes = { version: 0, waiters: new Set<() => void>() };
    const g = globalThis as unknown as Record<string, unknown>;
    const saved = { window: g.window, document: g.document };
    g.document = doc;
    g.window = { __turnoHumanStep: { banner: { doc, key: "k", changes } } };
    try {
      const waits = Array.from({ length: 50 }, () => humanStepWait({ doc: "k", since: 0, ms: 1_000 }));
      expect(changes.waiters.size).toBe(50);
      changes.version++;
      for (const w of [...changes.waiters]) w();
      expect(await Promise.all(waits)).toEqual(Array(50).fill(true));
      expect(changes.waiters.size).toBe(0);
      // A wait from the old version returns at once.
      expect(await humanStepWait({ doc: "k", since: 0, ms: 1_000 })).toBe(true);
      expect(changes.waiters.size).toBe(0);
    } finally {
      g.window = saved.window;
      g.document = saved.document;
    }
  });

  it("reads every pollMs with the setting off, and draws no version", async () => {
    const page = new FakePage();
    const out = run(page, params({ selector: "#late" }), { changes: false, pollMs: 20 });
    await new Promise((r) => setTimeout(r, 300));
    expect(page.reads).toBeGreaterThan(5);
    page.visible = true;
    const done = await out;
    expect("error" in done ? done.error : done.ended).toBe("selector");
  });
});
