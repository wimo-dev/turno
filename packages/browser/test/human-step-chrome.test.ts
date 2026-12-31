import { type Server, createServer, request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type Browser, type Page, chromium } from "patchright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { type StepReport, type StepView, humanStepOverlay, humanStepWait } from "../src/human-step-overlay.js";
import { StepBanner } from "../src/human-step.js";
import { addIdentity } from "../src/identities.js";
import { liveLink, liveStatus } from "../src/live-client.js";
import { configureRelay } from "../src/relay.js";
import { SESSION_META_KEY } from "../src/session.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { LOG_WORDS, NOTCH_WORDS } from "./helpers/notch-words.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";
import { fakeRelay } from "./helpers/relay.js";
import { chromeEnv } from "../src/settings.js";

/**
 * The person step (`browser_request_human`) on a real Google Chrome, headless:
 *
 * - the banner by itself (patchright, no server): Done counts only a trusted click, a click on the
 *   target counts only when trusted, the banner comes back on a new document and goes on remove;
 * - the tool through the built server with the live view open, as a person with a headless
 *   Chrome uses it: the person's clicks and keys go in through the view (trusted CDP input), and
 *   the step ends on a URL change, a selector or a resume; another session's call waits; a click
 *   on the target counts; the result never holds what the person typed.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const PASSWORD = "Person Pa55 w0rd&<secret>";

async function site(): Promise<{ url: string; beacons: string[]; close(): Promise<void> }> {
  const beacons: string[] = [];
  const server: Server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    if (path === "/a")
      res.end(`<title>A</title><a href="/b" style="position:fixed;inset:0;display:block;font-size:40px">Go to B</a>`);
    else if (path === "/b") res.end("<title>B</title><h1>Page B</h1>");
    else if (path === "/terms")
      res.end(`<title>Terms</title><h1>Terms</h1>
        <button id="accept" style="position:fixed;left:100px;top:100px;width:300px;height:120px"
          onclick="const p = document.createElement('p'); p.id = 'accepted'; p.textContent = 'Accepted'; document.body.append(p)">Accept</button>`);
    else if (path === "/login")
      res.end(`<title>Sign in</title><h1>Sign in</h1>
        <input id="pw" name="password" type="password" autocomplete="current-password"
          style="position:fixed;left:100px;top:100px;width:300px;height:40px">`);
    else if (path === "/alert")
      // A click shows an alert; the page says so first, in the same task, so a test knows it is up.
      res.end(`<title>Alert</title><script src="/alert.js"></script>
        <button id="ask" style="position:fixed;left:100px;top:100px;width:300px;height:120px">Ask</button>`);
    else if (path === "/alert.js") {
      res.setHeader("content-type", "text/javascript");
      res.end(
        `addEventListener("click", () => setTimeout(() => { navigator.sendBeacon("/beacon"); alert("Hello"); }));`,
      );
    } else if (path === "/alert-on-read") {
      // The fixture opens an alert after the sixth attribute change in the document.
      res.end(`<title>Late</title><h1>Late</h1><script>
        let n = 0;
        new MutationObserver(() => { if (++n === 6) setTimeout(() => { navigator.sendBeacon("/beacon"); alert("Late"); }); })
          .observe(document.documentElement, { attributes: true, subtree: true });
      </script>`);
    } else if (path === "/beacon") {
      beacons.push(path);
      res.end();
    } else res.end("<title>404</title>");
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${port}`,
        beacons,
        close: () => new Promise((r) => server.close(() => r())),
      });
    }),
  );
}

async function until<T>(get: () => Promise<T> | T, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out; last value: ${JSON.stringify(v)?.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(reason)(`the person step's banner on a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let browser: Browser;
  let web: { url: string; close(): Promise<void> };
  // Chrome's own files (fontconfig cache, crash reports) go to a sandbox HOME, never the run's.
  let home: Sandbox | undefined;
  beforeAll(async () => {
    home = sandbox();
    browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
    web = await site();
  });
  afterAll(async () => {
    await browser?.close();
    await web?.close();
    home?.cleanup();
  });

  const view = (step: string, done: string | null = "Done"): StepView => ({
    step,
    lang: "en",
    title: "Your turn",
    instruction: "Accept the terms yourself.",
    hint: "Press Done when you have finished.",
    done,
  });
  /** The banner's report, read without changing it (the same step). */
  const report = (page: Page, v: StepView) =>
    page.evaluate(humanStepOverlay as unknown as (a: unknown) => StepReport, { cmd: { op: "banner", view: v } });
  const inPage = (page: Page, fn: string) => page.evaluate(fn, undefined, { isolatedContext: false });

  it("counts Done only from a trusted click, and comes back on a new document", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    const v = view("s1");
    const banner = new StepBanner(page, v);
    await banner.show();
    // The page itself cannot reach the banner: its root is closed.
    expect(await inPage(page, `document.querySelector("turno-human-step").shadowRoot === null`)).toBe(true);
    expect(await inPage(page, `document.body.innerText.includes("Your turn")`)).toBe(false);

    // A click a script dispatches on the button itself (from the banner's own world) is not trusted.
    await page.evaluate(() => {
      const w = window as unknown as { __turnoHumanStep: { banner: { button: HTMLElement } } };
      w.__turnoHumanStep.banner.button.click();
    });
    await inPage(page, `document.querySelector("turno-human-step").click()`);
    await banner.poll();
    expect(banner.totals().done).toBe(false);

    // The person's click (CDP input, as the browser's own) is.
    const box = (await report(page, v)).doneBox!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await banner.poll();
    expect(banner.totals().done).toBe(true);

    await page.goto(`${web.url}/b`);
    expect(await inPage(page, `document.querySelector("turno-human-step")`)).toBe(null);
    await banner.poll();
    expect(await inPage(page, `document.querySelectorAll("turno-human-step").length`)).toBe(1);
    expect((await report(page, v)).done).toBe(false);
    await banner.remove();
    expect(await inPage(page, `document.querySelector("turno-human-step")`)).toBe(null);
  });

  it("counts a click on the target only when the person made it", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    const handle = (await page.locator("#accept").elementHandle())!;
    const banner = new StepBanner(page, view("s2", null), { handle, frame: page.mainFrame() });
    await banner.show();
    expect(await inPage(page, `document.querySelectorAll("turno-human-target").length`)).toBe(1);
    await inPage(page, `document.getElementById("accept").click()`);
    await inPage(
      page,
      `document.getElementById("accept").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`,
    );
    await banner.poll();
    expect(banner.totals()).toMatchObject({ targetClicked: false, clicks: 0 });
    await page.mouse.click(500, 400); // elsewhere: a click, not on the target
    await banner.poll();
    expect(banner.totals()).toMatchObject({ targetClicked: false, clicks: 1 });
    await page.mouse.click(250, 160);
    await banner.poll();
    expect(banner.totals()).toMatchObject({ targetClicked: true, clicks: 2 });
    await banner.remove();
    expect(await inPage(page, `document.querySelector("turno-human-target, turno-human-step")`)).toBe(null);
  });

  /** The page side's wait (`--change-waits on`): true on a change since `since`, false after `ms`. */
  const changed = (page: Page, doc: string, since: number, ms: number) =>
    page.evaluate(humanStepWait as unknown as (a: unknown) => Promise<boolean>, { doc, since, ms });

  it("with change waits, never misses a DOM change between the read and the wait (100 of 100)", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    const v: StepView = { ...view("w1", null), wake: { dom: true } };
    for (let i = 0; i < 100; i++) {
      const r = await report(page, v);
      expect(r.version).toBeTypeOf("number");
      // The page changes after the read, before the wait starts.
      await inPage(page, `document.body.append(Object.assign(document.createElement("p"), { textContent: "${i}" }))`);
      const started = Date.now();
      expect(await changed(page, r.doc, r.version!, 5_000)).toBe(true);
      expect(Date.now() - started).toBeLessThan(1_000);
    }
    // A wait out wakes on the next change.
    const r = await report(page, v);
    const waiting = changed(page, r.doc, r.version!, 10_000);
    await new Promise((res) => setTimeout(res, 100));
    await inPage(page, `document.getElementById("accept").style.display = "none"`);
    expect(await waiting).toBe(true);
    await page.evaluate(humanStepOverlay as unknown as (a: unknown) => StepReport, { cmd: { op: "remove" } });
  });

  it("with change waits, the banner's own reads do not count, and without dom only the person's input does", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    const dom: StepView = { ...view("w2", null), wake: { dom: true } };
    let r = await report(page, dom);
    // Reads set the host's styles again: no change, or the step would read in a loop.
    for (let i = 0; i < 3; i++) await report(page, dom);
    await new Promise((res) => setTimeout(res, 50));
    expect(await changed(page, r.doc, r.version!, 300)).toBe(false);
    // A page that takes the banner out is a change: the next read puts it back.
    await inPage(page, `document.querySelector("turno-human-step").remove()`);
    expect(await changed(page, r.doc, r.version!, 2_000)).toBe(true);
    r = await report(page, dom);
    expect(r.shown).toBe(true);
    await page.evaluate(humanStepOverlay as unknown as (a: unknown) => StepReport, { cmd: { op: "remove" } });

    const events: StepView = { ...view("w3", null), wake: { dom: false } };
    r = await report(page, events);
    await inPage(page, `document.body.append(document.createElement("p"))`);
    expect(await changed(page, r.doc, r.version!, 300)).toBe(false);
    const waiting = changed(page, r.doc, r.version!, 10_000);
    await page.mouse.click(500, 400);
    expect(await waiting).toBe(true);
    // Without change waits the page keeps no version.
    await page.evaluate(humanStepOverlay as unknown as (a: unknown) => StepReport, { cmd: { op: "remove" } });
    expect((await report(page, view("w4", null))).version).toBeUndefined();
  });

  it("with change waits, a read that finds nothing changed writes nothing, and a synthetic CSS event is no change", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    const v: StepView = { ...view("w5", null), wake: { dom: true } };
    let r = await report(page, v);
    // The test counts every attribute write on the banner's host.
    await inPage(
      page,
      `window.writes = 0; new MutationObserver((rs) => { window.writes += rs.length; }).observe(document.querySelector("turno-human-step"), { attributes: true })`,
    );
    for (let i = 0; i < 5; i++) r = await report(page, v);
    await new Promise((res) => setTimeout(res, 50));
    expect(await inPage(page, "window.writes")).toBe(0);
    // A style the page sets on the host is put back, and the read after that writes nothing again.
    await inPage(page, `document.querySelector("turno-human-step").style.display = "none"`);
    r = await report(page, v);
    await new Promise((res) => setTimeout(res, 50));
    const repaired = (await inPage(page, "window.writes")) as number;
    expect(repaired).toBeGreaterThan(1);
    await report(page, v);
    await new Promise((res) => setTimeout(res, 50));
    expect(await inPage(page, "window.writes")).toBe(repaired);
    expect(await inPage(page, `getComputedStyle(document.querySelector("turno-human-step")).display`)).toBe("block");
    // A transitionend or animationend a script dispatches does not wake the wait.
    r = await report(page, v);
    await inPage(
      page,
      `document.body.dispatchEvent(new TransitionEvent("transitionend", { bubbles: true })); document.body.dispatchEvent(new AnimationEvent("animationend", { bubbles: true }))`,
    );
    expect(await changed(page, r.doc, r.version!, 300)).toBe(false);
    await page.evaluate(humanStepOverlay as unknown as (a: unknown) => StepReport, { cmd: { op: "remove" } });
  });

  /**
   * Counts, in the banner's world, the listeners and observers it adds and takes away, the sets the
   * overlay builds, and style resets.
   */
  const instrument = (page: Page) =>
    page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const c = { added: 0, removed: 0, observers: 0, disconnected: 0, sets: 0, weakSets: 0, styleResets: 0 };
      w.__counts = c;
      const add = window.addEventListener.bind(window);
      const remove = window.removeEventListener.bind(window);
      window.addEventListener = ((...a: Parameters<typeof add>) => {
        c.added++;
        add(...a);
      }) as typeof window.addEventListener;
      window.removeEventListener = ((...a: Parameters<typeof remove>) => {
        c.removed++;
        remove(...a);
      }) as typeof window.removeEventListener;
      const Base = MutationObserver;
      w.MutationObserver = class extends Base {
        constructor(cb: MutationCallback) {
          super(cb);
          c.observers++;
        }
        override disconnect() {
          c.disconnected++;
          super.disconnect();
        }
      };
      // Only the sets the overlay builds count, not the page's or the driver's: a set built while
      // humanStepOverlay is on the stack (it runs as source, under its own name).
      const fromOverlay = () => {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 50;
        const stack = new Error().stack ?? "";
        Error.stackTraceLimit = limit;
        return /\bhumanStepOverlay\b/.test(stack);
      };
      const BaseSet = Set;
      w.Set = class<T> extends BaseSet<T> {
        constructor(values?: Iterable<T> | null) {
          super(values);
          if (fromOverlay()) c.sets++;
        }
      };
      const BaseWeakSet = WeakSet;
      w.WeakSet = class<T extends WeakKey> extends BaseWeakSet<T> {
        constructor(values?: readonly T[] | null) {
          super(values);
          if (fromOverlay()) c.weakSets++;
        }
      };
      const removeAttribute = Element.prototype.removeAttribute;
      Element.prototype.removeAttribute = function (this: Element, name: string) {
        if (name === "style" && this.localName === "turno-human-step") c.styleResets++;
        return removeAttribute.call(this, name);
      };
    });
  const counts = (page: Page) =>
    page.evaluate(
      () =>
        (window as unknown as { __counts: Record<string, number> }).__counts as {
          added: number;
          removed: number;
          observers: number;
          disconnected: number;
          sets: number;
          weakSets: number;
          styleResets: number;
        },
    );
  const remove = (page: Page) =>
    page.evaluate(humanStepOverlay as unknown as (a: unknown) => StepReport, { cmd: { op: "remove" } });

  it("leaves nothing registered when the page has no root to put the banner in", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    await instrument(page);
    const v: StepView = { ...view("r1", null), wake: { dom: true } };
    await inPage(page, `window.savedRoot = document.documentElement; document.removeChild(document.documentElement)`);
    for (let i = 0; i < 3; i++) await expect(report(page, v)).rejects.toThrow(/no root element/);
    expect(await counts(page)).toEqual({
      added: 0,
      removed: 0,
      observers: 0,
      disconnected: 0,
      sets: 0,
      weakSets: 0,
      styleResets: 0,
    });
    await inPage(page, `document.appendChild(window.savedRoot)`);
    expect((await report(page, v)).shown).toBe(true);
    await remove(page);
    const c = await counts(page);
    expect(c.added).toBe(5);
    expect(c.removed).toBe(c.added);
    expect(c.observers).toBe(1);
    expect(c.disconnected).toBe(c.observers);
    // The waits out and the shadow roots watched; the fields the person changed.
    expect(c.sets).toBe(2);
    expect(c.weakSets).toBe(1);
  });

  it("with change waits off, registers and resets what it did before change waits", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    await instrument(page);
    const v = view("o1", null);
    for (let i = 0; i < 3; i++) expect((await report(page, v)).version).toBeUndefined();
    await remove(page);
    // Three input listeners, no observer, no set but the fields the person changed; each read after
    // the first sets the host's styles again.
    expect(await counts(page)).toEqual({
      added: 3,
      removed: 3,
      observers: 0,
      disconnected: 0,
      sets: 0,
      weakSets: 1,
      styleResets: 2,
    });
  });

  it("with change waits, a page element named like the step's parts still counts, and an old root no longer does", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    const v: StepView = { ...view("n1", null), wake: { dom: true } };
    let r = await report(page, v);
    let waiting = changed(page, r.doc, r.version!, 5_000);
    await inPage(
      page,
      `document.body.append(Object.assign(document.createElement("turno-human-target"), { id: "late", textContent: "Late" }))`,
    );
    expect(await waiting).toBe(true);
    await new Promise((res) => setTimeout(res, 50));
    // An open shadow root of a page element named like the banner's host is watched too.
    await inPage(
      page,
      `const h = document.createElement("turno-human-step"); h.attachShadow({ mode: "open" }); document.body.append(h); window.named = h`,
    );
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    expect(r.shadow).toBe(true);
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    waiting = changed(page, r.doc, r.version!, 5_000);
    await inPage(page, `window.named.shadowRoot.append(document.createElement("b"))`);
    expect(await waiting).toBe(true);

    // The root replaced: a change in the old one, out of the page now, is not a change.
    await inPage(
      page,
      `window.oldRoot = document.documentElement; document.replaceChild(document.createElement("html"), window.oldRoot)`,
    );
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    await inPage(page, `window.oldRoot.append(document.createElement("p"))`);
    expect(await changed(page, r.doc, r.version!, 300)).toBe(false);
    await remove(page);
  });

  it("with change waits, a change in the shadow root of a host the page took out is no change", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    const v: StepView = { ...view("g1", null), wake: { dom: true } };
    let r = await report(page, v);
    await inPage(
      page,
      `const g = document.createElement("div"); g.attachShadow({ mode: "open" }); document.body.append(g); window.gone = g`,
    );
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    expect(r.shadow).toBe(true);
    // Taken out: its shadow root is no longer watched.
    await inPage(page, `window.gone.remove()`);
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    expect(r.shadow).toBe(false);
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    await inPage(page, `window.gone.shadowRoot.append(document.createElement("b"))`);
    expect(await changed(page, r.doc, r.version!, 300)).toBe(false);

    // Added and taken out in the same task: never watched.
    await inPage(
      page,
      `const k = document.createElement("div"); k.attachShadow({ mode: "open" }); document.body.append(k); k.remove(); window.brief = k`,
    );
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    await inPage(page, `window.brief.shadowRoot.append(document.createElement("b"))`);
    expect(await changed(page, r.doc, r.version!, 300)).toBe(false);
    await remove(page);
  });

  it("with change waits, follows a replaced root and changes in open shadow roots", async () => {
    const page = await browser.newPage();
    onTestFinished(() => page.close());
    await page.goto(`${web.url}/terms`);
    const v: StepView = { ...view("w6", null), wake: { dom: true } };
    let r = await report(page, v);
    expect(r.shadow).toBe(false);
    // The page replaces <html> without navigating: a change, and the next one under the new root too.
    await inPage(page, `document.replaceChild(document.createElement("html"), document.documentElement)`);
    expect(await changed(page, r.doc, r.version!, 2_000)).toBe(true);
    r = await report(page, v);
    expect(r.shown).toBe(true);
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    let waiting = changed(page, r.doc, r.version!, 5_000);
    await inPage(page, `document.documentElement.append(document.createElement("body"))`);
    expect(await waiting).toBe(true);

    // An open shadow root added with its host is watched from then on, and the report says there is one.
    await inPage(
      page,
      `const h = document.createElement("div"); h.attachShadow({ mode: "open" }).innerHTML = "<p>inside</p>"; document.documentElement.append(h); window.shadowHost = h`,
    );
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    expect(r.shadow).toBe(true);
    await new Promise((res) => setTimeout(res, 50));
    r = await report(page, v);
    waiting = changed(page, r.doc, r.version!, 5_000);
    await inPage(
      page,
      `window.shadowHost.shadowRoot.append(Object.assign(document.createElement("b"), { id: "late" }))`,
    );
    expect(await waiting).toBe(true);
    await page.evaluate(humanStepOverlay as unknown as (a: unknown) => StepReport, { cmd: { op: "remove" } });
  });
});

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function start(id: string, flags: string[] = []): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", ...flags],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "step-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, session?: string) {
  const res = await client.callTool(
    { name, arguments: args, ...(session ? { _meta: { [SESSION_META_KEY]: session } } : {}) },
    undefined,
    { timeout: 120_000 },
  );
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

function ref(snapshot: string, role: string, name: string): string {
  const m = new RegExp(`${role} "${name}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snapshot);
  if (!m) throw new Error(`no ${role} "${name}" in the snapshot`);
  return m[1]!;
}

function post(port: number, cookie: string, path: string, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: {
          host: `127.0.0.1:${port}`,
          cookie,
          origin: `http://127.0.0.1:${port}`,
          "x-turno-live": "1",
          "content-type": "application/json",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c: Buffer) => {
          data += c.toString("utf8");
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** Opens the live view as the person does: signs in with a one-time link and watches its stream. */
async function openView(id: string): Promise<{ input(body: unknown): Promise<void>; resume(): Promise<void> }> {
  const link = new URL(await liveLink(id, sb.env));
  const port = Number(link.port);
  const cookie = await new Promise<string>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: `/${link.search}`, headers: { host: link.host } }, (res) => {
      res.resume();
      resolve(String(res.headers["set-cookie"]).split(";")[0]!);
    })
      .on("error", reject)
      .end();
  });
  const stream = request({ host: "127.0.0.1", port, path: "/events", headers: { host: `127.0.0.1:${port}`, cookie } });
  stream.on("response", (res) => res.resume());
  stream.on("error", () => {});
  stream.end();
  onTestFinished(() => {
    stream.destroy();
  });
  await until(
    () => liveStatus(id, sb.env),
    (s) => (s?.viewers ?? 0) > 0,
  );
  return {
    async input(body) {
      const res = await post(port, cookie, "/input", body);
      expect(res.status, res.body).toBe(200);
    },
    async resume() {
      expect((await post(port, cookie, "/resume", {})).status).toBe(200);
    },
  };
}

