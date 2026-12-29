import type { Locator, Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  HUMANIZED_TOOLS,
  type HumanInputOptions,
  HumanInput,
  adaptiveSites,
  budgetWatched,
  callHumanizeLevel,
  humanizeTools,
  withHumanizeLevel,
} from "../src/human-input.js";
import type { FieldHints, HumanizeLevel } from "../src/humanize.js";
import { recordChallenge, reputationPath } from "../src/reputation.js";
import { vaultPath } from "../src/vault.js";
import type { UpstreamTool } from "../src/upstream.js";
import { sandbox } from "./helpers/sandbox.js";

/**
 * The playing half of human-like input, on fake pages: what reaches page.mouse, page.keyboard
 * and the locator for each level, with a fake clock so the waits cost nothing.
 */

type Call = [string, ...unknown[]];

class FakePage {
  log: Call[] = [];
  href = "https://example.com/";
  mouse = {
    move: async (x: number, y: number) => void this.log.push(["move", x, y]),
    click: async (x: number, y: number, o?: unknown) => void this.log.push(["mouse.click", x, y, o]),
    wheel: async (dx: number, dy: number) => void this.log.push(["wheel", dx, dy]),
    down: async () => void this.log.push(["down"]),
    up: async () => void this.log.push(["up"]),
  };
  keyboard = {
    press: async (key: string, o?: { delay?: number }) => void this.log.push(["press", key, o?.delay]),
    insertText: async (text: string) => void this.log.push(["insertText", text]),
    type: async (text: string) => void this.log.push(["type", text]),
  };
  /** The field that holds the focus in the main frame (`frame.locator(":focus")`). */
  focused?: FakeLocator;
  /** A field that takes the main frame's focus only after the first look for it has timed out. */
  focusLater?: FakeLocator;
  /** Other frames, by URL, with the field that holds the focus in each. */
  subframes: { href: string; focused?: FakeLocator }[] = [];
  private static frame(href: () => string, focused: () => FakeLocator | undefined) {
    return {
      url: href,
      locator: (_selector: string) => ({
        first: () => {
          const f = focused();
          if (!f) throw new Error("no focused field");
          return f;
        },
      }),
    };
  }
  mainFrame() {
    return FakePage.frame(
      () => this.href,
      () => {
        if (this.focused || !this.focusLater) return this.focused;
        // The first look times out; the field takes the focus just after it.
        [this.focused, this.focusLater] = [this.focusLater, undefined];
        return undefined;
      },
    );
  }
  frames() {
    return [
      this.mainFrame(),
      ...this.subframes.map((f) =>
        FakePage.frame(
          () => f.href,
          () => f.focused,
        ),
      ),
    ];
  }
  url() {
    return this.href;
  }
  /** The window's size; null as on a page with no fixed viewport, which is read with `evaluate`. */
  size: { width: number; height: number } | null = { width: 1000, height: 800 };
  /** The queries with no box read: the window's size, `evaluate`, `count`, `scrollIntoViewIfNeeded`, each with the clock it ran at. */
  queries: [string, number][] = [];
  /** How long each of those queries takes on the test's clock. */
  queryTakes = 0;
  now: () => number = () => 0;
  tick: (ms: number) => void = () => {};
  query(name: string) {
    this.queries.push([name, this.now()]);
    this.tick(this.queryTakes);
  }
  viewportSize() {
    this.query("viewportSize");
    return this.size;
  }
  async evaluate() {
    this.query("evaluate");
    return { width: 1000, height: 800 };
  }
  moves() {
    return this.log.filter((c) => c[0] === "move").map((c) => ({ x: c[1] as number, y: c[2] as number }));
  }
}

interface FieldState {
  text: boolean;
  focused: boolean;
  empty: boolean;
  hints?: FieldHints;
  frame?: string;
}

