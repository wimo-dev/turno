import { type Browser, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserDrawnCursor } from "../src/agent-cursor-cdp.js";
import type { OverlayDoing } from "../src/agent-cursor-overlay.js";
import { AgentCursor } from "../src/agent-cursor.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The notch against a real Chrome (headless): what it says, where along the edge it
 * settles, how it keeps off the target and the page's controls, when it looks for its place again,
 * and that it adds nothing to the document but its one host.
 */

const reason = chromeUnavailable();

/** The signs in the notch now: its orbs and the thinking dots. */
const signs = (page: Page) =>
  page.evaluate(() => {
    const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
    return { orbs: p.notch.el.querySelectorAll(".orb").length, dots: p.notch.el.querySelectorAll(".dots i").length };
  });

/** The boxes of the page's buttons, read in the page's own world. */
const buttons = (page: Page) =>
  page.evaluate(
    "[...document.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })",
    undefined,
    { isolatedContext: false },
  ) as Promise<{ left: number; right: number; top: number; bottom: number }[]>;

/** A row of buttons along the top, from `from` to `to` (CSS pixels). */
const row = (from: number, to: number, top = 0) =>
  Array.from(
    { length: Math.floor((to - from) / 60) },
    (_, i) =>
      `<button style="position:absolute;left:${from + i * 60}px;top:${top}px;width:56px;height:40px;margin:0">b${i}</button>`,
  ).join("");