/** Waits until the step holds the browser, and a moment more for its banner to be drawn. */
async function stepStarted(id: string): Promise<void> {
  await until(
    () => liveStatus(id, sb.env),
    (s) => s?.paused?.by === "browser_request_human",
  );
  await new Promise((r) => setTimeout(r, 500));
}

describe.skipIf(reason)(`browser_request_human with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  it.skipIf(process.platform === "win32")(
    "applies relay answers without performing the browser action",
    async () => {
      const web = await site();
      const relay = await fakeRelay();
      onTestFinished(async () => {
        await Promise.all([web.close(), relay.close()]);
      });
      const helper = sb.write(
        "relay-helper",
        '#!/bin/sh\nif [ "$1/$2" = get/fixture ]; then printf fixture-value; fi\n',
        0o700,
      );
      sb.env.TURNO_SECRET_STORE = `command:${helper}`;
      configureRelay(sb.env, relay.server, "laptop", "fixture");
      addIdentity("work", sb.env);
      const client = await start("work", ["--live", "--relay", "on"]);
      await call(client, "browser_navigate", { url: `${web.url}/terms` });
      const view = await openView("work");
      const step = {
        instruction: "Accept the terms.",
        target: "#accept",
        requireHumanClick: true,
        waitMs: 1_000,
        until: { timeoutMs: 15_000 },
      };
      expect((await call(client, "browser_request_human", step)).text).toContain("Person step still open");
      const first = await until(
        () => relay.publishes.find((notice) => notice.actions)?.actions,
        (actions) => !!actions,
      );
      await relay.answer(first![0]!.body);
      const acknowledged = await call(client, "browser_request_human", {
        continue: true,
        waitMs: 1_000,
        _meta: { json: true },
      });
      expect(JSON.parse(acknowledged.text)).toMatchObject({ waiting: true, relayAtMachine: true, timeoutMs: 600_000 });
      await relay.answer(first![1]!.body);
      const skipped = await call(client, "browser_request_human", { continue: true, _meta: { json: true } });
      expect(JSON.parse(skipped.text)).toMatchObject({ ended: "skipped", targetClicked: false });

      expect((await call(client, "browser_request_human", step)).text).toContain("Person step still open");
      const last = await until(
        () => relay.publishes.filter((notice) => notice.actions)[1]?.actions,
        (actions) => !!actions,
      );
      const other = call(client, "browser_snapshot", {}, "other-session");
      await until(
        () => liveStatus("work", sb.env),
        (status) => status?.waiting === 1,
      );
      await relay.answer(last![2]!.body, 1);
      const stopped = await call(client, "browser_request_human", { continue: true, _meta: { json: true } });
      expect(JSON.parse(stopped.text)).toMatchObject({ ended: "stopped", targetClicked: false });
      expect(await other).toMatchObject({ error: true, text: expect.stringContaining("stopped the agent") });
      expect((await call(client, "browser_snapshot")).error).toBe(true);
      await view.resume();
      const snapshot = await call(client, "browser_snapshot");
      expect(snapshot.error).toBe(false);
      expect(snapshot.text).not.toContain("Accepted");
    },
    60_000,
  );

  it("ends when the URL changes, holds another session's call, and removes the banner", async () => {
    const web = await site();
    onTestFinished(() => web.close());
    addIdentity("work", sb.env);
    // One session at a time: the other session's held call then reads the same tab.
    const client = await start("work", ["--live", "--sharing", "session"]);
    await call(client, "browser_navigate", { url: `${web.url}/a` });
    const noView = await call(client, "browser_request_human", { instruction: "Go to B." });
    expect(noView.error).toBe(true);
    expect(noView.text).toContain("Ask the person to run `turno-browser live work`");

    const view = await openView("work");
    // A call waits one piece (waitMs); the step goes on, and the agent continues it.
    const first = await call(client, "browser_request_human", {
      instruction: "Open page B.",
      until: { urlChanges: true, done: false },
      waitMs: 1_000,
    });
    expect(first.error, first.text).toBe(false);
    expect(first.text).toMatch(/^### Person step still open\nStep s\w+ \(browser_request_human\)/);
    await stepStarted("work");
    const again = await call(client, "browser_request_human", { instruction: "Something else." });
    expect(again.text).toContain("a person step is open already");
    const other = call(client, "browser_snapshot", {}, "other-session");
    await until(
      () => liveStatus("work", sb.env),
      (s) => s?.waiting === 1,
    );
    await view.input({ type: "click", x: 200, y: 200 });
    const out = await call(client, "browser_request_human", { continue: true });
    expect(out.error, out.text).toBe(false);
    expect(out.text).toMatch(/^### Person step\nThe step ended after \d+s: the tab's URL changed\./);
    expect(out.text).toContain(`Current tab: ${web.url}/b ("B")`);
    expect(out.text).toContain(`- Current tab: ${web.url}/a -> ${web.url}/b`);
    expect(out.text).toContain("- The user clicked, typed or scrolled 1 time through the live view.");
    const held = await other;
    expect(held.text).toContain("### Waited for the person");
    expect(held.text).toContain('heading "Page B"');
    const left = await call(client, "browser_evaluate", {
      function: `() => document.querySelectorAll("turno-human-step, turno-human-target").length`,
    });
    expect(left.text).toMatch(/### Result\n0/);
    expect((await liveStatus("work", sb.env))?.paused).toBeNull();
  });

  it("says on the notch what the step asks while it waits for the person", async () => {
    const web = await site();
    onTestFinished(() => web.close());
    addIdentity("asks", sb.env);
    const client = await start("asks", ["--live", "--cursor", "on"]);
    await call(client, "browser_navigate", { url: `${web.url}/b` });
    expect((await call(client, "browser_evaluate", { function: LOG_WORDS })).error).toBe(false);
    const view = await openView("asks");
    const step = call(client, "browser_request_human", { instruction: "Read the heading." });
    await stepStarted("asks");
    // The person resumes: the page and its log stay.
    await view.resume();
    expect((await step).error).toBe(false);
    const said = await call(client, "browser_evaluate", { function: NOTCH_WORDS });
    expect(said.text).toContain("Your turn · Read the heading.");
  });

  it("ends on a selector the person's click shows, never returns what they typed, and holds the page", async () => {
    const web = await site();
    onTestFinished(() => web.close());
    addIdentity("secret", sb.env);
    const client = await start("secret", ["--live"]);
    const view = await openView("secret");

    await call(client, "browser_navigate", { url: `${web.url}/terms` });
    const target = ref((await call(client, "browser_snapshot")).text, "button", "Accept");
    const accept = call(client, "browser_request_human", {
      instruction: "Read the terms and press Accept if you agree.",
      element: "Accept",
      target,
      requireHumanClick: true,
      until: { selector: "#accepted", done: false },
    });
    await stepStarted("secret");
    await view.input({ type: "click", x: 250, y: 160 });
    const accepted = await accept;
    expect(accepted.error, accepted.text).toBe(false);
    expect(accepted.text).toContain("#accepted is visible");
    expect(accepted.text).toContain("The person clicked the target themselves.");

    await call(client, "browser_navigate", { url: `${web.url}/login` });
    const step = call(client, "browser_request_human", { instruction: "Type your password." });
    await stepStarted("secret");
    await view.input({ type: "click", x: 250, y: 120 });
    await view.input({ type: "text", text: PASSWORD });
    await view.resume();
    const out = await step;
    expect(out.error, out.text).toBe(false);
    expect(out.text).toContain("the person resumed the agent");
    expect(out.text).toContain("changed 1 field");
    expect(out.text).toContain("- The user clicked, typed or scrolled 2 times through the live view.");
    expect(out.text).not.toContain(PASSWORD);
    const read = await call(client, "browser_evaluate", { function: `() => document.getElementById("pw").value` });
    expect(read.error).toBe(true);
    expect(read.text).toContain("browser_evaluate is refused on this page");
    expect(read.text).not.toContain(PASSWORD);
  });

  it("with --change-waits on, ends on a selector the person's click shows and on a resume", async () => {
    const web = await site();
    onTestFinished(() => web.close());
    addIdentity("waits", sb.env);
    const client = await start("waits", ["--live", "--change-waits", "on"]);
    const view = await openView("waits");

    await call(client, "browser_navigate", { url: `${web.url}/terms` });
    const accept = call(client, "browser_request_human", {
      instruction: "Read the terms and press Accept if you agree.",
      until: { selector: "#accepted", done: false },
    });
    await stepStarted("waits");
    await view.input({ type: "click", x: 250, y: 160 });
    const accepted = await accept;
    expect(accepted.error, accepted.text).toBe(false);
    expect(accepted.text).toContain("#accepted is visible");

    await call(client, "browser_navigate", { url: `${web.url}/a` });
    const toB = call(client, "browser_request_human", { instruction: "Go to B.", until: { urlChanges: true } });
    await stepStarted("waits");
    await view.input({ type: "click", x: 300, y: 300 });
    const went = await toB;
    expect(went.error, went.text).toBe(false);
    expect(went.text).toContain("/b");

    const step = call(client, "browser_request_human", { instruction: "Look at the page." });
    await stepStarted("waits");
    await view.resume();
    const out = await step;
    expect(out.error, out.text).toBe(false);
    expect(out.text).toContain("the person resumed the agent");
  });

  it("ends on a resume when an alert comes between the banner's read and the selector check", async () => {
    const web = await site();
    onTestFinished(() => web.close());
    addIdentity("late", sb.env);
    // With change waits off each read sets the host's styles, so the fixture's alert opens right
    // after a read of the banner, before the selector check.
    const client = await start("late", ["--live"]);
    const view = await openView("late");
    await call(client, "browser_navigate", { url: `${web.url}/alert-on-read` });
    const first = await call(client, "browser_request_human", {
      instruction: "Wait.",
      until: { selector: "#never", done: false },
      waitMs: 1_000,
    });
    expect(first.text).toMatch(/^### Person step still open/);
    await stepStarted("late");
    await until(
      () => web.beacons.length,
      (n) => n > 0,
    );
    await view.resume();
    const out = await call(client, "browser_request_human", { continue: true, waitMs: 5_000 });
    expect(out.error, out.text).toBe(false);
    expect(out.text).toContain("the person resumed the agent");
    expect(out.text).toContain(`The step's tab shows a dialog ("alert") with message "Late"`);
    expect((await call(client, "browser_handle_dialog", { accept: true })).error).toBe(false);
  });

  it("ends when the person resumes while an alert is open on the step's tab, and says the alert is there", async () => {
    const web = await site();
    onTestFinished(() => web.close());
    addIdentity("alert", sb.env);
    const client = await start("alert", ["--live"]);
    const view = await openView("alert");
    await call(client, "browser_navigate", { url: `${web.url}/alert` });
    // The call waits one piece; the step goes on while the person works.
    const first = await call(client, "browser_request_human", { instruction: "Press Ask.", waitMs: 1_000 });
    expect(first.text).toMatch(/^### Person step still open/);
    await stepStarted("alert");
    await view.input({ type: "click", x: 250, y: 160 });
    await until(
      () => web.beacons.length,
      (n) => n > 0,
    );
    await view.resume();
    const out = await call(client, "browser_request_human", { continue: true, waitMs: 5_000 });
    expect(out.error, out.text).toBe(false);
    expect(out.text).toContain("the person resumed the agent");
    expect(out.text).toContain(`The step's tab shows a dialog ("alert") with message "Hello"`);
    // The tab cannot say its title under the dialog; it is still the one it had.
    expect(out.text).toContain(`Current tab: ${web.url}/alert ("Alert")`);
    expect(out.text).not.toContain("Title:");
    const answered = await call(client, "browser_handle_dialog", { accept: true });
    expect(answered.error, answered.text).toBe(false);
    // The banner goes once the dialog is answered, right after the read that waited for it.
    await until(
      async () =>
        (
          await call(client, "browser_evaluate", {
            function: `() => document.querySelectorAll("turno-human-step, turno-human-target").length`,
          })
        ).text,
      (text) => /### Result\n0/.test(text),
    );

    // The timeout ends a step under a dialog too.
    const timed = call(client, "browser_request_human", {
      instruction: "Press Ask again.",
      until: { timeoutMs: 3_000 },
      waitMs: 20_000,
    });
    await stepStarted("alert");
    await view.input({ type: "click", x: 250, y: 160 });
    const late = await timed;
    expect(web.beacons.length).toBe(2);
    expect(late.error, late.text).toBe(true);
    expect(late.text).toContain("nothing ended the step within 3s");
    expect(late.text).toContain(`The step's tab shows a dialog ("alert") with message "Hello"`);
    expect((await call(client, "browser_handle_dialog", { accept: true })).error).toBe(false);
  });
});
