import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Locator, Page } from "patchright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHost, serve } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import { readClickTarget } from "../src/last-click.js";
import { Recording } from "../src/recordings.js";
import { SHOW_MS } from "../src/target-read.js";
import { writeIdentitySettings } from "../src/settings.js";
import { upstream } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The checks before a click or a typing call read their target first: the last-click rule, and the
 * refusal to type into a password or code field. Against a real Google Chrome with the host in
 * process: a target that shows within 2 s is read and judged; one that is not there then gets the
 * action's own error and no action; one that is there but whose page does not answer is waited for
 * up to the action timeout, then refused; a read a navigation cuts is read again on the new page.
 */

const reason = chromeUnavailable();

const ORDER = `<h1>Checkout</h1><p>Order total <b>$95.50</b></p>`;
const BUTTON = `<button id="order" type="button" onclick="document.title = 'ordered'">Place order</button>`;

/** A checkout whose "Place order" button shows after `ms`. */
const lateButton = (ms: number) => `<title>checkout</title>${ORDER}<form aria-label="Order" id="f"></form>
  <script>setTimeout(() => {
    const b = document.createElement("button");
    b.id = "order"; b.type = "button"; b.textContent = "Place order";
    b.onclick = () => { document.title = "ordered"; };
    document.getElementById("f").append(b);
  }, ${ms})</script>`;

/**
 * A form whose two plain fields show `a` and `b` ms after a `start` event on the document, which
 * the test sends just before the fill (the agent's scripts run apart from the page's own, the DOM
 * is shared): counted from the page's load instead, the time the navigation itself took
 * on a slow machine would move both fields closer to the fill.
 */
const lateFields = (a: number, b: number) => `<title>fields</title><form id="f"></form>
  <script>
    const add = (id) => { const i = document.createElement("input"); i.id = id; document.getElementById("f").append(i); };
    document.addEventListener("start", () => { setTimeout(() => add("user"), ${a}); setTimeout(() => add("note"), ${b}); }, { once: true });
  </script>`;

/** A sign-in form whose password field shows after `ms`. */
const lateField = (ms: number) => `<title>sign in</title><label>User <input id="user"></label>
  <label>Note <input id="note"></label>
  <script>setTimeout(() => { const i = document.createElement("input"); i.type = "password"; i.id = "pw"; document.body.append(i); }, ${ms})</script>`;

let sb: Sandbox;
let web: { url: string; server: Server };
const clients: Client[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const;

beforeAll(async () => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const ms = Number(url.searchParams.get("ms") ?? 0);
    const body =
      url.pathname === "/late"
        ? lateButton(ms)
        : url.pathname === "/field"
          ? lateField(ms)
          : url.pathname === "/fields"
            ? lateFields(Number(url.searchParams.get("a")), Number(url.searchParams.get("b")))
            : url.pathname === "/empty"
              ? `<title>checkout</title>${ORDER}<form aria-label="Order" id="f"></form>`
              : url.pathname === "/order" || url.pathname === "/order2"
                ? `<title>checkout</title>${ORDER}<form aria-label="Order">${BUTTON}</form>`
                : url.pathname === "/plain"
                  ? `<title>plain</title><button id="go" type="button" onclick="document.title = 'went'">Show more</button>`
                  : `<title>home</title>`;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  web = { url: `http://127.0.0.1:${port}`, server };
});

afterAll(async () => {
  await new Promise((resolve) => web.server.close(resolve));
});

beforeEach(() => {
  sb = sandbox();
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HOME = sb.home;
  process.env.XDG_CONFIG_HOME = join(sb.home, ".config");
  process.env.XDG_CACHE_HOME = join(sb.home, ".cache");
  process.env.XDG_DATA_HOME = join(sb.home, ".local", "share");
  process.env.XDG_STATE_HOME = join(sb.home, ".local", "state");
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  sb.cleanup();
});

