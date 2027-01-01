import { type Browser, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentCursor, CursorInput, presenceCursorOptions } from "../src/agent-cursor.js";
import { BrowserDrawnCursor } from "../src/agent-cursor-cdp.js";
import { type OverlayCommand, cursorOverlay } from "../src/agent-cursor-overlay.js";
import { uiStrings } from "../src/ui-strings.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The stroke that searches down to the target, on a real Google Chrome (headless): which blocks
 * it runs over, in what order, that it paints, and that it lands on the target and becomes the box.
 */

const reason = chromeUnavailable();

// Ten rows (row 8 two blocks, the right one 6 px higher), then on the target's row a block to its
// left and one to its right, then two rows below. `between` goes after the rows in the document.
const rowsOf = (
  between = "",
) => `<style>body { margin: 0; font: 14px sans-serif } .b { position: absolute; margin: 0; left: 20px; width: 300px; height: 24px }</style>
${Array.from({ length: 10 }, (_, i) => (i === 8 ? "" : `<blockquote class="b" style="top: ${10 + i * 40}px">row ${i}</blockquote>`)).join("")}
<blockquote class="b" style="top: 336px; width: 100px">row 8</blockquote><blockquote class="b" style="top: 330px; left: 200px; width: 100px">row 8</blockquote>
${between}<blockquote class="b" style="top: 420px; width: 100px">left</blockquote>
<button id="target" style="position: absolute; left: 200px; top: 420px; width: 120px; height: 30px">Go</button>
<blockquote class="b" style="top: 420px; left: 400px; width: 100px">right</blockquote>
<blockquote class="b" style="top: 480px">below</blockquote><blockquote class="b" style="top: 520px">below</blockquote>`;
const ROWS = rowsOf();
const GLOBAL = "window.__turnoAgentCursor";
const TRACE = `${GLOBAL}.shell.querySelector(".trace")`;
const TRACES = `${GLOBAL}.shell.querySelectorAll(".trace").length`;

// An article of about 8,100 elements, as the trial's (a sidebar of links, sections of paragraphs
// with links, lists and tables); no click on it goes anywhere.
const WORDS = "the moon passes between the earth and the sun and casts its shadow on part of the planet".split(" ");
const words = (n: number, s: number) => Array.from({ length: n }, (_, i) => WORDS[(i + s) % WORDS.length]).join(" ");
const link = (s: number) => `<a href="#">${words(2, s)}</a>`;
const para = (s: number) =>
  `<p>${words(5, s)} ${link(s)} ${words(4, s + 3)} ${link(s + 1)} <i>${words(2, s)}</i> ${link(s + 2)} <b>${words(2, s)}</b> ${link(s + 3)}</p>`;
const section = (n: number) =>
  `<h2>${words(3, n)}</h2>${[0, 1, 2, 3].map((i) => para(n + i)).join("")}` +
  (n % 3 ? "" : `<ul>${[0, 1, 2, 3].map((i) => `<li>${link(n + i)}</li>`).join("")}</ul>`) +
  (n % 4
    ? ""
    : `<table>${[0, 1, 2, 3, 4, 5].map((r) => `<tr>${[0, 1, 2, 3].map((c) => `<td>${words(2, r + c)}</td>`).join("")}</tr>`).join("")}</table>`);
const ARTICLE = `<style>body { margin: 0; font: 15px/1.6 sans-serif } aside { position: absolute; left: 0; width: 170px } main { margin-left: 190px; max-width: 880px }</style>
<aside>${Array.from({ length: 40 }, (_, i) => `<ul>${[0, 1, 2, 3].map((j) => `<li>${link(i + j)}</li>`).join("")}</ul>`).join("")}</aside>
<main><h1>Solar eclipse</h1>${Array.from({ length: 190 }, (_, n) => section(n)).join("")}</main>
<script>document.addEventListener("click", (e) => e.preventDefault())</script>`;

type Slice = { steps: number; looks: number; via: "idle" | "task" | "timer" };

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

// The most the glide test's paired click median may be (#1071). A hosted runner has a budget from the
// medians this test logs there after #1098. Every logged run of the test is one sample, in every
// distinct job log of every attempt, a retry in the same job included: ubuntu-latest, 30, median 13.7
// ms and max 67.1; macos-15-intel, 30, median 10.3 and max 58.2. Each is that max times 1.6, rounded up
// to 10 ms, as for the CDP pin wait. Every other runner (the devbox, Windows, turno-macos-air, a
// laptop) keeps 35 ms. The test stays on the quarantine list, so its one retry stays.
const GLIDE_PAIRED_BUDGET_MS: Record<string, number> = {
  "ubuntu-latest": 110,
  "macos-15-intel": 100,
};
const runner = process.env.CI_LINUX_RUNNER ?? process.env.CI_MACOS_RUNNER;
const glideBudget = (runner === undefined ? undefined : GLIDE_PAIRED_BUDGET_MS[runner]) ?? 35;

/** A target link in the lower half of the view once the article is scrolled to 6000, marked `#t0`. */
const ARTICLE_TARGET = () => {
  window.scrollTo(0, 6000);
  const a = [...document.querySelectorAll("main a")].find((a) => a.getBoundingClientRect().top > 450)!;
  a.id = "t0";
  const r = a.getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
};

/** The overlay's stroke and ring, from the utility world where its state lives. */
function overlay(page: Page) {
  return page.evaluate(() => {
    const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
    return { strokes: p.strokes, stroke: p.stroke, ring: p.rings.get("s1")?.classList.contains("show") ?? false };
  });
}