class FakeLocator {
  calls: Call[] = [];
  box: { x: number; y: number; width: number; height: number } | null = { x: 400, y: 300, width: 120, height: 40 };
  field: FieldState = { text: true, focused: false, empty: true };
  failBox = false;
  /** Not on the page (yet): `count()` is 0. */
  absent = false;
  /** How long reading the box takes on the test's clock (`tick`); past the read's timeout it fails. */
  boxTakes = 0;
  tick: (ms: number) => void = () => {};
  /** The page swaps this field for `replacement` when it is clicked, and moves the focus there. */
  replacement?: FakeLocator;
  /** The page swaps the field while it is read after the click, so that read times out. */
  swapDuringRead = false;
  private clicked = false;
  /** The replacement takes the focus only after the first look for it, as a page that swaps late. */
  focusLate = false;
  /** The frame the replacement takes the focus in; the main frame without it. */
  replaceIn?: { focused?: FakeLocator };
  /** A focus handler that keeps the page busy: the element stays, but reading it times out after the click. */
  slowAfterClick = false;
  /** The page is busy before the click lands: the click times out without a press, and so does reading the field. */
  clickTimesOut = false;
  /** The press lands and the page swaps the field, but the click call still throws (the element went away under it). */
  clickThrowsAfterSwap = false;
  private gone = false;
  private busy = false;
  constructor(private readonly page: FakePage) {}
  async boundingBox(o?: { timeout?: number }) {
    if (this.failBox) throw new Error("Timeout 1000ms exceeded");
    if (o?.timeout !== undefined && this.boxTakes > o.timeout) {
      this.tick(o.timeout);
      throw new Error(`Timeout ${o.timeout}ms exceeded`);
    }
    this.tick(this.boxTakes);
    return this.box;
  }
  async scrollIntoViewIfNeeded() {
    this.page.query("scrollIntoViewIfNeeded");
  }
  async count() {
    this.page.query("count");
    return this.gone || this.absent ? 0 : 1;
  }
  async evaluate(fn: (el: unknown) => unknown) {
    if (this.swapDuringRead && this.clicked && this.replacement && !this.gone) {
      this.swap();
      throw new Error("Timeout 3000ms exceeded");
    }
    if (this.gone || this.busy) throw new Error("Timeout 3000ms exceeded");
    if (fn.name === "fieldState") return this.field;
    throw new Error(`unexpected evaluate ${fn.name}`);
  }
  async click(o?: unknown) {
    this.calls.push(["click", o]);
    this.page.log.push(["locator.click"]);
    if (this.clickTimesOut) {
      this.busy = true;
      throw new Error("Timeout 3000ms exceeded");
    }
    this.clicked = true;
    if (this.replacement) {
      if (this.swapDuringRead) return;
      this.swap();
      if (this.clickThrowsAfterSwap) throw new Error("Element is not attached to the DOM");
    } else {
      this.field = { ...this.field, focused: true };
      this.busy = this.slowAfterClick;
    }
  }
  private swap() {
    const next = this.replacement!;
    this.gone = true;
    next.field = { ...next.field, focused: true };
    if (this.replaceIn) this.replaceIn.focused = next;
    else if (this.focusLate) this.page.focusLater = next;
    else this.page.focused = next;
  }
  async dblclick(o?: unknown) {
    this.calls.push(["dblclick", o]);
  }
  async hover(o?: unknown) {
    this.calls.push(["hover", o]);
  }
  async fill(v: string, o?: unknown) {
    this.calls.push(["fill", v, o]);
  }
  async pressSequentially(v: string, o?: unknown) {
    this.calls.push(["pressSequentially", v, o]);
  }
  async press(k: string, o?: unknown) {
    this.calls.push(["press", k, o]);
  }
  async setChecked(c: boolean, o?: unknown) {
    this.calls.push(["setChecked", c, o]);
  }
  async selectOption(v: unknown, o?: unknown) {
    this.calls.push(["selectOption", v, o]);
    return [];
  }
  async dragTo(t: unknown, o?: unknown) {
    this.calls.push(["dragTo", t, o]);
  }
}

/** Upstream's tab, with a private field like the real class, so a wrong `this` would throw. */
class FakeTab {
  #completions = 0;
  constructor(
    readonly page: FakePage,
    readonly locators: FakeLocator[],
  ) {}
  async targetLocator(_params: unknown) {
    return { locator: this.locators[0], selector: "#target", resolved: "locator('#target')" };
  }
  async targetLocators(params: unknown[]) {
    return params.map((_, i) => ({ locator: this.locators[i], selector: `#t${i}`, resolved: "" }));
  }
  async waitForCompletion(cb: () => Promise<void>) {
    this.#completions++;
    return await cb();
  }
  get completions() {
    return this.#completions;
  }
}

function setup(level: HumanizeLevel, seed = 1, options: HumanInputOptions = {}) {
  let t = 0;
  const sleeps: number[] = [];
  const page = new FakePage();
  const locator = new FakeLocator(page);
  locator.tick = (ms) => {
    t += ms;
  };
  page.tick = locator.tick;
  page.now = () => t;
  const input = new HumanInput(
    { level, seed },
    {
      ...options,
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    },
  );
  const wrapped = input.wrapLocator(locator as unknown as Locator, page as unknown as Page);
  return { page, locator, input, wrapped, sleeps, elapsed: () => t };
}

const inside = (p: { x: number; y: number }, b: { x: number; y: number; width: number; height: number }) =>
  p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;

