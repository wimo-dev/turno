import { EventEmitter } from "node:events";
import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import type { StepReport, StepView } from "../src/human-step-overlay.js";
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
  private readonly waiters = new Set<() => void>();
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
      this.reads++;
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