describe.skipIf(reason)(`the stroke with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let home: Sandbox;
  let browser: Browser;
  beforeAll(async () => {
    home = sandbox();
    browser = await chromium.launch({
      channel: "chrome",
      chromiumSandbox: true,
      headless: true,
      env: chromeEnv(home.env),
    });
  });
  afterAll(async () => {
    await browser?.close();
    home?.cleanup();
  });
  const send = (page: Page, commands: OverlayCommand[]) => page.evaluate(cursorOverlay, commands);
  const rows = async (html = ROWS) => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(html);
    return { page, box: (await page.locator("#target").boundingBox())! };
  };
  /** Each visibility check for a block the line crosses costs `ms` more, in the overlay's world. */
  const slow = (page: Page, ms: number) =>
    page.evaluate((ms) => {
      const own = Element.prototype.checkVisibility;
      Element.prototype.checkVisibility = function (o) {
        for (const t = performance.now(); o && performance.now() - t < ms; );
        return own.call(this, o);
      };
    }, ms);

  /**
   * Counts, for each slice of the search, the elements it steps over (`checkVisibility()`, called
   * for every one it walks) and its looks at a block the line crosses (`checkVisibility(options)`).
   * Counts do not depend on how busy the machine is: a busy one makes a slice longer, never fuller.
   * A slice runs from an idle callback, a scheduler task, or a timer that a slice set (`via`).
   * `window.__afterTimer`, when set, runs after each timer slice with how many there were.
   */
  const countSlices = (page: Page) =>
    page.evaluate(() => {
      const w = window as unknown as {
        __slices: Slice[];
        __afterTimer?: (n: number) => void;
        scheduler?: { postTask: (run: () => void, options: { priority: string }) => Promise<void> };
      };
      w.__slices = [];
      let c = { steps: 0, looks: 0 };
      let inSlice = false;
      let timers = 0;
      const own = Element.prototype.checkVisibility;
      Element.prototype.checkVisibility = function (o) {
        if (o) c.looks++;
        else c.steps++;
        return own.call(this, o);
      };
      const count =
        <Args extends unknown[]>(via: Slice["via"], run: (...args: Args) => void) =>
        (...args: Args) => {
          c = { steps: 0, looks: 0 };
          inSlice = true;
          run(...args);
          inSlice = false;
          w.__slices.push({ ...c, via });
          if (via === "timer") w.__afterTimer?.(++timers);
        };
      const ask = window.requestIdleCallback.bind(window);
      window.requestIdleCallback = (run, o) => ask(count("idle", run), o);
      if (w.scheduler) {
        const post = w.scheduler.postTask.bind(w.scheduler);
        w.scheduler.postTask = (run, options) => post(count("task", run), options);
      }
      // Only a timer set during a slice is the search's: the page's own timers are not counted.
      const set = window.setTimeout.bind(window);
      window.setTimeout = ((run: TimerHandler, ms?: number, ...args: unknown[]) =>
        set(
          inSlice && typeof run === "function" && !ms ? count("timer", run as () => void) : run,
          ms,
          ...args,
        )) as typeof setTimeout;
    });
  const slicesOf = (page: Page) => page.evaluate(() => (window as unknown as { __slices: Slice[] }).__slices);

  it("crosses only blocks on the long diagonal in segment order", async () => {
    const blocks = [
      [560, 420],
      [80, 400],
      [160, 120],
      [370, 120],
      [400, 300],
      [640, 60],
    ];
    const { page, box } = await rows(
      blocks
        .map(
          ([x, y]) =>
            `<blockquote style="position:absolute;margin:0;left:${x}px;top:${y}px;width:50px;height:26px">row</blockquote>`,
        )
        .join("") +
        '<button id="target" style="position:absolute;left:700px;top:520px;width:40px;height:40px">Go</button>',
    );
    await send(page, [{ op: "stroke", key: "s1", box, ms: 400, from: { x: 0, y: 0 } }]);
    await expect
      .poll(async () => (await overlay(page)).stroke?.boxes)
      .toEqual([
        { x: 160, y: 120 },
        { x: 400, y: 300 },
        { x: 560, y: 420 },
        { x: 700, y: 520 },
      ]);
    await page.close();
  });

  it("bounds the full sweep at 400 ms and skips blocks over one sixth of the viewport", async () => {
    const { page, box } = await rows(
      rowsOf('<blockquote class="b" style="width:500px;height:161px;top:10px">large</blockquote>'),
    );
    await send(page, [{ op: "stroke", key: "s1", box, ms: 4000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(10);
    const end = await page.evaluate<number>(
      `Math.max(...${TRACE}.getAnimations({subtree:true}).map(a=>a.effect.getComputedTiming().endTime))`,
    );
    expect(Math.round(end)).toBe(400);
    const durations = await page.evaluate<number[]>(
      `${TRACE}.getAnimations({subtree:true}).map(a=>a.effect.getTiming().duration)`,
    );
    expect(Math.min(...durations)).toBeGreaterThanOrEqual(70);
    expect(Math.max(...durations)).toBeLessThanOrEqual(200);
    await page.close();
  });

  it("keeps the original text-only label when presence is off and the drawing session fails", async () => {
    const { page } = await rows();
    const session = vi.spyOn(page.context(), "newCDPSession").mockRejectedValue(new Error("refused"));
    try {
      const cursor = new BrowserDrawnCursor({
        title: "claude-code",
        identity: "work",
        ...presenceCursorOptions("off", ["#111111", "#222222", "#333333"]),
      });
      await cursor.begin(page, "s1");
      await cursor.glideTo(page, { x: 240, y: 120 });
      expect(session).toHaveBeenCalledOnce();
      expect(await page.evaluate(`${GLOBAL}.cursors.get("s1").pill.outerHTML`)).toBe(
        '<div class="pill">Claude Code · work</div>',
      );
    } finally {
      session.mockRestore();
      await page.close();
    }
  });

  it("centers a monogram beside the unchanged short label without an image", async () => {
    const { page } = await rows();
    await send(page, [
      { op: "notch", text: uiStrings("en").cursor.notch },
      { op: "actor", key: "s1", name: "Terminal", label: "Terminal", color: "#123456" },
      { op: "move", key: "s1", x: 100, y: 100, ms: 0 },
    ]);
    expect(await page.evaluate(`getComputedStyle(${GLOBAL}.cursors.get("s1").el).zIndex`)).toBe("1");
    expect(
      await page.evaluate(`(()=>{const c=${GLOBAL}.cursors.get("s1"),slot=c.pill.firstElementChild,mark=slot.firstElementChild
    return [slot.offsetWidth,slot.offsetHeight,mark.offsetWidth,mark.offsetHeight,getComputedStyle(mark).color,mark.textContent,c.pill.lastChild.textContent,c.label,c.name,c.color,c.pill.querySelector("img"),getComputedStyle(c.pill).alignItems]})()`),
    ).toEqual([16, 16, 13, 13, "rgb(18, 52, 86)", "T", "Terminal", "Terminal", "Terminal", "#123456", null, "center"]);
    await page.close();
  });

  it("stops at the path origin and leaves a 380 ms target trail after the click", async () => {
    const { page, box } = await rows();
    await send(page, [
      {
        op: "stroke",
        key: "s1",
        box,
        ms: 360,
        from: { x: 260, y: 360 },
      },
    ]);
    await expect
      .poll(async () => (await overlay(page)).stroke?.boxes)
      .toEqual([
        { x: 20, y: 370 },
        { x: 200, y: 420 },
      ]);
    expect(await page.evaluate(`${TRACE}.getAnimations({subtree:true}).map(a=>a.effect.getTiming().duration)`)).toEqual(
      [200, 200, 200, 200],
    );
    await send(page, [{ op: "ripple", key: "s1", x: 260, y: 435, trail: box }]);
    expect(await page.evaluate(`${TRACE}.lastElementChild.querySelector("b").getAnimations().length`)).toBe(0);
    const tail = `${GLOBAL}.shell.querySelector(":scope > .seg")`;
    expect(await page.evaluate(`${tail}.getAnimations()[0].effect.getTiming().duration`)).toBe(380);
    await expect.poll(() => page.evaluate(`!!${tail}`)).toBe(false);
    await page.close();
  });

  it.each([
    ["white", "rgb(10, 10, 10)"],
    ["black", "rgb(240, 240, 240)"],
  ])("chooses the contrasting palette end on %s", async (background, expected) => {
    const { page, box } = await rows();
    await page.evaluate((bg) => {
      document.body.style.background = bg;
    }, background);
    await send(page, [
      { op: "light", colors: ["#808080", "#f0f0f0", "#0a0a0a"] },
      { op: "stroke", key: "s1", box, ms: 1000 },
    ]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(10);
    expect(await page.evaluate(`${TRACE}.querySelector("b").style.backgroundColor`)).toBe(expected);
    await page.close();
  });

  it("looks only at the elements near the target, however long the page, and skips hidden ones and SVGs", async () => {
    const { page, box } = await rows(`<b></b>`.repeat(30000) + ROWS);
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(10);
    expect((await overlay(page)).stroke.looked).toBeLessThanOrEqual(4000);
    const hidden = `<div hidden>${"<i></i>".repeat(30000)}</div><svg>${"<path d='M0 0h1'/>".repeat(5000)}</svg>`;
    const between = await rows(rowsOf(hidden));
    await send(between.page, [{ op: "stroke", key: "s1", box: between.box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(between.page)).stroke?.drawn).toBe(10);
    // After the target too, a hidden subtree is one step: the <head> and it, not its 5,000 children.
    const after = await rows(`${ROWS}<div hidden>${"<i></i>".repeat(5000)}</div>`);
    await send(after.page, [{ op: "stroke", key: "s1", box: after.box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(after.page)).stroke?.drawn).toBe(10);
    expect((await overlay(after.page)).stroke.skipped).toBe(2);
    await Promise.all([page.close(), between.page.close(), after.page.close()]);
    // Hidden siblings are skipped one at a time, each against the slice's deadline: 30,000 stop it
    // at 10,000 skipped with only the target crossing the line, and 5,000 (and the page's <head>,
    // which holds its style) still let it reach the rows.
    for (const [n, drawn] of [
      [30000, 0],
      [5000, 10],
    ] as const) {
      const siblings = await rows(rowsOf("<i hidden></i>".repeat(n)));
      await countSlices(siblings.page);
      await send(siblings.page, [{ op: "stroke", key: "s1", box: siblings.box, ms: 4000 }]);
      await expect.poll(async () => (await overlay(siblings.page)).stroke).toBeDefined();
      const { stroke } = await overlay(siblings.page);
      // Some 2,000 steps fit in a slice of 4 ms on a 16-core devbox; a run crossed in one slice
      // would be all 10,000.
      expect(Math.max(...(await slicesOf(siblings.page)).map((c) => c.steps))).toBeLessThan(5000);
      expect(stroke).toMatchObject({ drawn, skipped: Math.min(n + 1, 10000) });
      await siblings.page.close();
    }
  });

  it("runs over the parts of a block that holds the target, the ones before it", async () => {
    const item = (i: number) =>
      `<li style="height: 40px"><a href="#"${i === 4 ? ` id="target"` : ""} style="display: block; width: 200px; height: 24px">item ${i}</a></li>`;
    const { page, box } = await rows(
      `${ROWS.slice(0, ROWS.indexOf("</style>"))} ul { position: absolute; top: 220px; left: 20px; width: 300px; margin: 0; padding: 0; list-style: none }</style>` +
        [0, 1, 2, 3, 4]
          .map((i) => `<blockquote class="b" style="top: ${10 + i * 40}px">row ${i}</blockquote>`)
          .join("") +
        `<ul>${[0, 1, 2, 3, 4, 5].map(item).join("")}</ul>`,
    );
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(9);
    expect((await overlay(page)).stroke.boxes).toEqual([
      ...[0, 1, 2, 3, 4].map((i) => ({ x: 20, y: 10 + i * 40 })),
      ...[0, 1, 2, 3].map((i) => ({ x: 20, y: 220 + i * 40 })),
      { x: box.x, y: box.y },
    ]);
    await page.close();
  });

  it("stops looking once it found 600 blocks", async () => {
    const blocks =
      "<blockquote style='position:absolute;left:4px;top:10px;width:60px;height:12px;margin:0'></blockquote>";
    const { page, box } = await rows(
      `${blocks.repeat(1000)}<button id="target" style="position:absolute;left:4px;top:500px">Go</button>`,
    );
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke).toMatchObject({ inView: 600, looked: 600 });
    const { stroke } = await overlay(page);
    console.log(`stroke cap: ${stroke.inView} crossing blocks, ${stroke.looked} looks`);
    await page.close();
  });

  it("looks in slices of at most 4 ms, and gives way to input", async () => {
    const { page, box } = await rows();
    await slow(page, 5);
    await countSlices(page);
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(10);
    // A look of 5 ms ends a slice of 4, so each slice makes one such look, however busy the machine.
    expect(Math.max(...(await slicesOf(page)).map((c) => c.looks))).toBe(1);
    // While input waits the search looks at nothing and draws nothing at cutoff.
    const input = await rows();
    await input.page.evaluate(() => {
      const nav = navigator as unknown as { scheduling?: object };
      const scheduling = nav.scheduling ?? {};
      Object.defineProperty(scheduling, "isInputPending", { value: () => true });
      Object.defineProperty(navigator, "scheduling", { value: scheduling });
    });
    await send(input.page, [{ op: "stroke", key: "s1", box: input.box, ms: 300 }]);
    await expect
      .poll(async () => (await overlay(input.page)).stroke, { timeout: 3000 })
      .toMatchObject({ drawn: 0, looked: 0, finishMs: 0 });
    await Promise.all([page.close(), input.page.close()]);
  });

  it("on a page that is never idle asks for a slice every 20 ms: at least 7 in a stroke of 320 ms", async () => {
    for (const withScheduler of [true, false]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.setContent(ARTICLE);
      const box = await page.evaluate(ARTICLE_TARGET);
      // At 1 ms each, the added blocks keep the search busy to the stroke's end, where it is cut off or
      // finishes in the last slice: on the devbox runner it had done 130 to 150 ms of work by then,
      // about all the time its slices get in 320 ms. They overlap the segment so each one incurs the
      // visibility check.
      await slow(page, 1);
      const hasScheduler = await page.evaluate(
        ({ x, withScheduler }) => {
          if (!withScheduler) Object.defineProperty(window, "scheduler", { value: undefined });
          const block = `<blockquote style="position:fixed;margin:0;left:${x - 30}px;top:10px;width:60px;height:24px"></blockquote>`;
          document.querySelector("#t0")!.insertAdjacentHTML("beforebegin", block.repeat(120));
          const ch = new MessageChannel();
          ch.port1.onmessage = () => {
            for (const t = performance.now(); performance.now() - t < 1; );
            ch.port2.postMessage(0);
          };
          ch.port2.postMessage(0);
          return typeof window.scheduler?.postTask === "function";
        },
        { x: box.x + box.width / 2, withScheduler },
      );
      expect(hasScheduler).toBe(withScheduler);
      await countSlices(page);
      await send(page, [{ op: "stroke", key: "s1", box, ms: 320 }]);
      await expect.poll(async () => (await overlay(page)).stroke, { timeout: 3000 }).toBeDefined();
      const { stroke } = await overlay(page);
      const slices = await slicesOf(page);
      // Only a cutoff ends with a callback that does no work. A final scan can finish the line.
      if (!stroke.boxes.length) slices.pop();
      const timers = slices.filter((s) => s.via === "timer").length;
      const mode = withScheduler ? "scheduler on" : "scheduler off";
      console.log(
        `never idle (${mode}): ${slices.length} slices (${timers} by timer) for a 320 ms stroke, ${stroke.findMs.toFixed(1)} ms of work`,
      );
      // A cutoff draws nothing; a finished search draws every block it crossed, then the target.
      if (stroke.inView === 0) {
        expect(stroke.drawn).toBe(0);
        expect(stroke.boxes).toHaveLength(0);
      } else expect(stroke.boxes).toHaveLength(stroke.drawn + 1);
      // On the devbox after the priority change, the scheduler gave at least 35 slices and
      // idle callbacks alone at least 11. Keep the lower bound independent of extra timers.
      expect(slices.length - timers).toBeGreaterThanOrEqual(7);
      await page.close();
    }
  });

  it("cancels both the urgent timer and the idle callback on layer removal without a scheduler", async () => {
    const { page, box } = await rows();
    // Hold both queues. Advance to halfway at the first idle callback, then let one timer
    // win. Each clock read costs 1 ms so neither slice can finish the search.
    await page.evaluate(`
      Object.defineProperty(window, "scheduler", { value: undefined });
      window.now = 0;
      performance.now = () => window.now++;
      window.pending = new Map();
      let id = 0;
      const hold = kind => run => {
        const key = ++id;
        window.pending.set(key, run);
        window[kind] = deadline => {
          window.pending.delete(key);
          run(deadline);
        };
        return key;
      };
      window.requestIdleCallback = hold("idle");
      window.setTimeout = hold("tick");
      window.cancelIdleCallback = window.clearTimeout = id => window.pending.delete(id);
    `);
    await countSlices(page);
    await send(page, [{ op: "stroke", key: "s1", box, ms: 300 }]);
    await page.evaluate("window.now = 150; window.idle({ didTimeout: true }); window.tick()");
    expect((await slicesOf(page)).map((s) => s.via)).toEqual(["idle", "timer"]);
    expect(await page.evaluate("window.pending.size")).toBe(2);
    await page.evaluate(`window.__held = ${GLOBAL}`);
    expect(await page.evaluate("window.__held.strokeScans.size")).toBe(1);
    await send(page, [{ op: "remove" }]);
    expect(await page.evaluate("window.__held.strokeScans.size")).toBe(0);
    expect(await page.evaluate("window.__held.stroke")).toBeUndefined();
    expect(await page.evaluate("window.pending.size")).toBe(0);
    await page.close();
  });

  it("stops when the layer is removed meanwhile", async () => {
    const { page, box } = await rows();
    await slow(page, 5);
    await countSlices(page);
    // Remove the layer in the first slice's task, after it has queued the continuation.
    await page.evaluate(`new Promise((resolve) => {
      const apply = (${cursorOverlay});
      const request = window.requestIdleCallback;
      window.requestIdleCallback = (run, options) => {
        window.requestIdleCallback = request;
        return request((deadline) => {
          run(deadline);
          window.__held = ${GLOBAL};
          apply([{ op: "remove" }]);
          resolve();
        }, options);
      };
      apply(${JSON.stringify([{ op: "stroke", key: "s1", box, ms: 300 }])});
    })`);
    await new Promise((r) => setTimeout(r, 600));
    expect(await page.evaluate("window.__held.stroke")).toBeUndefined();
    expect(await slicesOf(page)).toHaveLength(1);
    await page.close();
  });

  it("without a scheduler advances the search on timers past halfway, and stops them when the layer is removed", async () => {
    // 120 blocks on the line, at 5 ms a look, keep the search busy for 600 ms at least: well past
    // halfway of a 600 ms stroke, and the first timer slices start long before its end.
    const block = `<blockquote style="position: absolute; margin: 0; left: 230px; top: 396px; width: 60px; height: 20px"></blockquote>`;
    const { page, box } = await rows(rowsOf(block.repeat(120)));
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    await slow(page, 5);
    await page.evaluate(() => Object.defineProperty(window, "scheduler", { value: undefined }));
    await countSlices(page);
    // Remove the layer in the third timer slice, after it has set the next timer.
    await page.evaluate(`new Promise((resolve) => {
      const apply = (${cursorOverlay});
      window.__afterTimer = (n) => {
        if (n !== 3) return;
        window.__held = ${GLOBAL};
        apply([{ op: "remove" }]);
        resolve();
      };
      apply(${JSON.stringify([{ op: "stroke", key: "s1", box, ms: 600 }])});
    })`);
    const before = await slicesOf(page);
    await new Promise((r) => setTimeout(r, 300));
    const after = await slicesOf(page);
    console.log(
      `no scheduler: ${after.filter((c) => c.via === "idle").length} idle slices, ${after.filter((c) => c.via === "timer").length} timer slices before the layer went`,
    );
    // No slice of any kind runs once the layer is gone, and none is left queued.
    expect(after).toHaveLength(before.length);
    expect(after.filter((c) => c.via === "timer")).toHaveLength(3);
    expect(after.some((c) => c.via === "task")).toBe(false);
    expect(await page.evaluate("window.__held.strokeScans.size")).toBe(0);
    expect(await page.evaluate("window.__held.stroke")).toBeUndefined();
    expect(errors).toEqual([]);
    await page.close();
  });

  it("shows the ring as the stroke lands, well before the most it waits", async () => {
    const { page, box } = await rows();
    const t0 = performance.now();
    await send(page, [
      { op: "ring", key: "s1", box, kind: "click", after: 3000 },
      { op: "stroke", key: "s1", box, ms: 2000 },
    ]);
    expect((await overlay(page)).ring).toBe(false);
    await expect.poll(async () => (await overlay(page)).ring, { timeout: 5000, interval: 50 }).toBe(true);
    expect(performance.now() - t0).toBeLessThan(2700);
    // A new stroke replaces the drawing still there, once it has found its blocks.
    await page.evaluate(`${GLOBAL}.stroke = undefined`);
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(10);
    expect(await page.evaluate(TRACES)).toBe(1);
    await page.close();
  });

  it("draws a line found late for 70 ms at least, and an older search never replaces a newer stroke", async () => {
    // The search draws the whole line in time or reports an empty result at cutoff.
    // Drawing it in time holds on the devbox runner. On a slower one (a GitHub runner, macOS) the
    // search can run past the extra slice, and every other check here still runs (#1074).
    const end = `${TRACE}.getAnimations({ subtree: true }).map((a) => a.effect.getComputedTiming().endTime)`;
    const lateLine = async ({ page, box }: Awaited<ReturnType<typeof rows>>) => {
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      await slow(page, 5);
      await send(page, [{ op: "stroke", key: "s1", box, ms: 300 }]);
      await expect.poll(async () => (await overlay(page)).stroke, { timeout: 3000 }).toBeDefined();
      const { stroke } = await overlay(page);
      console.log(
        `late line: ${stroke.drawn} of 10 drawn, ${stroke.findMs.toFixed(1)} ms of search, ${stroke.finishMs.toFixed(1)} ms in finish(), ${stroke.elapsedMs.toFixed(1)} ms elapsed`,
      );
      expect(stroke.looked).toBeGreaterThan(0);
      if (process.env.CI_LINUX_RUNNER === "turno-linux-self-hosted") expect(stroke.drawn).toBe(10);
      expect(stroke.findMs).toBeLessThanOrEqual(stroke.elapsedMs);
      expect([0, 10]).toContain(stroke.drawn);
      if (stroke.drawn === 10) {
        const SLICE_EVERY = await page.evaluate<number>(`${GLOBAL}.sliceEvery`);
        // At cutoff the last slice can still use 4 ms plus one last look (5 ms here).
        // longest includes that overrun. Check the separate allowance for filtering the blocks.
        const finishMargin = 5;
        expect(stroke.finishMs).toBeLessThanOrEqual(finishMargin);
        expect(stroke.elapsedMs).toBeLessThanOrEqual(stroke.ms + SLICE_EVERY + stroke.longest + finishMargin);
        expect(Math.max(...(await page.evaluate<number[]>(end)))).toBeGreaterThanOrEqual(70);
      }
      if (stroke.drawn === 0) {
        expect(stroke.finishMs).toBe(0);
        expect(stroke.inView).toBe(0);
        expect(stroke.boxes).toHaveLength(0);
      }
      // Nothing is left queued once the layer is removed.
      await page.evaluate(`window.__held = ${GLOBAL}`);
      await send(page, [{ op: "remove" }]);
      await new Promise((r) => setTimeout(r, 100));
      expect(await page.evaluate("window.__held.strokeScans.size")).toBe(0);
      expect(errors).toEqual([]);
    };
    const one = await rows();
    await lateLine(one);
    await one.page.close();
    const busy = await rows();
    await busy.page.evaluate(
      () =>
        new Promise<void>((ready) => {
          const frame = () => {
            for (const t = performance.now(); performance.now() - t < 12; );
            requestAnimationFrame(frame);
            ready();
          };
          requestAnimationFrame(frame);
        }),
    );
    await lateLine(busy);
    await busy.page.close();
    // The first search has slow blocks to look at; the second has 1,500 empty elements and no slow blocks before its target.
    const top = `<button id="top" style="position: absolute; left: 500px; top: 10px; width: 100px; height: 30px">Top</button>`;
    const two = await rows(top + "<b></b>".repeat(1500) + ROWS);
    await slow(two.page, 5);
    const first = (await two.page.locator("#top").boundingBox())!;
    await send(two.page, [
      { op: "stroke", key: "s1", box: two.box, ms: 2000 },
      { op: "stroke", key: "s1", box: first, ms: 2000 },
    ]);
    await expect.poll(async () => (await overlay(two.page)).stroke?.boxes.at(-1)).toEqual({ x: first.x, y: first.y });
    await new Promise((r) => setTimeout(r, 400));
    expect((await overlay(two.page)).stroke.boxes.at(-1)).toEqual({ x: first.x, y: first.y });
    // Each session orders its own: another session's stroke neither stops this search nor takes its line.
    const both = await rows(top + ROWS);
    await slow(both.page, 5);
    await send(both.page, [
      { op: "stroke", key: "s1", box: both.box, ms: 2000 },
      {
        op: "stroke",
        key: "s2",
        box: first,
        ms: 2000,
        from: { x: 260, y: 590 },
      },
    ]);
    await expect.poll(() => both.page.evaluate(TRACES)).toBe(2);
    await Promise.all([two.page.close(), both.page.close()]);
  });

  it("paints its line of light over the blocks", async () => {
    const { page, box } = await rows();
    await send(page, [{ op: "stroke", key: "s1", box, ms: 4000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(10);
    // The layer's own timer takes the drawing away, so removing the layer clears it.
    expect(await page.evaluate(`${GLOBAL}.timers.has("trace:s1")`)).toBe(true);
    // Every block's line held where it shows most, then row 9's strip read back.
    const held = await page.evaluate(`${TRACE}.getAnimations({ subtree: true }).map((a) => {
      const t = a.effect.getComputedTiming();
      a.pause();
      a.currentTime = t.delay + t.duration * 0.4;
    }).length`);
    expect(held).toBe(22);
    const png = (await page.screenshot({ clip: { x: 14, y: 10 + 9 * 40 - 4, width: 320, height: 34 } })).toString(
      "base64",
    );
    const { fill, bar } = await page.evaluate(async (png) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const c = document.createElement("canvas");
      [c.width, c.height] = [img.width, img.height];
      const g = c.getContext("2d")!;
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let bar = 0;
      for (let i = 0; i < d.length; i += 4) bar = Math.max(bar, d[i + 2]! - d[i]!);
      return { fill: [...g.getImageData(236, 10, 1, 1).data.slice(0, 3)], bar };
    }, png);
    // The default color is #2b59ff: its bar at full strength, its fill 22 percent over white.
    expect(bar).toBeGreaterThan(150);
    expect(fill[0]).toBeLessThan(215);
    expect(fill[2]).toBeGreaterThan(250);
    await page.close();
  });

  it("at visual strokes from the glide on an article of about 8,100 elements, adding no wait to the click", async () => {
    const setup = async (stroke?: "every") => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.setContent(ARTICLE);
      await page.evaluate(() => window.scrollTo(0, 6000));
      // Two links far apart in the lower half of the view, so each click glides and has blocks before it.
      const targets = await page.evaluate(() => {
        const inView = [...document.querySelectorAll("main a")].filter((a) => {
          const r = a.getBoundingClientRect();
          return r.top > 450 && r.bottom < 760;
        });
        for (const [i, a] of [inView[0]!, inView.at(-1)!].entries()) a.id = `t${i}`;
        return document.getElementsByTagName("*").length;
      });
      const waits: number[] = [];
      const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms, waits.push(ms)));
      const cursor = new AgentCursor({ title: "claude-code", sleep, ...(stroke ? { stroke } : {}) });
      const input = new CursorInput(cursor, false);
      const times: number[] = [];
      const finds: { inView: number; drawn: number; looked: number; findMs: number }[] = [];
      const click = async (i: number) => {
        await cursor.begin(page, "s1");
        const t0 = performance.now();
        await input.wrapLocator(page.locator(`#t${i % 2}`), page).click();
        times.push(performance.now() - t0);
        await cursor.end(page, "s1");
        if (stroke) {
          await expect.poll(async () => (await overlay(page)).stroke?.boxes).toBeDefined();
          const { stroke: s } = await overlay(page);
          const box = (await page.locator(`#t${i % 2}`).boundingBox())!;
          // It runs as long as the glide, 360 ms at least. What it drew is checked, not how much of
          // the search fit in that time: one that ends lands on the target, and on a CPU too busy for
          // it to end the stroke draws nothing, as documented.
          expect(s.ms).toBeGreaterThanOrEqual(360);
          if (s.drawn) expect(s.boxes.at(-1)).toEqual({ x: box.x, y: box.y });
          else expect(s).toMatchObject({ inView: 0, boxes: [] });
          finds.push(s);
          await page.evaluate(() => {
            (window as unknown as Record<string, any>).__turnoAgentCursor.stroke = undefined;
          });
        }
      };
      return { page, elements: targets, waits, times, finds, click };
    };
    const plain = await setup();
    const stroked = await setup("every");
    for (let i = 0; i < 12; i++) {
      for (const sample of i % 2 ? [stroked, plain] : [plain, stroked]) await sample.click(i);
    }
    // The same search given the time to end, whatever the machine: the crossed blocks, then the target.
    const { page } = stroked;
    let timed: { drawn: number; looked: number } | undefined;
    {
      const box = (await page.locator("#t0").boundingBox())!;
      await send(page, [{ op: "stroke", key: "s1", box, ms: 4000 }]);
      await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBeGreaterThan(3);
      timed = (await overlay(page)).stroke;
      expect((await overlay(page)).stroke.boxes.at(-1)).toEqual({ x: box.x, y: box.y });
    }
    await plain.page.close();
    await stroked.page.close();
    const pairedMedian = median(stroked.times.map((time, i) => time - plain.times[i]!));
    expect(stroked.elements).toBeGreaterThan(7600);
    expect(stroked.elements).toBeLessThan(8600);
    // The same glides, so the same waits: the stroke adds none (its search runs during the glide).
    expect(stroked.waits).toEqual(plain.waits);
    expect(stroked.waits.every((ms) => ms > 0)).toBe(true);
    const done = stroked.finds.filter((f) => f.drawn);
    expect(done.some((f) => f.drawn > 3)).toBe(true);
    expect(timed?.looked).toBeLessThanOrEqual(4000);
    expect(Math.max(...stroked.finds.map((f) => f.looked))).toBeLessThanOrEqual(4000);
    const find = stroked.finds.map((f) => f.findMs);
    console.log(
      `stroke on ${stroked.elements} elements: ${done.length} of 12 drawn in the glide, ${timed?.looked} looked at with time to end, find ${Math.min(...find).toFixed(1)} to ${Math.max(...find).toFixed(1)} ms (median ${median(find).toFixed(1)}); click median ${median(plain.times).toFixed(0)} ms plain, ${median(stroked.times).toFixed(0)} ms stroked, paired median ${pairedMedian.toFixed(3)} ms`,
    );
    expect(pairedMedian).toBeLessThanOrEqual(glideBudget);
  });

  it("at balanced strokes the first action after each page load alone, and neither click waits on its search (7,990 elements)", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.route("http://article.test/**", (r) => r.fulfill({ contentType: "text/html", body: ARTICLE }));
    const order = [
      ["plain", new BrowserDrawnCursor({ title: "claude-code", light: true })],
      ["stroked", new BrowserDrawnCursor({ title: "claude-code", light: true, stroke: "first" })],
    ] as const;
    const m = { plain: [[], []] as number[][], stroked: [[], []] as number[][] };
    const waits = { plain: [[], []] as number[][], stroked: [[], []] as number[][] };
    const searches: { findMs: number; longest: number }[] = [];
    for (let i = 0; i < 10; i++) {
      for (const [name, cursor] of i % 2 ? [...order].reverse() : order) {
        await page.goto(`http://article.test/${i}${name}`);
        await page.evaluate(ARTICLE_TARGET);
        // How long each press and release waited in the page before its handler ran.
        await page.evaluate(() => {
          const w = window as unknown as { __waits: number[] };
          w.__waits = [];
          for (const type of ["mousedown", "mouseup"])
            addEventListener(type, (e) => w.__waits.push(performance.now() - e.timeStamp), true);
        });
        // A search of 8 ms a block: done in one task it would hold the page well over 50 ms.
        await slow(page, 8);
        const click = new CursorInput(cursor, false).wrapLocator(page.locator("#t0"), page);
        await cursor.begin(page, "s1");
        for (const times of m[name]) {
          const t0 = performance.now();
          await click.click();
          times.push(performance.now() - t0);
        }
        await cursor.end(page, "s1");
        if (name === "stroked") {
          // One stroke for the page load, of 320 ms, though it clicked twice; the box is Chrome's, not the page's.
          await expect.poll(async () => (await overlay(page)).stroke).toBeDefined();
          expect(await overlay(page)).toMatchObject({ strokes: 1, stroke: { ms: 320 }, ring: false });
          searches.push((await overlay(page)).stroke);
        }
        // Each click's press and release, in order: its input wait is theirs added.
        const w = await page.evaluate(() => (window as unknown as { __waits: number[] }).__waits);
        expect(w).toHaveLength(4);
        for (const k of [0, 1]) waits[name][k]!.push(w[2 * k]! + w[2 * k + 1]!);
      }
    }
    await page.close();
    const f = (xs: number[]) =>
      `${median(xs).toFixed(1)} (${Math.min(...xs).toFixed(1)} to ${Math.max(...xs).toFixed(1)})`;
    console.log(
      `balanced, 8 ms a block: first click median ${f(m.plain[0]!)} ms plain, ${f(m.stroked[0]!)} ms stroked; second ${f(m.plain[1]!)} ms plain, ${f(m.stroked[1]!)} ms stroked; input wait in the page, first ${f(waits.plain[0]!)} plain, ${f(waits.stroked[0]!)} stroked, second ${f(waits.plain[1]!)} plain, ${f(waits.stroked[1]!)} stroked; search ${f(searches.map((s) => s.findMs))} ms, longest slice ${f(searches.map((s) => s.longest))} ms`,
    );
    // What the design promises, measured in the page, so the noise in a click's own time on a busy
    // machine does not count (the click medians above are logged, not bounded). A slice is 4 ms and
    // then one element at most, here 8 ms more, with a margin for a busy machine: a search in one
    // task, or in longer slices, is well over it.
    const slice = 4 + 8 + 20;
    expect(median(searches.map((s) => s.longest))).toBeLessThan(slice);
    // The stroke goes once the first click's input is in, and the second click's press and release
    // come while it searches: each waits at most the slice it arrives in, not the search.
    for (const k of [0, 1]) expect(median(waits.stroked[k]!)).toBeLessThan(2 * slice + 10);
  }, 120_000);

  it("at balanced a first click that loads another page strokes neither, and that page's own first action strokes once", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    const linked = ROWS.replace(
      /<button id="target"([^>]*)>Go<\/button>/,
      `<a id="target" href="http://nav.test/b"$1>Go</a>`,
    );
    await page.route("http://nav.test/**", (r) =>
      r.fulfill({ contentType: "text/html", body: r.request().url().endsWith("/b") ? ROWS : linked }),
    );
    await page.goto("http://nav.test/a");
    const cursor = new BrowserDrawnCursor({ title: "claude-code", light: true, stroke: "first" });
    const act = async () => {
      await cursor.begin(page, "s1");
      await new CursorInput(cursor, false).wrapLocator(page.locator("#target"), page).click();
      await cursor.end(page, "s1");
    };
    await act();
    expect(page.url()).toBe("http://nav.test/b");
    // The stroke read on page A reaches page B's layer, which drops it.
    await expect.poll(() => page.evaluate("'__turnoAgentCursor' in window")).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    expect((await overlay(page)).strokes).toBe(0);
    await act();
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(10);
    expect((await overlay(page)).strokes).toBe(1);
    await page.close();
  });

  it("drops a queued stroke when motion is reduced before its first scan", async () => {
    const { page, box } = await rows();
    await page.evaluate("window.requestIdleCallback = run => { window.pendingScan = run; return 1 }");
    await send(page, [
      { op: "ring", key: "s1", box, kind: "click", after: 5000 },
      { op: "stroke", key: "s1", box, ms: 5000 },
    ]);
    expect(await overlay(page)).toEqual({ strokes: 1, ring: false });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => page.evaluate(`${GLOBAL}.reduced`)).toBe(true);
    await page.evaluate("window.pendingScan({didTimeout:false,timeRemaining:()=>50})");
    expect(await overlay(page)).toEqual({ strokes: 1, ring: true });
    expect(await page.evaluate(TRACES)).toBe(0);
    await page.close();
  });

  it("removes active strokes and click trails when motion is reduced", async () => {
    const { page, box } = await rows();
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(() => page.evaluate(TRACES)).toBe(1);
    await send(page, [{ op: "ripple", key: "s1", x: 260, y: 435, trail: box }]);
    const active = `${GLOBAL}.shell.querySelectorAll(":scope > .trace, :scope > .seg").length`;
    expect(await page.evaluate(active)).toBe(2);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => page.evaluate(`${GLOBAL}.reduced`)).toBe(true);
    expect(await page.evaluate(active)).toBe(0);
    expect(await page.evaluate(`${GLOBAL}.timers.has("trace:s1")`)).toBe(false);
    await page.close();
  });

  it("with reduced motion runs no stroke and shows the ring at once", async () => {
    const { page, box } = await rows();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await send(page, [
      { op: "ring", key: "s1", box, kind: "click", after: 240 },
      { op: "stroke", key: "s1", box, ms: 300 },
    ]);
    expect(await overlay(page)).toEqual({ strokes: 0, ring: true });
    await page.close();
  });
});