describe("humanizeTools", () => {
  it("wraps only the input tools, keeps every schema object, and runs upstream's handler on a humanized tab", async () => {
    const page = new FakePage();
    const locator = new FakeLocator(page);
    const tab = new FakeTab(page, [locator]);
    const clickHandle = async (context: { ensureTab(): Promise<FakeTab> }, params: unknown) => {
      const t = await context.ensureTab();
      const { locator: l } = await t.targetLocator(params);
      await t.waitForCompletion(async () => await l!.click({ timeout: 5000 }));
    };
    const snapshotHandle = async () => {};
    const tools = [
      { capability: "core", schema: { name: "browser_click" }, handle: clickHandle },
      { capability: "core", schema: { name: "browser_snapshot" }, handle: snapshotHandle },
    ] as unknown as UpstreamTool[];
    let t = 0;
    const input = new HumanInput({ level: "light", seed: 3 }, { now: () => t, sleep: async (ms) => void (t += ms) });
    const out = humanizeTools(tools, input);
    expect(out[1]).toBe(tools[0 + 1]);
    expect(out[0]).not.toBe(tools[0]);
    expect(out[0]!.schema).toBe(tools[0]!.schema);
    const context = { ensureTab: async () => tab, other: () => "kept" };
    await (out[0] as unknown as { handle: (c: object, p: unknown) => Promise<void> }).handle(context, {
      target: "e1",
    });
    expect(tab.completions).toBe(1);
    expect(page.moves().length).toBeGreaterThan(5);
    const [, options] = locator.calls[0] as [string, { timeout: number; position: object; delay: number }];
    // The pointer path and the pause before the press come out of the call's own 5 s.
    expect(options.timeout).toBeLessThan(5000);
    expect(options.timeout).toBeGreaterThan(4000);
    expect(options.position).toBeDefined();
    expect(options.delay).toBeGreaterThanOrEqual(40);
  });

  it("covers the stock input tools, and nothing that only reads", () => {
    for (const name of ["browser_click", "browser_hover", "browser_type", "browser_drag", "browser_mouse_wheel"])
      expect(HUMANIZED_TOOLS.has(name)).toBe(true);
    for (const name of ["browser_snapshot", "browser_navigate", "browser_evaluate"])
      expect(HUMANIZED_TOOLS.has(name)).toBe(false);
  });
});