/**
 * A host in process for the identity "shop", headless, recording flows and screenshots as by
 * default, with upstream's action timeout (5 s) unless `timeoutAction` says otherwise. `model`
 * answers browser_act's prompts through MCP sampling.
 */
async function start(
  o: { lastClick?: boolean; timeoutAction?: number; model?: (prompt: string) => string } = {},
): Promise<Client> {
  addIdentity("shop", sb.env);
  const settings: Parameters<typeof writeIdentitySettings>[1] = {
    lastClick: o.lastClick ?? true,
    ...(o.model ? { act: {} } : {}),
  };
  writeIdentitySettings("shop", settings, sb.env);
  const config = await upstream().tools.resolveCLIConfigForMCP(
    {
      browser: "chrome",
      userDataDir: join(sb.home, "profile"),
      headless: true,
      outputDir: join(sb.home, "output"),
      ...(o.timeoutAction ? { timeoutAction: o.timeoutAction } : {}),
    },
    {},
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await serve(createHost({ config, cliOptions: {}, identity: { id: "shop", env: sb.env } }), serverSide);
  const client = new Client({ name: "mcpd-like", version: "0.0.0" }, { capabilities: o.model ? { sampling: {} } : {} });
  const model = o.model;
  if (model)
    client.setRequestHandler(CreateMessageRequestSchema, async (request) => {
      const prompt = [
        request.params.systemPrompt ?? "",
        ...request.params.messages.map((m) => (m.content as { text?: string }).text ?? ""),
      ].join("\n");
      return { role: "assistant", model: "test-client-model", content: { type: "text", text: model(prompt) } };
    });
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean; ms: number }> {
  const began = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, isError: Boolean(res.isError), ms: Date.now() - began };
}

async function ok(client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const r = await call(client, name, args);
  expect(r.isError, r.text).toBe(false);
  return r.text;
}

/** What the page says now, read with the agent's own tool. */
async function evaluate(client: Client, fn: string): Promise<string> {
  return await ok(client, "browser_evaluate", { function: fn });
}

