import { describe, expect, it } from "vitest";
import {
  DATADOME_DROP_X,
  DATADOME_DROP_Y,
  datadomeCheckShowing,
  solveDatadome,
  waitDatadomeCheck,
} from "../src/datadome.js";
import { perimeterxHoldMs, readPerimeterxButton, solvePerimeterx } from "../src/perimeterx.js";

/**
 * The DataDome slide and the PerimeterX hold, played on a page stand-in: the pointer records every
 * move and the page answers the readers. The real Chrome runs are in act-chrome.test.ts.
 */

interface Drag {
  down: boolean;
  x: number;
  y: number;
}

/** A page stand-in whose `evaluate` answers from the script it is given and a mutable state. */
function fakePage(scripts: (script: unknown) => unknown) {
  const drags: Drag[] = [];
  let down = false;
  const mouse = {
    move: async (x: number, y: number) => drags.push({ down, x, y }),
    down: async () => {
      down = true;
    },
    up: async () => {
      down = false;
      drags.push({ down, x: drags.at(-1)?.x ?? 0, y: drags.at(-1)?.y ?? 0 });
    },
  };
  return { page: { evaluate: async (script: unknown) => scripts(script), mouse } as never, mouse, drags };
}

const input = { remember: () => undefined } as never;

describe("the DataDome slide", () => {
  it("drops the slider 22.5 px right of the target and 3 px lower", () => {
    expect(DATADOME_DROP_X).toBe(22.5);
    expect(DATADOME_DROP_Y).toBe(3);
  });

  it("drags from the slider's centre to the target's, then waits for the frame to go", async () => {
    const slide = { from: { x: 100, y: 200 }, to: { x: 300, y: 210 } };
    // The page shows the DataDome frame until the pointer is lifted, as the real one does when the
    // slide lands on its target.
    let showing = true;
    let down = false;
    const drags: Drag[] = [];
    const mouse = {
      move: async (x: number, y: number) => drags.push({ down, x, y }),
      down: async () => {
        down = true;
      },
      up: async () => {
        down = false;
        showing = false;
        drags.push({ down, x: drags.at(-1)?.x ?? 0, y: drags.at(-1)?.y ?? 0 });
      },
    };
    const page = {
      evaluate: async (script: unknown) => (String(script).includes("captcha-delivery.com") ? showing : true),
      mouse,
    } as never;
    const outcome = await solveDatadome({ page, slide, input, timeoutMs: 2_000 });
    expect(outcome.state).toBe("passed");
    const held = drags.filter((d) => d.down);
    expect(held.length).toBeGreaterThan(5);
    // The drag starts on the slider's centre and ends on the target's drop.
    const last = held.at(-1)!;
    expect(Math.abs(last.x - (300 + DATADOME_DROP_X))).toBeLessThanOrEqual(6);
    expect(Math.abs(last.y - (210 + DATADOME_DROP_Y))).toBeLessThanOrEqual(6);
  });

  it("does not drag when the slide is not on the page", async () => {
    const { page, drags } = fakePage(() => null);
    const outcome = await solveDatadome({ page, input, slide: undefined, timeoutMs: 100 });
    expect(outcome.state).toBe("unchanged");
    expect(drags).toEqual([]);
  });
});

describe("the PerimeterX hold", () => {
  it("holds at least a second without a progress state, and reaches the cap in one stretch", () => {
    expect(perimeterxHoldMs(0)).toBe(1_000);
    // A ring at 0.5 a second takes 180 s to reach 90, and the caller's cap cuts it short.
    expect(perimeterxHoldMs(50, 1_000)).toBe(1_000);
    expect(perimeterxHoldMs(80, 2_000)).toBe(1_000);
    expect(perimeterxHoldMs(100, 2_000)).toBe(250);
    // At the cap, it lets go 150 to 250 ms later.
    expect(perimeterxHoldMs(95, 2_000)).toBeLessThanOrEqual(250);
    expect(perimeterxHoldMs(95, 2_000)).toBeGreaterThanOrEqual(150);
  });

  it("presses the button, reads the state, and releases once the page says it passed", async () => {
    let passes = false;
    const widget = { x: 10, y: 20, width: 120, height: 40 };
    const { page, drags } = fakePage((script) => {
      const text = String(script);
      if (text.includes("getBoundingClientRect")) return passes ? undefined : widget;
      return { value: 0, done: passes };
    });
    const button = await readPerimeterxButton(page);
    expect(button).toEqual({ box: widget, state: { value: 0, done: false } });
    // The page finishes the check after the first stretch of the hold.
    setTimeout(() => {
      passes = true;
    }, 50);
    const outcome = await solvePerimeterx({ page, input, button, capMs: 3_000, timeoutMs: 500 });
    expect(outcome.state).toBe("passed");
    expect(drags.some((d) => d.down)).toBe(true);
  });

  it("does nothing when the widget is not there", async () => {
    const { page, drags } = fakePage(() => undefined);
    const outcome = await solvePerimeterx({ page, input, capMs: 100, timeoutMs: 100 });
    expect(outcome.state).toBe("asked-again");
    expect(drags).toEqual([]);
  });
});

describe("DataDome's device check", () => {
  it("is not showing when the page carries no interstitial frame", async () => {
    const { page } = fakePage(() => false);
    expect(await datadomeCheckShowing(page)).toBe(false);
  });

  it("ends when the check's frame leaves, and hangs on a page that closes", async () => {
    let showing = true;
    const page = {
      isClosed: () => false,
      url: () => "https://example.com/",
      evaluate: async () => showing,
    } as never;
    const pending = waitDatadomeCheck(page, { timeoutMs: 2_000, pollMs: 10 });
    setTimeout(() => {
      showing = false;
    }, 30);
    expect(await pending).toEqual({ state: "checked" });
    const closed = { isClosed: () => true, url: () => "", evaluate: async () => true } as never;
    expect((await waitDatadomeCheck(closed, { timeoutMs: 200, pollMs: 10 })).state).toBe("hang");
  });
});