describe("a humanized click", () => {
  it("travels to a point inside the target, then clicks there with the button held", async () => {
    const { page, locator, wrapped } = setup("light");
    await wrapped.click({ timeout: 5000 });
    const moves = page.moves();
    expect(moves.length).toBeGreaterThan(5);
    const last = moves.at(-1)!;
    expect(inside(last, locator.box!)).toBe(true);
    const [, options] = locator.calls[0] as [string, { position: { x: number; y: number }; delay: number }];
    expect(options.position.x).toBeCloseTo(last.x - locator.box!.x, 6);
    expect(options.position.y).toBeCloseTo(last.y - locator.box!.y, 6);
    expect(options.delay).toBeGreaterThanOrEqual(40);
    expect(options.delay).toBeLessThanOrEqual(90);
    expect(page.log.at(-1)).toEqual(["locator.click"]);
  });

  it("starts the next move where the pointer was, on the same page", async () => {
    const { page, locator, wrapped, input } = setup("light");
    await wrapped.click();
    const end = input.pointerOf(page as unknown as Page)!;
    const before = page.moves().length;
    locator.box = { x: 50, y: 60, width: 80, height: 30 };
    await wrapped.click();
    const first = page.moves()[before]!;
    expect(Math.hypot(first.x - end.x, first.y - end.y)).toBeLessThan(60);
    expect(inside(page.moves().at(-1)!, locator.box)).toBe(true);
  });

  it("falls back to Playwright's own click when the element cannot be aimed at", async () => {
    const { page, locator, wrapped } = setup("full");
    locator.failBox = true;
    await wrapped.click({ timeout: 5000 });
    expect(locator.calls).toEqual([["click", { timeout: 5000 }]]);
    expect(page.moves()).toEqual([]);
  });

  it("waits for a slow box and still clicks off center, within the call's timeout", async () => {
    const s = setup("off");
    s.locator.boxTakes = 300; // slower than a busy browser's answer once was allowed to be
    await s.wrapped.click({ timeout: 1000 });
    const [name, o] = s.locator.calls[0] as [string, { position?: unknown; timeout: number }];
    expect(name).toBe("click");
    expect(o.position).toBeDefined();
    expect(o.timeout).toBe(700); // one deadline: the box read took 300 of the 1000 ms
    // At full, bringing the target into view reads its box too, within the same deadline.
    const full = setup("full");
    full.locator.boxTakes = 1500;
    await full.wrapped.click({ timeout: 1000 });
    expect(full.elapsed()).toBeLessThanOrEqual(1000);
    // The reads stop at what the action keeps (half of a 1 s call): Playwright's click still gets it.
    expect(full.locator.calls.at(-1)).toEqual(["click", { timeout: 500 }]);
    // An element not on the page yet goes to Playwright's own click, which waits for it.
    const absent = setup("off");
    absent.locator.absent = true;
    await absent.wrapped.click({ timeout: 1000 });
    expect(absent.locator.calls).toEqual([["click", { timeout: 1000 }]]);
  });

  it("leaves the click itself time to press, however long the way to the target took", async () => {
    // A busy machine: each read of the box takes 1.9 s of the call's 5 s, before the pointer's path.
    const slow = setup("full");
    slow.locator.boxTakes = 1_900;
    await slow.wrapped.click({ timeout: 5_000 });
    const [name, o] = slow.locator.calls.at(-1) as [string, { timeout: number; position?: unknown }];
    expect([name, o.position !== undefined]).toEqual(["click", true]);
    // The click keeps its 1 s and the call its 5 s: the path is cut short, straight to the target.
    expect(o.timeout).toBeGreaterThanOrEqual(1_000);
    expect(slow.elapsed() + o.timeout).toBeLessThanOrEqual(5_000);
    expect(slow.page.moves().length).toBe(1);
    const quick = setup("full");
    await quick.wrapped.click({ timeout: 5_000 });
    expect(quick.page.moves().length).toBeGreaterThan(5);
  });

  it("fits the reading pause, the path and the pause before the press in a short timeout, with half of it for the click", async () => {
    // 400 ms: a full click's reading pause alone can take 800 ms.
    for (let seed = 1; seed <= 20; seed++) {
      const s = setup("full", seed);
      await s.wrapped.click({ timeout: 400 });
      const [, o] = s.locator.calls.at(-1) as [string, { timeout: number }];
      expect([seed, s.elapsed() + o.timeout <= 400, o.timeout >= 200]).toEqual([seed, true, true]);
    }
  });

  it("leaves a 1 ms click to Playwright at once, with no query, read, pause or path", async () => {
    const cases = [
      ["full", { width: 1000, height: 800 }],
      ["full", null],
      ["off", { width: 1000, height: 800 }],
    ] as const;
    const got: unknown[] = [];
    for (const [level, size] of cases) {
      const s = setup(level);
      s.page.size = size;
      // Each query takes 50 ms here: one asked before the click would show in the time taken too.
      s.page.queryTakes = 50;
      await s.wrapped.click({ timeout: 1 });
      got.push([level, size, s.locator.calls, s.page.queries, s.page.moves(), s.sleeps, s.elapsed()]);
    }
    expect(got).toEqual(cases.map(([level, size]) => [level, size, [["click", { timeout: 1 }]], [], [], [], 0]));
  });

  it("leaves the element to Playwright once the wheel took what came before the click's half", async () => {
    // The pointer is on the page already; the target is far below the view, so the wheel goes first.
    const s = setup("full");
    await s.wrapped.click();
    s.locator.box = { x: 400, y: 2_400, width: 120, height: 40 };
    s.locator.boxTakes = 1;
    const t0 = s.elapsed();
    const wheels = s.page.log.length;
    const queries = s.page.queries.length;
    await s.wrapped.click({ timeout: 400 });
    const [, o] = s.locator.calls.at(-1) as [string, { timeout: number; position?: unknown }];
    expect(s.page.log.slice(wheels).some((c) => c[0] === "wheel")).toBe(true);
    // No read, scroll or move after the wheel: the click keeps its 200 ms, and the call fits its 400.
    const scrolls = s.page.queries.slice(queries).filter(([name]) => name === "scrollIntoViewIfNeeded");
    expect([o.timeout >= 200, o.position, scrolls, s.elapsed() - t0 + o.timeout <= 400]).toEqual([
      true,
      undefined,
      [],
      true,
    ]);
  });

  it("at level off, only moves the click off the exact center, with no pause and no pointer path", async () => {
    const { page, locator, wrapped, sleeps } = setup("off");
    await wrapped.click({ timeout: 5_000 });
    await wrapped.fill("abc");
    const [click, fill] = locator.calls;
    expect(fill).toEqual(["fill", "abc", undefined]);
    const { position, ...rest } = click![1] as { position: { x: number; y: number } };
    expect(rest).toEqual({ timeout: 5_000 });
    // Inside the 120x40 box's inner 60 percent, and not its center.
    expect(position.x).toBeGreaterThanOrEqual(24);
    expect(position.x).toBeLessThanOrEqual(96);
    expect(position.y).toBeGreaterThanOrEqual(10);
    expect(position.y).toBeLessThanOrEqual(30);
    expect(position).not.toEqual({ x: 60, y: 20 });
    expect(page.log).toEqual([["locator.click"]]);
    expect(sleeps).toEqual([]);
  });

  it("pauses to read a page the first time it acts on it with full, and not again on the same URL", async () => {
    const { wrapped, sleeps, page } = setup("full");
    await wrapped.click();
    expect(sleeps[0]).toBeGreaterThanOrEqual(250);
    const count = sleeps.length;
    await wrapped.hover();
    expect(sleeps[count]).toBeLessThan(250);
    page.href = "https://example.com/next";
    const again = sleeps.length;
    await wrapped.click();
    expect(sleeps[again]).toBeGreaterThanOrEqual(250);
  });
});

