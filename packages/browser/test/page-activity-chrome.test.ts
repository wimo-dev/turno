import { type Server, createServer } from "node:http";
import { type Browser, type CDPSession, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PageActivity } from "../src/page-activity.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The person's own input in the agent's window, against a real Google Chrome (headless): trusted
 * clicks, keys and scrolls after the agent's call count, in the top document and in frames, of
 * another site too, a frame that appeared after the last read included; a page script's synthetic
 * events and the focus it moves do not, and the page cannot see the listeners.
 */

const reason = chromeUnavailable();

describe.skipIf(reason)(`page activity with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let home: Sandbox;
  let browser: Browser;
  beforeAll(async () => {
    home = sandbox();
    browser = await chromium.launch({
      channel: "chrome",
      headless: true,
      chromiumSandbox: true,
      env: chromeEnv(home.env),
    });
  });
  afterAll(async () => {
    await browser?.close();
    home?.cleanup();
  });

  it("counts the person's input after the agent's call, once, and never a page script's", async () => {
    const page = await browser.newPage();
    await page.setContent(
      `<input id="q"><div style="height:3000px"></div>
       <script>window.fake = () => { document.getElementById("q").dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); };</script>`,
    );
    const activity = new PageActivity();
    // The agent's own click in a call: arming at the end of that call counts from after it.
    await activity.arm(page);
    await page.mouse.click(20, 10);
    await activity.arm(page);
    const after = Date.now();
    expect(await activity.since(page, after)).toBeUndefined();

    // A page script's events are not trusted, so they are not the person's.
    await page.evaluate("window.fake()", undefined, { isolatedContext: false });
    expect(await activity.since(page, after)).toBeUndefined();

    await page.mouse.click(20, 10);
    await page.keyboard.press("a");
    await page.mouse.wheel(0, 200);
    // The wheel event may come a moment after the call that sent it returns.
    let count = 0;
    let at = 0;
    for (let i = 0; i < 20 && count < 3; i++) {
      const seen = await activity.since(page, after);
      if (seen) {
        count += seen.count;
        at = seen.at;
      } else await new Promise((r) => setTimeout(r, 50));
    }
    expect(count).toBe(3);
    expect(at).toBeGreaterThanOrEqual(after);
    // Handed out once.
    expect(await activity.since(page, after)).toBeUndefined();

    // Nothing in the page's own world shows the listeners, their state or their binding.
    const visible = await page.evaluate(
      "[typeof window.__turnoActivityInput, typeof window.__turnoActivity, ...Object.keys(window).filter((k) => /turno/i.test(k))]",
      undefined,
      { isolatedContext: false },
    );
    expect(visible).toEqual(["undefined", "undefined"]);
    await page.close();
  });

  it("answers at once while the page shows a dialog, which stops every script of the page", async () => {
    const page = await browser.newPage();
    await page.setContent("<p>form</p>");
    const activity = new PageActivity();
    await activity.arm(page);
    // Nobody answers the dialog, as in the agent's window until the agent calls browser_handle_dialog.
    const shown = new Promise<void>((resolve) => page.once("dialog", () => resolve()));
    void page.evaluate("setTimeout(() => alert('Wrong password'), 0)", undefined, { isolatedContext: false });
    await shown;
    const t0 = performance.now();
    await activity.arm(page);
    expect(await activity.since(page, 0)).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(3_000);
    await page.close();
  }, 30_000);

  describe("in frames", () => {
    let top: Server;
    let cross: Server;
    let topUrl: string;
    let crossUrl: string;
    const listen = async (server: Server, host: string) => {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return `http://${host}:${(server.address() as { port: number }).port}`;
    };
    beforeAll(async () => {
      // Two sites: the page on 127.0.0.1, its frame on localhost (a target of its own in Chrome).
      cross = createServer((req, res) => {
        res.setHeader("content-type", "text/html");
        if (req.url === "/link")
          return void res.end(
            '<body style="margin:0"><a href="/two" style="display:block;width:300px;height:150px">next</a></body>',
          );
        res.end('<body style="margin:0"><button id="in" style="width:300px;height:150px">inside</button></body>');
      });
      crossUrl = await listen(cross, "localhost");
      top = createServer((_req, res) => {
        res.setHeader("content-type", "text/html");
        res.end(
          `<body style="margin:0">
           <iframe id="same" srcdoc="<body style='margin:0'><button id='b'>same</button></body>" style="position:absolute;left:0;top:0;width:300px;height:150px;border:0"></iframe>
           <iframe id="cross" src="${crossUrl}/one" style="position:absolute;left:0;top:160px;width:300px;height:150px;border:0"></iframe>
           <button id="top" style="position:absolute;left:0;top:320px;width:300px;height:150px">top</button>
           <script>window.addLate = () => { const f = document.createElement("iframe"); f.src = "${crossUrl}/late"; f.style = "position:absolute;left:0;top:480px;width:300px;height:150px;border:0"; document.body.append(f); };</script>
           </body>`,
        );
      });
      topUrl = await listen(top, "127.0.0.1");
    });
    afterAll(async () => {
      await new Promise((r) => top?.close(r));
      await new Promise((r) => cross?.close(r));
    });

    /** A page with both frames loaded, and a CDP session that sends input outside any call, as a person's. */
    async function framed(): Promise<{ page: Page; person: CDPSession }> {
      const page = await browser.newPage();
      await page.goto(`${topUrl}/`, { waitUntil: "load" });
      expect(page.frames().map((f) => f.url())).toContain(`${crossUrl}/one`);
      return { page, person: await page.context().newCDPSession(page) };
    }
    const click = async (person: CDPSession, x: number, y: number) => {
      for (const type of ["mousePressed", "mouseReleased"] as const)
        await person.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    };
    const key = async (person: CDPSession) => {
      await person.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", text: "a" });
      await person.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA" });
    };
    /** What reads hand out until `want` inputs came, or 2 s passed. */
    async function collect(activity: PageActivity, page: Page, after: number, want: number): Promise<number> {
      let count = 0;
      for (let i = 0; i < 40 && count < want; i++) {
        const seen = await activity.since(page, after);
        if (seen) count += seen.count;
        else await new Promise((r) => setTimeout(r, 50));
      }
      return count;
    }
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    it("does not count focus a page script moves into a frame, or onto the frame itself", async () => {
      const { page } = await framed();
      const activity = new PageActivity();
      await activity.arm(page);
      const after = Date.now();
      await page.evaluate("document.getElementById('same').contentDocument.getElementById('b').focus()", undefined, {
        isolatedContext: false,
      });
      await pause(300);
      expect(await activity.since(page, after)).toBeUndefined();
      await page.evaluate(
        "document.getElementById('top').focus(); document.getElementById('same').focus()",
        undefined,
        {
          isolatedContext: false,
        },
      );
      await pause(300);
      expect(await activity.since(page, after)).toBeUndefined();
      await page.evaluate(
        "document.getElementById('top').focus(); document.getElementById('cross').focus()",
        undefined,
        {
          isolatedContext: false,
        },
      );
      await pause(300);
      expect(await activity.since(page, after)).toBeUndefined();
      await page.close();
    });

    it("counts the person's click and key inside a frame of another site, and in the top document", async () => {
      const { page, person } = await framed();
      const activity = new PageActivity();
      await activity.arm(page);
      const after = Date.now();
      await click(person, 50, 200);
      await key(person);
      expect(await collect(activity, page, after, 2)).toBe(2);
      await click(person, 50, 380);
      expect(await collect(activity, page, after, 1)).toBe(1);
      expect(await activity.since(page, after)).toBeUndefined();
      await page.close();
    });

    it("counts the person's click in a frame of another site that appeared after the last read", async () => {
      const { page, person } = await framed();
      const activity = new PageActivity();
      await activity.arm(page);
      const after = Date.now();
      const late = page.waitForEvent("framenavigated", (f) => f.url() === `${crossUrl}/late`);
      await page.evaluate("window.addLate()", undefined, { isolatedContext: false });
      await (await late).waitForLoadState("load");
      // As soon as a person could see it; no read in between.
      await pause(150);
      await click(person, 50, 520);
      expect(await collect(activity, page, after, 1)).toBe(1);
      await page.close();
    });

    it("does not count the agent's own click inside a frame, taken in by the arm after its call", async () => {
      const { page } = await framed();
      const activity = new PageActivity();
      await activity.arm(page);
      await page.mouse.click(50, 200);
      await page.mouse.click(50, 40);
      await activity.arm(page);
      const after = Date.now();
      await pause(300);
      expect(await activity.since(page, after)).toBeUndefined();
      await page.close();
    });

    it("shows a frame's own scripts nothing of the listeners or their binding", async () => {
      const { page } = await framed();
      const activity = new PageActivity();
      await activity.arm(page);
      const probe =
        "[typeof window['__turnoActivityInput'], typeof window['__turnoActivity'], ...Object.keys(window).filter((k) => /turno/i.test(k))]";
      for (const frame of page.frames())
        expect(await frame.evaluate(probe, undefined, { isolatedContext: false })).toEqual(["undefined", "undefined"]);
      await page.close();
    });

    it("counts the person's click on a link that makes its frame of another site navigate", async () => {
      const { page, person } = await framed();
      const linked = page.waitForEvent("framenavigated", (f) => f.url() === `${crossUrl}/link`);
      await page.evaluate(`document.getElementById('cross').src = '${crossUrl}/link'`, undefined, {
        isolatedContext: false,
      });
      const frame = await linked;
      await frame.waitForLoadState("load");
      // Painted, as a person sees it: a click before that is routed to the page around it.
      await frame.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      await pause(150);
      const activity = new PageActivity();
      await activity.arm(page);
      const after = Date.now();
      const moved = page.waitForEvent("framenavigated", (f) => f.url() === `${crossUrl}/two`);
      await click(person, 50, 200);
      await (await moved).waitForLoadState("load");
      expect(await collect(activity, page, after, 1)).toBe(1);
      await page.close();
    });

    it("counts the person's click in a frame the page removes right after it", async () => {
      const { page, person } = await framed();
      const activity = new PageActivity();
      await activity.arm(page);
      const after = Date.now();
      const detached = page.waitForEvent("framedetached", (f) => f.url() === `${crossUrl}/one`);
      await click(person, 50, 200);
      await page.evaluate("document.getElementById('cross').remove()", undefined, { isolatedContext: false });
      await detached;
      expect(await collect(activity, page, after, 1)).toBe(1);
      await page.close();
    });

    it("counts no input for a frame the page removes with no input in it", async () => {
      const { page } = await framed();
      const activity = new PageActivity();
      await activity.arm(page);
      const after = Date.now();
      await page.evaluate(
        "document.getElementById('cross').remove(); document.getElementById('same').remove()",
        undefined,
        {
          isolatedContext: false,
        },
      );
      await pause(300);
      expect(await activity.since(page, after)).toBeUndefined();
      await page.close();
    });
  });
});