/** What a function returns in the page, read with the agent's own tool: its result, exactly. */
async function result(client: Client, fn: string): Promise<unknown> {
  const text = await evaluate(client, fn);
  const line = /### Result\n([\s\S]*?)\n(###|$)/.exec(text)?.[1];
  expect(line, text).toBeDefined();
  return JSON.parse(line!);
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `start` in the page as the check's first click read is sent: the page's own work from that
 * moment. The read is the check's look (`page.$$eval`), or a locator read of the click before it.
 */
function onFirstClickRead(page: Page, start: () => Promise<unknown>): { reads: () => number } {
  let reads = 0;
  const first = async () => {
    if (reads++ === 0) await start();
  };
  const pageProto = Object.getPrototypeOf(page) as Page;
  const look = pageProto.$$eval as (...a: unknown[]) => Promise<unknown>;
  vi.spyOn(pageProto, "$$eval").mockImplementation(async function (this: Page, ...args: unknown[]) {
    if ((args[2] as { click?: unknown } | undefined)?.click === true) await first();
    return await look.apply(this, args);
  });
  const proto = Object.getPrototypeOf(page.locator("body")) as Locator;
  const own = proto.evaluate as (...a: unknown[]) => Promise<unknown>;
  vi.spyOn(proto, "evaluate").mockImplementation(async function (this: Locator, ...args: unknown[]) {
    if (args[1] === true || args[0] === readClickTarget) await first();
    return await own.apply(this, args);
  });
  return { reads: () => reads };
}

/**
 * Holds the page's main thread for `ms` from the moment the check's first click read starts, as a
 * page busy with its own work then: the read is sent, and the page runs it once it is free.
 */
function holdMainThreadOnRead(page: Page, ms: number): { held: () => number } {
  const on = onFirstClickRead(page, () =>
    page.evaluate((busy) => {
      setTimeout(() => {
        const t = Date.now();
        while (Date.now() - t < busy);
      }, 0);
    }, ms),
  );
  return { held: () => Math.min(on.reads(), 1) };
}

/** The page each recorded screenshot was taken of: the host's page, in reach of the test. */
function hostPages(): Page[] {
  const proto = Recording.prototype as unknown as { shoot: (page: Page) => Promise<Buffer | undefined> };
  const shoot = proto.shoot;
  const pages: Page[] = [];
  vi.spyOn(proto, "shoot").mockImplementation(async function (this: unknown, page: Page) {
    if (!pages.includes(page)) pages.push(page);
    return await shoot.call(this, page);
  });
  return pages;
}

describe.skipIf(reason !== undefined)(
  reason ? `the checks' read of a target (skipped: ${reason})` : "the checks' read of a target",
  () => {
    it("judges a button that shows within 2 s, and leaves it to the person", async () => {
      const client = await start();
      await ok(client, "browser_navigate", { url: `${web.url}/late?ms=1000` });
      const clicked = await call(client, "browser_click", { target: "#order", element: "Place order button" });
      expect(clicked.isError, clicked.text).toBe(true);
      expect(clicked.text).toContain("This click would buy");
      expect(await evaluate(client, "() => document.title")).toContain('"checkout"');
    }, 60_000);

    it("gives the click's own error for a button not there after 2 s, at once, and never clicks it", async () => {
      const client = await start();
      // The button shows after 6 s, well past the check's 2 s: a second read of the target (the
      // flow capture's, with its own 2 s) would then run to its end, so the call would take 4 s or
      // more, while the check's 2 s alone have taken up to 2942 ms on a slow runner.
      await ok(client, "browser_navigate", { url: `${web.url}/late?ms=6000` });
      const clicked = await call(client, "browser_click", { target: "#order", element: "Place order button" });
      expect(clicked.isError, clicked.text).toBe(true);
      expect(clicked.text).toContain('"#order" does not match any elements');
      expect(clicked.ms).toBeLessThan(3_500);
      // Past the moment the button shows: it is never clicked.
      await settle(5_000);
      expect(await evaluate(client, "() => document.title")).toContain('"checkout"');
    }, 60_000);

    it("sends no look after 2 s: a button that shows only then is not taken", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/empty` });
      const page = pages[0]!;
      // A harmless button that is there for any look the check sends 2 s or more after its first
      // read, as a page that answers late shows what it added meanwhile. The check stops looking at
      // its own 2 s, which start at the call, before the first read, and it reads the clock just
      // before a look while this spy reads it just after: a look sent in time can read later here,
      // with the 2 s passed. LATE_MS only makes that less likely: a pause of more than LATE_MS
      // between the check's clock and this spy's can still add the button for a look sent in time.
      // The boundary itself is pinned on a fake clock in target-read.unit.test.ts.
      const LATE_MS = 50;
      let firstRead = 0;
      const proto = Object.getPrototypeOf(page.locator("body")) as Locator;
      const read = proto.evaluate as (...a: unknown[]) => Promise<unknown>;
      vi.spyOn(proto, "evaluate").mockImplementation(async function (this: Locator, ...args: unknown[]) {
        if (!firstRead && (args[1] === true || args[0] === readClickTarget)) firstRead = Date.now();
        return await read.apply(this, args);
      });
      const lateLooks: string[] = [];
      const looks: number[] = [];
      const pageProto = Object.getPrototypeOf(page) as Page;
      for (const method of ["$", "$$eval"] as const) {
        const own = pageProto[method] as (...a: unknown[]) => Promise<unknown>;
        vi.spyOn(pageProto, method).mockImplementation(async function (this: Page, ...args: unknown[]) {
          const elapsed = Date.now() - firstRead;
          if (args[0] === "#go" && firstRead) looks.push(elapsed);
          if (args[0] === "#go" && firstRead && elapsed >= SHOW_MS + LATE_MS) {
            lateLooks.push(method);
            await page.evaluate(() => {
              if (document.getElementById("go")) return;
              const b = document.createElement("button");
              b.id = "go";
              b.type = "button";
              b.textContent = "Show more";
              b.onclick = () => {
                document.title = "went";
              };
              document.getElementById("f")!.append(b);
            });
          }
          return await own.apply(this, args);
        });
      }
      const clicked = await call(client, "browser_click", { target: "#go", element: "Show more button" });
      expect(firstRead).toBeGreaterThan(0);
      expect(lateLooks, `looks at ${looks.join(", ")} ms after the first read`).toEqual([]);
      expect(clicked.isError, clicked.text).toBe(true);
      expect(clicked.text).toContain('"#go" does not match any elements');
      expect(await result(client, "() => document.title")).toBe("checkout");
    }, 60_000);

    it("gives a form's fields one time to show between them, not 2 s each", async () => {
      const client = await start();
      await ok(client, "browser_navigate", { url: `${web.url}/fields?a=1500&b=3000` });
      expect(await result(client, "() => document.dispatchEvent(new Event('start'))")).toBe(true);
      const form = await call(client, "browser_fill_form", {
        fields: [
          { name: "User", type: "textbox", target: "#user", value: "ada" },
          { name: "Note", type: "textbox", target: "#note", value: "hello" },
        ],
      });
      expect(form.isError, form.text).toBe(true);
      expect(form.text).toContain('"#note" does not match any elements');
      expect(form.ms).toBeLessThan(2_900);
      await settle(1_500);
      const values = "() => ['user', 'note'].map((id) => document.getElementById(id)?.value)";
      expect(await result(client, values)).toEqual(["", ""]);
    }, 60_000);

    it("waits for a page that holds its main thread, and judges the button once it answers", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/order` });
      const busy = holdMainThreadOnRead(pages[0]!, 3_000);
      const clicked = await call(client, "browser_click", { target: "#order", element: "Place order button" });
      expect(clicked.isError, clicked.text).toBe(true);
      expect(busy.held()).toBe(1);
      expect(clicked.ms).toBeGreaterThan(2_500);
      expect(clicked.text).toContain("This click would buy");
      expect(await evaluate(client, "() => document.title")).toContain('"checkout"');
    }, 60_000);

    it("judges a button a busy page adds before it answers a look sent in time", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/empty` });
      const page = pages[0]!;
      // The page is busy for 3 s from the check's first read, and adds the button at the end of that
      // work: the look sent in time finds it as the page shows it then, and judges it.
      const busy = onFirstClickRead(page, () =>
        page.evaluate(() => {
          setTimeout(() => {
            const t = Date.now();
            while (Date.now() - t < 3_000);
            const b = document.createElement("button");
            b.id = "order";
            b.type = "button";
            b.textContent = "Place order";
            b.onclick = () => {
              document.title = "ordered";
            };
            document.getElementById("f")!.append(b);
          }, 0);
        }),
      );
      const clicked = await call(client, "browser_click", { target: "#order", element: "Place order button" });
      expect(busy.reads()).toBeGreaterThan(0);
      expect(clicked.isError, clicked.text).toBe(true);
      expect(clicked.ms).toBeGreaterThan(2_500);
      expect(clicked.text).toContain("This click would buy");
      expect(await result(client, "() => document.title")).toBe("checkout");
    }, 60_000);

    it("clicks nothing when the page does not answer within the configured action timeout", async () => {
      const client = await start({ timeoutAction: 3_000 });
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/order` });
      const busy = holdMainThreadOnRead(pages[0]!, 6_000);
      const clicked = await call(client, "browser_click", { target: "#order", element: "Place order button" });
      expect(clicked.isError, clicked.text).toBe(true);
      expect(clicked.text).toContain("Nothing was clicked");
      expect(busy.held()).toBe(1);
      expect(clicked.text).toContain("did not answer within 3 s");
      // The call itself ends once the page is free: what runs after a refused call reads the page too.
      await settle(3_000);
      expect(await evaluate(client, "() => document.title")).toContain('"checkout"');
    }, 60_000);

    it("reads the target again on the new page when a navigation cuts the read", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/order` });
      const page = pages[0]!;
      // The check's first look at `#order` runs into a navigation the page starts as the look
      // enters it: a real cut, on the way to another page whose button places the order.
      const looks: number[] = [];
      let cut: string | undefined;
      const into = `${web.url}/order2`;
      const proto = Object.getPrototypeOf(page.locator("body")) as Locator;
      const own = proto.evaluate as (...a: unknown[]) => Promise<unknown>;
      vi.spyOn(proto, "evaluate").mockImplementation(async function (this: Locator, ...args: unknown[]) {
        if (args[1] !== true) return await own.apply(this, args);
        looks.push(Date.now());
        if (looks.length > 1) return await own.apply(this, args);
        try {
          await own.call(
            this,
            (_el: Element, to: string) =>
              new Promise((resolve) => {
                location.href = to;
                setTimeout(resolve, 10_000);
              }),
            into,
          );
        } catch (error) {
          cut = (error as Error).message;
          throw error;
        }
        throw new Error("the look was not cut");
      });
      const pageProto = Object.getPrototypeOf(page) as Page;
      const look = pageProto.$$eval as (...a: unknown[]) => Promise<unknown>;
      vi.spyOn(pageProto, "$$eval").mockImplementation(async function (this: Page, ...args: unknown[]) {
        if ((args[2] as { click?: unknown } | undefined)?.click === true) looks.push(Date.now());
        return await look.apply(this, args);
      });
      const clicked = await call(client, "browser_click", { target: "#order", element: "Place order button" });
      expect(cut).toMatch(/Execution context was destroyed/);
      expect(clicked.isError, clicked.text).toBe(true);
      expect(clicked.text).toContain("This click would buy");
      // The looks after it are the check's own, on the new page, within its time to show.
      expect(looks.length).toBeGreaterThanOrEqual(2);
      expect(looks.at(-1)! - looks[0]!).toBeLessThan(2_000);
      expect(page.url()).toContain("/order2");
      expect(await evaluate(client, "() => document.title")).toContain('"checkout"');
    }, 60_000);

    it("leaves a late button to the person in a batch, and runs no step after it", async () => {
      const client = await start();
      await ok(client, "browser_navigate", { url: `${web.url}/late?ms=1000` });
      const batch = await call(client, "browser_batch", {
        actions: [
          { tool: "browser_click", arguments: { target: "#order", element: "Place order button" } },
          { tool: "browser_navigate", arguments: { url: `${web.url}/plain` } },
        ],
      });
      expect(batch.text).toContain("This click would buy");
      expect(await evaluate(client, "() => document.title")).toContain('"checkout"');
    }, 60_000);

    it("leaves a late button to the person in browser_act", async () => {
      let asked = 0;
      const client = await start({
        model: () =>
          asked++ === 0
            ? JSON.stringify({
                tool: "browser_click",
                arguments: { target: "#order", element: "Place order" },
                why: "t",
              })
            : JSON.stringify({ done: true, success: false, summary: "left to the person" }),
      });
      await ok(client, "browser_navigate", { url: `${web.url}/late?ms=1000` });
      const acted = await call(client, "browser_act", { instruction: "Place the order" });
      expect(acted.text).toContain("This click would buy");
      expect(await evaluate(client, "() => document.title")).toContain('"checkout"');
    }, 60_000);

    it("judges a field that shows within 2 s, and types nothing into one that is not there or is ambiguous", async () => {
      const client = await start();
      await ok(client, "browser_navigate", { url: `${web.url}/field?ms=1000` });
      const typed = await call(client, "browser_type", { target: "#pw", text: "hunter2" });
      expect(typed.isError, typed.text).toBe(true);
      expect(typed.text).toContain("that field takes a password");
      const pw = "() => document.getElementById('pw')?.value.length ?? -1";
      expect(await evaluate(client, pw)).toContain("0");
      // A form: the call is refused whole, its other field too.
      await ok(client, "browser_navigate", { url: `${web.url}/field?ms=1000` });
      const form = await call(client, "browser_fill_form", {
        fields: [
          { name: "User", type: "textbox", target: "#user", value: "ada" },
          { name: "Password", type: "textbox", target: "#pw", value: "hunter2" },
        ],
      });
      expect(form.isError, form.text).toBe(true);
      expect(form.text).toContain("that field takes a password");
      expect(await evaluate(client, "() => document.getElementById('user').value.length")).toContain("0");
      // Not there after 2 s: the action's own error, and nothing typed once it shows.
      await ok(client, "browser_navigate", { url: `${web.url}/field?ms=3000` });
      const late = await call(client, "browser_type", { target: "#pw", text: "hunter2" });
      expect(late.isError, late.text).toBe(true);
      expect(late.text).toContain('"#pw" does not match any elements');
      await settle(2_000);
      expect(await evaluate(client, pw)).toContain("0");
      // A selector that matches two fields: Playwright's own error, from the check, and nothing typed.
      const both = await call(client, "browser_type", { target: "input", text: "hunter2" });
      expect(both.isError, both.text).toBe(true);
      expect(both.text).toContain("strict mode violation");
      expect(await evaluate(client, pw)).toContain("0");
    }, 60_000);

    it("checks every field a form writes to: a password filled as a slider, a box that is not there", async () => {
      const client = await start();
      await ok(client, "browser_navigate", { url: `${web.url}/field?ms=0` });
      const values = "() => ['user', 'pw'].map((id) => document.getElementById(id)?.value)";
      // Upstream fills a slider as it fills a textbox: the password check covers it.
      const slider = await call(client, "browser_fill_form", {
        fields: [
          { name: "User", type: "textbox", target: "#user", value: "ada" },
          { name: "Password", type: "slider", target: "#pw", value: "hunter2" },
        ],
      });
      expect(slider.isError, slider.text).toBe(true);
      expect(slider.text).toContain("that field takes a password");
      expect(await result(client, values)).toEqual(["", ""]);
      // A box to check that is not there: the form is refused before any field is written.
      const box = await call(client, "browser_fill_form", {
        fields: [
          { name: "User", type: "textbox", target: "#user", value: "ada" },
          { name: "Terms", type: "checkbox", target: "#terms", value: "true" },
        ],
      });
      expect(box.isError, box.text).toBe(true);
      expect(box.text).toContain('"#terms" does not match any elements');
      expect(box.ms).toBeLessThan(2_900);
      expect(await result(client, values)).toEqual(["", ""]);
    }, 60_000);

    it("gives the own error of a target that names nothing, at once", async () => {
      const client = await start();
      await ok(client, "browser_navigate", { url: `${web.url}/plain` });
      const parse = await call(client, "browser_click", { target: "##go" });
      expect(parse.isError, parse.text).toBe(true);
      expect(parse.text).toContain("while parsing css selector");
      expect(parse.ms).toBeLessThan(1_500);
      const gone = await call(client, "browser_click", { target: "e999" });
      expect(gone.isError, gone.text).toBe(true);
      expect(gone.text).toContain("Ref e999 not found");
      expect(gone.ms).toBeLessThan(1_500);
      // A harmless button is clicked, as before.
      await ok(client, "browser_click", { target: "#go" });
      expect(await evaluate(client, "() => document.title")).toContain('"went"');
    }, 60_000);

    it("with the rule off, leaves the target to the click, as before", async () => {
      const client = await start({ lastClick: false });
      await ok(client, "browser_navigate", { url: `${web.url}/late?ms=3000` });
      const missing = await call(client, "browser_click", { target: "#order", element: "Place order button" });
      expect(missing.isError, missing.text).toBe(true);
      expect(missing.text).toContain('"#order" does not match any elements');
      await settle(2_000);
      await ok(client, "browser_click", { target: "#order", element: "Place order button" });
      expect(await evaluate(client, "() => document.title")).toContain('"ordered"');
    }, 60_000);
  },
);