describe("humanized typing", () => {
  it("clicks into an empty field and types each key with a delay", async () => {
    const { page, locator, wrapped, sleeps } = setup("light");
    await wrapped.fill("hi you");
    expect(locator.calls[0]![0]).toBe("click");
    expect(locator.calls.some((c) => c[0] === "fill")).toBe(false);
    const keys = page.log.filter((c) => c[0] === "press").map((c) => c[1]);
    expect(keys).toEqual(["h", "i", " ", "y", "o", "u"]);
    for (const c of page.log.filter((x) => x[0] === "press")) expect(c[2]).toBeGreaterThanOrEqual(30);
    expect(sleeps.length).toBeGreaterThan(6);
  });

  it("replaces what a focused field holds, like fill, and clears it for an empty value", async () => {
    const { page, locator, wrapped } = setup("light");
    locator.field = { text: true, focused: true, empty: false };
    await wrapped.fill("ok");
    expect(locator.calls).toEqual([]);
    expect(page.log.filter((c) => c[0] === "press").map((c) => c[1])).toEqual(["ControlOrMeta+a", "o", "k"]);
    page.log = [];
    await wrapped.fill("");
    expect(page.log.map((c) => c[1])).toEqual(["ControlOrMeta+a", "Backspace"]);
  });

  it("commits characters that have no key as text, and Enter for a newline", async () => {
    const { page, locator, wrapped } = setup("light");
    locator.field = { text: true, focused: true, empty: true };
    await wrapped.fill("añ\nb");
    expect(page.log.map((c) => c.slice(0, 2))).toEqual([
      ["press", "a"],
      ["insertText", "ñ"],
      ["press", "Enter"],
      ["press", "b"],
    ]);
  });

  it("pastes long text and fills fields that are not text, as Playwright does", async () => {
    const { page, locator, wrapped } = setup("full");
    const long = "x".repeat(81);
    await wrapped.fill(long);
    locator.field = { text: false, focused: false, empty: true };
    await wrapped.fill("2026-11-18");
    expect(locator.calls).toEqual([
      ["fill", long, undefined],
      ["fill", "2026-11-18", undefined],
    ]);
    expect(page.log).toEqual([]);
  });

  it("holds Enter and other keys down for a moment", async () => {
    const { locator, wrapped } = setup("light");
    await wrapped.press("Enter", { timeout: 5000 });
    const [, key, options] = locator.calls[0] as [string, string, { delay: number; timeout: number }];
    expect(key).toBe("Enter");
    expect(options.timeout).toBe(5000);
    expect(options.delay).toBeGreaterThanOrEqual(30);
  });
});

describe("a guarded fill (a vault value)", () => {
  /** A pinned field that lets `allowed` keys through, then stops the typing as a moved field does. */
  function guard(allowed: number) {
    const log: string[] = [];
    let keys = 0;
    return {
      log,
      beforeKey: async () => {
        log.push("check");
        if (++keys > allowed) throw new Error("the field moved");
      },
      fill: async (value: string) => {
        log.push(`fill ${value.length}`);
      },
      focus: async () => {
        log.push("focus");
      },
      box: async () => ({ x: 400, y: 300, width: 120, height: 40 }),
      click: async () => {
        log.push("click");
      },
    };
  }

  it("clicks and focuses the pinned field, checks before every key, and stops at the first failed check", async () => {
    const { page, locator, input } = setup("light");
    const g = guard(3);
    const wrapped = input.wrapLocator(locator as unknown as Locator, page as unknown as Page, g);
    await expect(wrapped.fill("secret")).rejects.toThrow("the field moved");
    expect(page.log.filter((c) => c[0] === "press").map((c) => c[1])).toEqual(["s", "e", "c"]);
    expect(g.log).toEqual(["click", "focus", "check", "check", "check", "check"]);
    // Nothing goes through the locator, which would find its element again.
    expect(locator.calls).toEqual([]);
  });

  it("writes through the pinned field where typing does not apply", async () => {
    const { page, locator, input } = setup("full");
    const g = guard(0);
    const wrapped = input.wrapLocator(locator as unknown as Locator, page as unknown as Page, g);
    await wrapped.fill("x".repeat(81));
    expect(g.log).toEqual(["fill 81"]);
    expect(locator.calls).toEqual([]);
    expect(page.log).toEqual([]);
  });

  it("writes through the pinned field with humanize off", async () => {
    const { page, locator, input } = setup("off");
    const g = guard(0);
    await input.wrapLocator(locator as unknown as Locator, page as unknown as Page, g).fill("abc");
    expect(g.log).toEqual(["fill 3"]);
    expect(locator.calls).toEqual([]);
  });
});

describe("drag, check and the mouse tools", () => {
  it("drags with the button down along a path to a point inside the target", async () => {
    const { page, input } = setup("light");
    const source = new FakeLocator(page);
    const target = new FakeLocator(page);
    target.box = { x: 700, y: 500, width: 60, height: 60 };
    const s = input.wrapLocator(source as unknown as Locator, page as unknown as Page);
    const t = input.wrapLocator(target as unknown as Locator, page as unknown as Page);
    await s.dragTo(t);
    const kinds = page.log.map((c) => c[0]);
    const down = kinds.indexOf("down");
    const up = kinds.indexOf("up");
    expect(down).toBeGreaterThan(3);
    expect(kinds.slice(down + 1, up).filter((k) => k === "move").length).toBeGreaterThan(5);
    expect(inside(page.moves().at(-1)!, target.box)).toBe(true);
    expect(source.calls).toEqual([]);
  });

  it("checks a box at the point the pointer travelled to", async () => {
    const { page, locator, wrapped } = setup("light");
    await wrapped.setChecked(true, { timeout: 5000 });
    const [, checked, options] = locator.calls[0] as [string, boolean, { position: { x: number } }];
    expect(checked).toBe(true);
    expect(options.position.x + locator.box!.x).toBeCloseTo(page.moves().at(-1)!.x, 6);
  });

  it("scrolls the wheel in notches with full, and in one event with light", async () => {
    for (const [level, events] of [
      ["full", 6],
      ["light", 1],
    ] as const) {
      const page = new FakePage();
      const locator = new FakeLocator(page);
      let t = 0;
      const input = new HumanInput({ level, seed: 2 }, { now: () => t, sleep: async (ms) => void (t += ms) });
      const tab = input.wrapTab(new FakeTab(page, [locator]));
      await tab.page.mouse.wheel(0, 600);
      const wheels = page.log.filter((c) => c[0] === "wheel");
      expect(wheels).toHaveLength(events);
      expect(wheels.reduce((sum, c) => sum + (c[2] as number), 0)).toBe(600);
      // The coordinate click travels there first.
      page.log = [];
      await tab.page.mouse.click(300, 200);
      expect(page.moves().length).toBeGreaterThan(3);
      expect(page.log.at(-1)?.[0]).toBe("mouse.click");
    }
  });
});

