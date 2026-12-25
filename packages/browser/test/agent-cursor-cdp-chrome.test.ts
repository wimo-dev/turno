import { type Browser, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserDrawnCursor } from "../src/agent-cursor-cdp.js";
import { AgentCursor } from "../src/agent-cursor.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The agent cursor Chrome draws (`cursor: "auto"`), against a real Google Chrome (headless): the
 * highlight is painted (a screenshot shows it), hidden for the model's screenshot, and the page
 * gets no element and sees no mutation.
 */

const reason = chromeUnavailable();

describe.skipIf(reason)(`the browser-drawn cursor with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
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

  it("paints the target's highlight above the page, hides it for the screenshot, and adds nothing to the page", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await page.setContent(
      `<button id="b" style="position:absolute;left:100px;top:100px;width:120px;height:40px">Go</button>
       <script>window.added = 0; new MutationObserver((r) => { for (const m of r) window.added += m.addedNodes.length; }).observe(document.documentElement, { childList: true, subtree: true, attributes: true });</script>`,
    );
    const cursor = new BrowserDrawnCursor({ title: "claude-code" });
    const plain = await page.screenshot();
    await cursor.begin(page, "s1");
    await cursor.ring(page, { x: 100, y: 100, width: 120, height: 40 });
    const ringed = await page.screenshot();
    expect(ringed.equals(plain)).toBe(false);
    const hidden = await cursor.hiddenDuring(page, () => page.screenshot());
    expect(hidden.equals(plain)).toBe(true);
    // Back after the screenshot, and gone when the call ends.
    expect((await page.screenshot()).equals(plain)).toBe(false);
    await cursor.end(page, "s1");
    expect((await page.screenshot()).equals(plain)).toBe(true);
    const seen = await page.evaluate(
      "({ added: window.added, children: [...document.documentElement.children].map((e) => e.tagName) })",
      undefined,
      { isolatedContext: false },
    );
    expect(seen).toEqual({ added: 0, children: ["HEAD", "BODY"] });
    await page.close();
  });

  it("with light, adds the edge light alone to the page and hides it with the highlight for the screenshot", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await page.setContent(
      `<button id="b" style="position:absolute;left:100px;top:100px;width:120px;height:40px">Go</button>`,
    );
    const cursor = new BrowserDrawnCursor({
      title: "claude-code",
      light: true,
      palette: ["#0B7A5E", "#2EA8C9", "#8FD66A"],
    });
    const plain = await page.screenshot();
    await cursor.begin(page, "s1");
    await cursor.ring(page, { x: 100, y: 100, width: 120, height: 40 });
    // The overlay's state lives in the utility world, where page.evaluate runs by default.
    const drawn = await page.evaluate(async () => {
      const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
      // Once its fade in is over, the light is fully shown.
      await Promise.all(p.halo.getAnimations().map((a: Animation) => a.finished));
      return {
        shown: getComputedStyle(p.halo).opacity,
        only: p.shell.classList.contains("only"),
        on: p.shell.classList.contains("on"),
        colors: [1, 2, 3].map((i) => p.halo.style.getPropertyValue(`--l${i}`)),
        badge: getComputedStyle(p.badge).display,
        arrows: getComputedStyle(p.layer).display,
      };
    });
    expect(drawn).toEqual({
      shown: "1",
      only: true,
      on: true,
      colors: ["#0B7A5E", "#2EA8C9", "#8FD66A"],
      badge: "none",
      arrows: "none",
    });
    const hidden = await cursor.hiddenDuring(page, () => page.screenshot());
    expect(hidden.equals(plain)).toBe(true);
    await cursor.end(page, "s1");
    await page.close();
  });

  it("with light, says in sun and words when it is the person's turn and when they have the controls", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await page.setContent("<p>a page</p>");
    const cursor = new BrowserDrawnCursor({
      title: "claude-code",
      light: true,
      palette: ["#0B7A5E", "#2EA8C9", "#8FD66A"],
    });
    const read = () =>
      page.evaluate(async () => {
        const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
        await Promise.all(p.halo.getAnimations().map((a: Animation) => a.finished));
        return {
          badge: getComputedStyle(p.badge).display === "none" ? "" : p.badgeText.textContent,
          colors: [1, 2, 3].map((i) => p.halo.style.getPropertyValue(`--l${i}`)),
          shown: getComputedStyle(p.halo).opacity,
          turning: p.turn?.playState === "running",
        };
      });
    // A step waits for the person on a page the agent has not worked in yet: it gets the light.
    await cursor.setPaused([page], true, { kind: "step", page });
    expect(await read()).toEqual({ badge: "your turn", colors: Array(3).fill("#F5B93A"), shown: "1", turning: false });
    await cursor.setPaused([page], false);
    // The person takes the controls: a faint sun, still, and the badge says so.
    await cursor.setPaused([page], true);
    expect(await read()).toEqual({
      badge: "you have the controls",
      colors: Array(3).fill("#F5B93A"),
      shown: "0.45",
      turning: false,
    });
    await cursor.setPaused([page], false);
    // With reduced motion the step's light arrives with no flash: the still sun and the badge.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await cursor.setPaused([page], true, { kind: "step", page });
    const still = await page.evaluate(() => {
      const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
      return { animations: p.halo.getAnimations().length, badge: p.badgeText.textContent };
    });
    expect(still).toEqual({ animations: 0, badge: "your turn" });
    await cursor.setPaused([page], false);
    await page.close();
  });

  it("with light, says in red and words when a session looks stuck, pulsing without turning", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await page.setContent("<p>a page</p>");
    const cursor = new BrowserDrawnCursor({
      title: "claude-code",
      light: true,
      palette: ["#0B7A5E", "#2EA8C9", "#8FD66A"],
    });
    const read = () =>
      page.evaluate(() => {
        const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
        return {
          badge: getComputedStyle(p.badge).display === "none" ? "" : p.badgeText.textContent,
          colors: [1, 2, 3].map((i) => p.halo.style.getPropertyValue(`--l${i}`)),
          pulse: p.halo
            .getAnimations()
            .filter((a: Animation) => a instanceof CSSAnimation)
            .map((a: CSSAnimation) => a.animationName),
          turning: p.turn?.playState === "running",
        };
      });
    await cursor.begin(page, "s1");
    await cursor.end(page, "s1");
    await cursor.setStuck("s1");
    expect(await read()).toEqual({
      badge: "looks stuck",
      colors: Array(3).fill("#D23C3C"),
      pulse: ["breathe"],
      turning: false,
    });
    // A call of that session works: the light goes back to the agent's, and the badge away.
    await cursor.setStuck(undefined);
    expect((await read()).badge).toBe("");
    // With reduced motion the red edge stands still, and the badge stays.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await cursor.setStuck("s1");
    expect(await read()).toEqual({ badge: "looks stuck", colors: Array(3).fill("#D23C3C"), pulse: [], turning: false });
    await page.close();
  });

  it("with light, turns slowly and breathes between calls while the agent thinks", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setContent("<p>a page</p>");
    const cursor = new BrowserDrawnCursor({
      title: "claude-code",
      light: true,
      palette: ["#0B7A5E", "#2EA8C9", "#8FD66A"],
    });
    const read = () =>
      page.evaluate(() => {
        const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
        return {
          thinking: p.shell.classList.contains("thinking"),
          rate: Math.round((p.turn?.playbackRate ?? 0) * 1000) / 1000,
          pulse: p.halo
            .getAnimations()
            .filter((a: Animation) => a instanceof CSSAnimation)
            .map((a: CSSAnimation) => a.animationName),
          turning: p.turn?.playState === "running",
        };
      });
    const thinks = () =>
      page.waitForFunction(() =>
        (window as unknown as Record<string, any>).__turnoAgentCursor?.shell.classList.contains("thinking"),
      );
    await cursor.begin(page, "s1");
    expect(await read()).toEqual({ thinking: false, rate: 1, pulse: [], turning: true });
    await cursor.end(page, "s1");
    await thinks();
    expect(await read()).toEqual({ thinking: true, rate: 0.458, pulse: ["breathe"], turning: true });
    // The next call: at work again, at full speed.
    await cursor.begin(page, "s1");
    expect(await read()).toEqual({ thinking: false, rate: 1, pulse: [], turning: true });
    // With reduced motion, thinking stands still: no turn, no breath.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await cursor.end(page, "s1");
    await thinks();
    expect(await read()).toMatchObject({ thinking: true, pulse: [], turning: false });
    await page.close();
  });

  it("with light, hides the light for the model's screenshot after the viewer left while the agent thinks", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await page.setContent("<p>a page</p>");
    let watched = true;
    const cursor = new BrowserDrawnCursor({ title: "claude-code", light: true, watched: () => watched });
    const shown = () =>
      page.evaluate(() => {
        const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
        return { thinking: p.shell.classList.contains("thinking"), hidden: p.host.style.visibility === "hidden" };
      });
    await cursor.begin(page, "s1");
    await cursor.end(page, "s1");
    await page.waitForFunction(() =>
      (window as unknown as Record<string, any>).__turnoAgentCursor?.shell.classList.contains("thinking"),
    );
    // The viewer leaves; the next call draws nothing, and the page still shows the thinking light.
    watched = false;
    await cursor.begin(page, "s1");
    expect(await shown()).toEqual({ thinking: true, hidden: false });
    expect(await cursor.hiddenDuring(page, shown)).toEqual({ thinking: true, hidden: true });
    expect((await shown()).hidden).toBe(false);
    // The hide carries nothing else: a session stuck while no one watches stays undrawn.
    await cursor.setStuck("s1");
    await cursor.hiddenDuring(page, async () => {});
    expect(
      await page.evaluate(() =>
        (window as unknown as Record<string, any>).__turnoAgentCursor.shell.classList.contains("stuck"),
      ),
    ).toBe(false);
    // A document with no layer (the page navigated) gets none for the shot.
    await page.goto("data:text/html,<p>another page</p>");
    await cursor.hiddenDuring(page, async () => {});
    expect(await page.evaluate(() => "__turnoAgentCursor" in window)).toBe(false);
    await page.close();
  });

  it("at fast, shows a person's turn as a still sun with its badge, and nothing while the agent works", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", personOnly: true, maxGlideMs: 0 });
    await cursor.begin(page, "s1");
    await cursor.end(page, "s1");
    expect(await page.evaluate(() => "__turnoAgentCursor" in window)).toBe(false);
    await cursor.setPaused([page], true, { kind: "step", page });
    const seen = await page.evaluate(() => {
      const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
      return {
        badge: getComputedStyle(p.badge).display === "none" ? "" : p.badgeText.textContent,
        arrows: getComputedStyle(p.layer).display,
        animations: p.halo.getAnimations().filter((a: Animation) => a instanceof CSSAnimation).length,
        turning: p.turn?.playState === "running",
      };
    });
    expect(seen).toEqual({ badge: "your turn", arrows: "none", animations: 0, turning: false });
    // The person is done: the layer leaves the page, and the next calls add nothing back.
    await cursor.setPaused([page], false);
    await cursor.begin(page, "s1");
    await cursor.end(page, "s1");
    expect(
      await page.evaluate(() => ({
        global: (window as unknown as Record<string, unknown>).__turnoAgentCursor !== undefined,
        hosts: document.documentElement.children.length,
      })),
    ).toEqual({ global: false, hosts: 2 });
    await page.close();
  });
});