describe.skipIf(reason)(`the notch with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let home: Sandbox;
  let browser: Browser;
  beforeAll(async () => {
    home = sandbox();
    browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
  });
  afterAll(async () => {
    await browser?.close();
    home?.cleanup();
  });

  it("names the identity from the middle of the top edge, and adds nothing else to the document", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch: true });
    await cursor.begin(page, "s1");
    const { notch: drawn, badge } = (await cursor.send(page, []))!.state;
    const notch = drawn!;
    expect(badge).toBe("work");
    expect(notch.solo).toBe(false);
    expect(Math.abs(notch.left * 2 + notch.width - 800)).toBeLessThanOrEqual(1);
    expect(await signs(page)).toEqual({ orbs: 1, dots: 0 });
    const seen = await page.evaluate(
      "({ children: [...document.documentElement.children].map((e) => e.tagName), sheets: document.adoptedStyleSheets.length, fonts: document.fonts.size })",
      undefined,
      { isolatedContext: false },
    );
    expect(seen).toEqual({ children: ["HEAD", "BODY", "TURNO-AGENT-CURSOR"], sheets: 0, fonts: 0 });
    await page.close();
  });

  it("shows two orbs and the agent with the count when another session is at work, and dots while thinking", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch: true });
    await cursor.begin(page, "s1");
    await cursor.begin(undefined, "s2");
    expect((await cursor.send(page, [], "s1"))!.state.badge).toBe("work · Claude Code +1");
    expect(await signs(page)).toEqual({ orbs: 2, dots: 0 });
    await cursor.end(undefined, "s2");
    await cursor.end(page, "s1");
    await expect.poll(async () => (await cursor.send(page, [], "s1"))!.state.badge).toBe("Thinking");
    expect(await signs(page)).toEqual({ orbs: 1, dots: 3 });
    await page.close();
  });

  it("hangs where it covers no control, as near the middle as it gets", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent(`<body style="margin:0">${row(240, 560)}</body>`);
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch: true });
    await cursor.begin(page, "s1");
    const { notch: drawn, badge } = (await cursor.send(page, []))!.state;
    const notch = drawn!;
    expect(badge).toBe("work");
    expect(notch.low).toBe(false);
    // Clear of every button, and at the free spot nearest the middle (the spots go out by 6 %).
    for (const b of await buttons(page)) expect(notch.left + notch.width <= b.left || notch.left >= b.right).toBe(true);
    expect(notch.left).toBeGreaterThanOrEqual(536);
    expect(notch.left).toBeLessThan(536 + 48);
    await page.close();
  });

  it("slides to the right of the target under it, or to the left where the right has no room", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch: true });
    await cursor.begin(page, "s1");
    const at = (await cursor.send(page, []))!.state.notch!;
    await cursor.ring(page, { x: at.left, y: 4, width: 40, height: 20 });
    const right = (await cursor.send(page, []))!.state.notch!;
    expect(right.left).toBeGreaterThanOrEqual(at.left + 40 + 16);
    // A target that reaches the right edge: the notch goes to its left.
    await cursor.ring(page, { x: 380, y: 4, width: 420, height: 20 });
    const left = (await cursor.send(page, []))!.state.notch!;
    expect(left.left + left.width).toBeLessThanOrEqual(380 - 16);
    await page.close();
  });

  it("where the whole top band is controls, a wide notch hangs from the bottom edge and the bare orb stays at the top", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent(`<body style="margin:0">${row(0, 840)}</body>`);
    const cursor = new BrowserDrawnCursor({ title: "claude-code", identity: "work", light: true, notch: true });
    await cursor.begin(page, "s1");
    const orb = await page.evaluate(() => (window as unknown as Record<string, any>).__turnoAgentCursor.notch.low);
    expect(orb).toBe(false);
    await cursor.setPaused([page], true, { kind: "step", page });
    const wide = await page.evaluate(() => {
      const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
      return { low: p.notch.low, solo: p.notch.solo, words: p.notch.words };
    });
    expect(wide).toEqual({ low: true, solo: false, words: "Your turn" });
    await cursor.setPaused([page], false);
    await page.close();
  });

  it("looks for its place again when a scroll ends and when the window is resized", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent(`<body style="margin:0;height:3000px">${row(240, 560, 0)}</body>`);
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch: true });
    await cursor.begin(page, "s1");
    const before = (await cursor.send(page, []))!.state.notch!;
    expect(before.left + before.width / 2).not.toBe(400);
    // The buttons scroll away: once the scroll ends, the middle is free.
    await page.evaluate(
      "new Promise((r) => { addEventListener('scrollend', () => r(), { once: true }); scrollTo(0, 600); })",
      undefined,
      { isolatedContext: false },
    );
    const scrolled = (await cursor.send(page, []))!.state.notch!;
    expect(Math.abs(scrolled.left + scrolled.width / 2 - 400)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 600, height: 400 });
    await page.waitForFunction(() => innerWidth === 600);
    // A resize is looked at once it settles.
    const middle = async () => {
      const n = (await cursor.send(page, []))!.state.notch!;
      return Math.abs(n.left + n.width / 2 - 300);
    };
    await expect.poll(middle).toBeLessThanOrEqual(1);
    await page.close();
  });

  it("says what each call does: the host it opens, reading, the element it clicks, the field it types into, a sign-in", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch: true });
    const seen = async (doing?: OverlayDoing) => {
      await cursor.begin(page, "s1", undefined, false, doing);
      const words = (await cursor.send(page, []))!.state.badge;
      const marks = await page.evaluate(() => {
        const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
        return [".orb", ".lock", ".line", ".bars i", ".caret"].map((s) => p.notch.el.querySelectorAll(s).length);
      });
      await cursor.end(page, "s1");
      return { words, marks };
    };
    expect(await seen({ kind: "open", object: "example.org" })).toEqual({
      words: "Opening · example.org",
      marks: [1, 0, 1, 0, 0],
    });
    expect(await seen({ kind: "back", object: "" })).toEqual({ words: "Going back", marks: [1, 0, 1, 0, 0] });
    expect(await seen({ kind: "read", object: "" })).toEqual({ words: "Reading the page", marks: [1, 0, 0, 3, 0] });
    expect(await seen({ kind: "click", object: "Search" })).toEqual({
      words: "Clicking · Search",
      marks: [1, 0, 0, 0, 0],
    });
    expect(await seen({ kind: "type", object: "Email" })).toEqual({ words: "Typing · Email", marks: [1, 0, 0, 0, 1] });
    expect(await seen({ kind: "login", object: "" })).toEqual({
      words: "Signing in · the agent never sees the password",
      marks: [0, 1, 0, 0, 0],
    });
    expect((await seen({ kind: "login", object: "passkey" })).words).toBe(
      "Signing in · the agent never sees the passkey",
    );
    // A call the notch has no words for: the identity.
    expect((await seen()).words).toBe("work");
    await page.close();
  });

  it("says the server's rule for handing back, what the step asks, and why a session looks stuck", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch: true });
    await cursor.begin(page, "s1");
    const words = async () => (await cursor.send(page, [], "s1"))!.state.badge;
    const ring = () =>
      page.evaluate(() => {
        const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
        return p.notch.count ? Math.round(p.notch.count.currentTime) : null;
      });
    // An automatic pause: the ring counts the 5 s down and starts over on the person's input.
    await cursor.setPaused([page], true, undefined, { idleMs: 5_000 });
    expect(await words()).toBe("You have the controls · The agent goes on 5 s after your last input.");
    await expect.poll(ring).toBeGreaterThan(300);
    await page.mouse.click(10, 300);
    expect(await ring()).toBeLessThan(300);
    // Reduced motion turned on while it counts: it stops, full.
    const playing = () =>
      page.evaluate(() => (window as unknown as Record<string, any>).__turnoAgentCursor.notch.count?.playState ?? null);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(playing).not.toBe("running");
    await page.emulateMedia({ reducedMotion: null });
    await cursor.setPaused([page], false);
    // Their own pause: no ring, and the agent waits for them.
    await cursor.setPaused([page], true);
    expect(await words()).toBe("You have the controls · The agent waits until you hand it back.");
    expect(await ring()).toBeNull();
    await cursor.setPaused([page], false);
    await cursor.setPaused([page], true, { kind: "last-click", page }, { text: "Send the form" });
    expect(await words()).toBe("The last click is yours · Send the form · the agent goes on once you have clicked.");
    await cursor.setPaused([page], false);
    await cursor.setStuck("s1", { target: "Search", count: 3 });
    expect(await words()).toBe("Looks stuck · Search: the same step failed 3 times in a row.");
    await page.close();
  });

  it("says a flow is being recorded with its steps, and once a run ends, its steps and seconds", {
    timeout: 60_000,
  }, async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch: true });
    const words = async () => (await cursor.send(page, [], "s1"))!.state.badge;
    const marks = (sel: string) =>
      page.evaluate(
        (s) => (window as unknown as Record<string, any>).__turnoAgentCursor.notch.el.querySelectorAll(s).length,
        sel,
      );
    // The red dot, and the step under what the call does.
    await cursor.begin(page, "s1", undefined, false, { kind: "click", object: "Send" });
    await cursor.setRecording("s1", 2);
    expect(await words()).toBe("Clicking · Send · Recording a flow · 2 steps");
    expect(await marks(".rd")).toBe(1);
    await cursor.setRecording("s1", undefined);
    await cursor.end(page, "s1");
    // 20 s with no call: the run ended.
    await expect.poll(words, { timeout: 25_000, interval: 1_000 }).toMatch(/^Done · 1 step · \d+ s$/);
    expect(await marks(".check")).toBe(1);
    await page.close();
  });

  it("is not built without it: the badge alone, one sheet, no listener, and none of its facts drawn", async () => {
    const read = async (notch: boolean) => {
      const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
      await page.setContent("<p>a page</p>");
      // What the overlay adds to the window, counted in its own world before its first batch.
      await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        const add = window.addEventListener;
        const types: string[] = [];
        w.__adds = types;
        window.addEventListener = function (this: Window, type: string, ...rest: unknown[]) {
          types.push(type);
          return (add as (...a: unknown[]) => void).call(this, type, ...rest);
        } as typeof add;
      });
      const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0, notch });
      await cursor.begin(page, "s1", undefined, false, { kind: "click", object: "Go" });
      await cursor.setPaused([page], true, { kind: "step", page }, { text: "Read the heading.", idleMs: 5000 });
      await cursor.setStuck("s1", { target: "Gone", count: 3 });
      const seen = await page.evaluate(() => {
        const w = window as unknown as Record<string, any>;
        const p = w.__turnoAgentCursor;
        return {
          notch: p.notch !== undefined,
          sheets: p.root.adoptedStyleSheets.length,
          notches: p.root.querySelectorAll(".notch").length,
          badges: p.root.querySelectorAll(".badge > .dot").length,
          adds: w.__adds,
        };
      });
      const { badge } = (await cursor.send(page, []))!.state;
      await page.close();
      return { ...seen, badge };
    };
    expect(await read(false)).toEqual({ notch: false, sheets: 1, notches: 0, badges: 1, adds: [], badge: "your turn" });
    // With it, the notch takes the badge's place, with its own sheet and the listeners it needs.
    const on = await read(true);
    expect(on).toMatchObject({ notch: true, sheets: 2, notches: 1, badges: 0, badge: "Your turn · Read the heading." });
    expect(on.adds).toEqual(["resize", "scrollend", "pointerdown", "keydown", "wheel"]);
  });
});