describe("a call's own level", () => {
  it("wins over the identity's for the call it wraps only, also between calls that overlap", async () => {
    const page = { url: () => "https://shop.example/" } as unknown as Page;
    const input = new HumanInput({ level: "off", seed: 1 });
    expect(input.levelFor(page)).toBe("off");
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const full = withHumanizeLevel("full", async () => {
      await held;
      return input.levelFor(page);
    });
    const light = withHumanizeLevel("light", async () => input.levelFor(page));
    expect(await light).toBe("light");
    release();
    expect(await full).toBe("full");
    expect(input.levelFor(page)).toBe("off");
    // adaptive and auto keep their own rules, under the call's level.
    expect(await withHumanizeLevel("adaptive", async () => input.levelFor(page))).toBe("light");
  });

  it("reads the level from a call's _meta and refuses one that is not a level", () => {
    expect(callHumanizeLevel({ _meta: { humanize: "off" } })).toEqual({ level: "off" });
    expect(callHumanizeLevel({ url: "x" })).toEqual({});
    expect(callHumanizeLevel({ _meta: { json: true } })).toEqual({});
    expect(callHumanizeLevel({ _meta: { humanize: "slow" } }).error).toMatch(
      /_meta.humanize must be off, light, full, adaptive or auto, not "slow"/,
    );
  });
});

describe("adaptive", () => {
  it("is light until the site showed a challenge, then full there only", () => {
    const { page, input } = setup("adaptive");
    const p = page as unknown as Page;
    expect(input.levelFor(p)).toBe("light");
    input.noteChallenge("example.com");
    expect(input.levelFor(p)).toBe("full");
    page.href = "https://other.example/";
    expect(input.levelFor(p)).toBe("light");
    page.href = "about:blank";
    expect(input.levelFor(p)).toBe("light");
  });

  it("starts at full on the sites of the last 30 days of the reputation log", () => {
    const sb = sandbox();
    try {
      const now = Date.parse("2026-11-18T12:00:00Z");
      recordChallenge(
        "work",
        sb.env,
        { site: "old.example", kind: "verify", markers: [] },
        new Date(now - 40 * 86_400_000),
      );
      recordChallenge(
        "work",
        sb.env,
        { site: "shop.example", kind: "captcha", markers: [] },
        new Date(now - 86_400_000),
      );
      expect(adaptiveSites("work", sb.env, now)).toEqual(["shop.example"]);
      expect(adaptiveSites("nobody", sb.env, now)).toEqual([]);
      const input = new HumanInput({ level: "adaptive", seed: 1 }, { challenged: adaptiveSites("work", sb.env, now) });
      expect(input.levelFor({ url: () => "https://shop.example/cart" } as unknown as Page)).toBe("full");
    } finally {
      sb.cleanup();
    }
  });
});

describe("the typing budget of auto", () => {
  const SEARCH: FieldHints = {
    tag: "input",
    type: "search",
    role: "",
    autocomplete: "off",
    inputMode: "",
    enterKeyHint: "",
    name: "q",
    words: "search",
    landmark: true,
    formMethod: "get",
    formFields: 1,
    formPersonal: false,
    pagePassword: false,
    signedIn: false,
  };
  const keys = (page: FakePage) => page.log.filter((c) => c[0] === "press").map((c) => c[1]);

  function search(level: HumanizeLevel, options: HumanInputOptions = { watched: [] }, hints = SEARCH) {
    const s = setup(level, 1, options);
    s.locator.field = { text: true, focused: false, empty: true, hints };
    return s;
  }

  it("in a plain search box on a public site, clicks in and inserts longer text at once, and types short text quicker", async () => {
    const long = search("auto");
    await long.wrapped.fill("browser automation");
    expect(long.locator.calls.map((c) => c[0])).toEqual(["click"]);
    expect(long.page.log.at(-1)).toEqual(["insertText", "browser automation"]);
    expect(long.page.moves().length).toBeGreaterThan(5);
    expect(keys(long.page)).toEqual([]);

    // The same seed draws the same plan, so only the pace differs.
    const quick = search("auto");
    await quick.wrapped.fill("turing");
    const light = search("light");
    await light.wrapped.fill("turing");
    expect(keys(quick.page)).toEqual(["t", "u", "r", "i", "n", "g"]);
    expect(keys(light.page)).toEqual(keys(quick.page));
    expect(quick.elapsed()).toBeLessThan(light.elapsed());
  });

  it("types into the search box a page swaps in on the click, and never into a field of another kind", async () => {
    for (const [text, inserted] of [
      ["browser automation", true],
      ["turing", false],
    ] as const) {
      const s = search("auto");
      const next = new FakeLocator(s.page);
      next.field = { text: true, focused: false, empty: true, hints: { ...SEARCH, name: "search" } };
      s.locator.replacement = next;
      await s.wrapped.fill(text);
      expect(s.locator.calls.map((c) => c[0])).toEqual(["click"]);
      if (inserted) expect(s.page.log.at(-1)).toEqual(["insertText", text]);
      else expect(keys(s.page)).toEqual([...text]);
    }
    // The focus went to a field that is not a search box: nothing is typed there, and the call
    // fails on the element it was given, as Playwright's own would.
    const s = search("auto");
    const other = new FakeLocator(s.page);
    other.field = { text: true, focused: false, empty: true, hints: { ...SEARCH, type: "password", landmark: false } };
    s.locator.replacement = other;
    await s.wrapped.fill("browser automation");
    expect(s.locator.calls.map((c) => c[0])).toEqual(["click", "fill"]);
    expect(s.page.log.filter((c) => c[0] === "press" || c[0] === "insertText")).toEqual([]);
  });

  it("types through the clicked field, never at the focus, when a busy focus handler makes reading it time out", async () => {
    // A sign-in field under full: the click went through, but the page is busy after it and the
    // field cannot be read. The focus is not trusted: each key goes through the element.
    const s = setup("full");
    const password: FieldHints = { ...SEARCH, type: "password", name: "password", landmark: false, formPersonal: true };
    s.locator.field = { text: true, focused: false, empty: true, hints: password };
    s.locator.slowAfterClick = true;
    await s.wrapped.fill("hunter22");
    expect(s.locator.calls.map((c) => c[0])).toEqual(["click", ...Array(8).fill("press")]);
    expect(s.locator.calls.slice(1).map((c) => c[1])).toEqual([..."hunter22"]);
    expect(s.page.log.filter((c) => c[0] === "press" || c[0] === "insertText")).toEqual([]);
  });

  it("sends nothing to the username field when the password click and read time out", async () => {
    // browser_login under full, the page busy after the username fill: the password click times
    // out before any press and the field cannot be read, while the focus is still on the username
    // field, which has text. Nothing may reach it; the password goes through its own element.
    const s = setup("full");
    const password: FieldHints = { ...SEARCH, type: "password", name: "password", landmark: false, formPersonal: true };
    s.locator.field = { text: true, focused: false, empty: true, hints: password };
    s.locator.clickTimesOut = true;
    const username = new FakeLocator(s.page);
    username.field = {
      text: true,
      focused: true,
      empty: false,
      hints: { ...password, type: "text", name: "username" },
    };
    s.page.focused = username;
    await s.wrapped.fill("hunter22");
    expect(s.page.log.filter((c) => c[0] === "press" || c[0] === "insertText")).toEqual([]);
    expect(username.calls).toEqual([]);
    expect(s.locator.calls.slice(1).map((c) => c[1])).toEqual([..."hunter22"]);
  });

  it("takes a second look for a search box the page swaps in a little later", async () => {
    // The clicked box is gone and nothing holds the focus at the first look; the new box takes it
    // just after. The text goes there instead of failing on the old element.
    const s = search("auto");
    const next = new FakeLocator(s.page);
    next.field = { text: true, focused: false, empty: true, hints: { ...SEARCH, name: "search" } };
    s.locator.replacement = next;
    s.locator.focusLate = true;
    await s.wrapped.fill("browser automation framework");
    expect(s.locator.calls.map((c) => c[0])).toEqual(["click"]);
    expect(s.page.log.at(-1)).toEqual(["insertText", "browser automation framework"]);
  });

  it("looks for the swapped-in search box when the page takes the clicked one away while it is read", async () => {
    const s = search("auto");
    const next = new FakeLocator(s.page);
    next.field = { text: true, focused: false, empty: true, hints: { ...SEARCH, name: "search" } };
    s.locator.replacement = next;
    s.locator.swapDuringRead = true;
    await s.wrapped.fill("browser automation framework");
    expect(s.locator.calls.map((c) => c[0])).toEqual(["click"]);
    expect(s.page.log.at(-1)).toEqual(["insertText", "browser automation framework"]);
  });

  it("trusts a swapped-in search box only when the click went through", async () => {
    // The page swapped in a focused search box, but the click itself threw: the focus is not
    // trusted, and the call runs Playwright's own fill on the element it was given.
    const s = search("auto");
    const next = new FakeLocator(s.page);
    next.field = { text: true, focused: false, empty: true, hints: { ...SEARCH, name: "search" } };
    s.locator.replacement = next;
    s.locator.clickThrowsAfterSwap = true;
    await s.wrapped.fill("browser automation");
    expect(s.locator.calls.map((c) => c[0])).toEqual(["click", "fill"]);
    expect(next.calls).toEqual([]);
    expect(s.page.log.filter((c) => c[0] === "press" || c[0] === "insertText")).toEqual([]);
  });

  it("looks for the swapped-in field in the clicked field's own frame", async () => {
    // The search box was in a frame that moved the focus to a password field; the main frame's
    // search box must not get the text.
    const s = search("auto");
    s.locator.field = { ...s.locator.field, frame: "https://widgets.example.net/search" };
    const inFrame = new FakeLocator(s.page);
    inFrame.field = { text: true, focused: true, empty: true, hints: { ...SEARCH, type: "password" } };
    const main = new FakeLocator(s.page);
    main.field = { text: true, focused: true, empty: true, hints: SEARCH };
    s.page.focused = main;
    const frame: { href: string; focused?: FakeLocator } = { href: "https://widgets.example.net/search" };
    s.page.subframes = [frame];
    s.locator.replacement = inFrame;
    s.locator.replaceIn = frame;
    await s.wrapped.fill("browser automation");
    expect(s.locator.calls.map((c) => c[0])).toEqual(["click", "fill"]);
    expect(s.page.log.filter((c) => c[0] === "press" || c[0] === "insertText")).toEqual([]);
  });

  it("types as before with an explicit level, on a watched site or one that showed a challenge, and in any other field", async () => {
    const text = "hello world 12";
    const contact: FieldHints = { ...SEARCH, type: "text", name: "fullname", landmark: false, formFields: 3 };
    const cases = [
      search("light"),
      search("auto", { watched: ["www.example.com"] }),
      search("auto", { watched: false }),
      search("auto", { watched: () => undefined }),
      search("auto", { watched: [] }, { ...SEARCH, pagePassword: true }),
      search("auto", { watched: [] }, { ...SEARCH, signedIn: true }),
      search("auto", { watched: [] }, contact),
    ];
    const challenged = search("auto");
    challenged.input.noteChallenge("example.com");
    // A sign-in form of another site embedded in the page is judged by its own frame.
    const framed = search("auto");
    framed.locator.field.frame = "https://accounts.example.org/embed";
    // The list is asked at each decision: a site added to the vault mid-session counts at once.
    const listed: string[] = [];
    const later = search("auto", { watched: () => listed });
    listed.push("example.com");
    cases.push(challenged, framed, later);
    for (const c of cases) {
      await c.wrapped.fill(text);
      expect(keys(c.page)).toHaveLength(text.length);
      expect(c.locator.calls.some((call) => call[0] === "fill")).toBe(false);
    }
  });

  it("skips every site of the reputation log and of the vault, and stays off when either cannot be read", () => {
    const sb = sandbox();
    try {
      recordChallenge(
        "work",
        sb.env,
        { site: "old.example", kind: "verify", markers: [] },
        new Date(Date.UTC(2025, 0, 1)),
      );
      mkdirSync(dirname(vaultPath("work", sb.env)), { recursive: true });
      writeFileSync(
        vaultPath("work", sb.env),
        JSON.stringify({
          version: 1,
          submit: "confirm",
          sites: { github: { origins: ["https://github.com"], totp: false, created: "", updated: "" } },
        }),
      );
      expect(budgetWatched("work", sb.env, { url: "https://mail.example.org/inbox", text: "Inbox" })?.sort()).toEqual([
        "github.com",
        "mail.example.org",
        "old.example",
      ]);
      expect(budgetWatched("nobody", sb.env)).toEqual([]);
      // A line torn mid-write still counts by its site; a line with no site turns the budget off.
      appendFileSync(reputationPath("work", sb.env), '{"ts":"2026-11-20T10:00:00.000Z","site":"torn.example","ki\n');
      expect(budgetWatched("work", sb.env)).toContain("torn.example");
      appendFileSync(reputationPath("work", sb.env), '{"ts":"2026-11-20T10:0\n');
      expect(budgetWatched("work", sb.env)).toBeUndefined();
      // A log or a vault index that cannot be read turns it off too: a directory where the file
      // should be fails the read on every OS (EISDIR), unlike a mode Windows ignores.
      writeFileSync(reputationPath("work", sb.env), "");
      expect(budgetWatched("work", sb.env)).toEqual(["github.com"]);
      rmSync(reputationPath("work", sb.env));
      mkdirSync(reputationPath("work", sb.env));
      expect(budgetWatched("work", sb.env)).toBeUndefined();
      rmSync(reputationPath("work", sb.env), { recursive: true });
      expect(budgetWatched("work", sb.env)).toEqual(["github.com"]);
      writeFileSync(vaultPath("work", sb.env), "{");
      expect(budgetWatched("work", sb.env)).toBeUndefined();
      rmSync(vaultPath("work", sb.env));
      mkdirSync(vaultPath("work", sb.env));
      expect(budgetWatched("work", sb.env)).toBeUndefined();
    } finally {
      sb.cleanup();
    }
  });
});
