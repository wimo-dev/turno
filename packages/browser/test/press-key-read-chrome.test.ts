import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Frame, Page } from "patchright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHost, serve } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import { Recording } from "../src/recordings.js";
import { writeIdentitySettings } from "../src/settings.js";
import { upstream } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The check for password and code fields before a key press that writes text reads the focused
 * field. Against a real Google Chrome with the host in process: a read of the focused field that
 * fails (a navigation cuts it) must not let the keys through into a password or code field.
 */

const reason = chromeUnavailable();

/** A sign-in step whose user field has the focus, and the step after it, whose `kind` field has it. */
const SIGNIN = `<title>sign in</title><label>User <input id="user" autofocus></label>`;
const secret = (kind: string) =>
  kind === "code"
    ? `<title>code</title><label>Code <input id="pw" autocomplete="one-time-code" inputmode="numeric" autofocus></label>`
    : `<title>password</title><label>Password <input id="pw" type="password" autofocus></label>`;

/** A page whose frame, from another origin, holds a frame of the first origin with a password field. */
const NEST = (other: string) => `<title>nest</title><iframe id="outer" src="${other}/outer"></iframe>`;
const OUTER = (first: string) => `<title>outer</title><iframe id="inner" src="${first}/inner"></iframe>`;
const INNER = (n: string) =>
  `<title>inner ${n}</title><label>Password <input id="pw" type="password"></label><script>document.getElementById("pw").focus()</script>`;

/** A page with a plain field of its own and a frame whose password field has the focus. */
const PARENT = `<title>parent</title><label>Note <input id="plain"></label><iframe id="inner" src="/inner"></iframe>`;
/** A sign-in step whose user field has the focus, with the password field next in the tab order. */
const TABS = `<title>tabs</title><label>User <input id="user" autofocus></label><label>Password <input id="pw" type="password"></label>`;
/** A page with no focused field, and a frame from another origin that never yields its thread. */
const SIBLING = (other: string) => `<title>sibling</title><p>Page</p><iframe src="${other}/silent"></iframe>`;

let sb: Sandbox;
let web: { url: string; other: string; server: Server };
/** What a `?held` request waits for before it is answered. */
let held: Promise<void> = Promise.resolve();
const clients: Client[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const;

beforeAll(async () => {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.searchParams.has("held")) await held;
    const body =
      url.pathname === "/signin"
        ? SIGNIN
        : url.pathname === "/secret"
          ? secret(url.searchParams.get("kind") ?? "")
          : url.pathname === "/nest"
            ? NEST(web.other)
            : url.pathname === "/outer"
              ? OUTER(web.url)
              : url.pathname === "/inner" || url.pathname === "/inner2"
                ? INNER(url.pathname.slice(6) || "1")
                : url.pathname === "/parent"
                  ? PARENT
                  : url.pathname === "/sibling"
                    ? SIBLING(web.other)
                    : url.pathname === "/tabs"
                      ? TABS
                      : url.pathname === "/silent"
                        ? "<title>silent</title><script>setTimeout(() => { for (;;) {} }, 200)</script>"
                        : "<title>home</title>";
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  // `localhost` is another origin than `127.0.0.1`, on the same server.
  web = { url: `http://127.0.0.1:${port}`, other: `http://localhost:${port}`, server };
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

/** What a function returns in the page, read with the agent's own tool: its result, exactly. */
async function result(client: Client, fn: string): Promise<unknown> {
  const text = await ok(client, "browser_evaluate", { function: fn });
  const line = /### Result\n([\s\S]*?)\n(###|$)/.exec(text)?.[1];
  expect(line, text).toBeDefined();
  return JSON.parse(line!);
}

/** Counts the check's reads of where the focus is (`focusIn`), in any frame. */
function countFocusReads(page: Page): { reads: () => number } {
  const proto = Object.getPrototypeOf(page.mainFrame()) as Frame;
  const own = proto.evaluate as (...a: unknown[]) => Promise<unknown>;
  let reads = 0;
  vi.spyOn(proto, "evaluate").mockImplementation(async function (this: Frame, ...args: unknown[]) {
    if (String(args[0]).includes("document.hasFocus")) reads++;
    return await own.apply(this, args);
  });
  return { reads: () => reads };
}

const PW_LENGTH = "() => document.getElementById('pw').value.length";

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
  reason
    ? `the focused-field read before a key press (skipped: ${reason})`
    : "the focused-field read before a key press",
  () => {
    for (const kind of ["password", "code"] as const)
      it(`types nothing into a ${kind} field when the read of the focused field fails`, async () => {
        const client = await start();
        const pages = hostPages();
        await ok(client, "browser_navigate", { url: `${web.url}/signin` });
        const page = pages[0]!;
        // The first read of the focused field runs into a navigation the page starts as the read
        // enters it, to the next step, whose ${kind} field has the focus once it loads.
        const proto = Object.getPrototypeOf(page.mainFrame()) as Frame;
        const own = proto.evaluate as (...a: unknown[]) => Promise<unknown>;
        let cut: string | undefined;
        vi.spyOn(proto, "evaluate").mockImplementation(async function (this: Frame, ...args: unknown[]) {
          if (cut !== undefined || !String(args[0]).includes("document.hasFocus")) return await own.apply(this, args);
          try {
            await own.call(
              this,
              (to: string) =>
                new Promise((resolve) => {
                  location.href = to;
                  setTimeout(resolve, 10_000);
                }),
              `${web.url}/secret?kind=${kind}`,
            );
            cut = "";
          } catch (error) {
            cut = (error as Error).message;
          }
          await page.waitForFunction(() => document.activeElement?.id === "pw");
          throw new Error(cut || "the read was not cut");
        });
        const typed = await call(client, "browser_press_key", { key: "4" });
        expect(cut).toMatch(/Execution context was destroyed/);
        vi.restoreAllMocks();
        // Read again on the new page: the field the key would go to is judged.
        expect(typed.isError, typed.text).toBe(true);
        expect(typed.text).toContain(`that field takes a ${kind === "code" ? "one-time code" : "password"}`);
        expect(await result(client, PW_LENGTH)).toBe(0);
      }, 60_000);

    it("types nothing when the focused field cannot be read, and lets keys that write no text through", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/secret?kind=password` });
      const page = pages[0]!;
      // Every read of the focused field fails, as a page whose scripts cannot be reached.
      const proto = Object.getPrototypeOf(page.mainFrame()) as Frame;
      const own = proto.evaluate as (...a: unknown[]) => Promise<unknown>;
      let reads = 0;
      vi.spyOn(proto, "evaluate").mockImplementation(async function (this: Frame, ...args: unknown[]) {
        if (String(args[0]).includes("document.hasFocus")) {
          reads++;
          throw new Error(
            "frame.evaluate: Protocol error (Runtime.callFunctionOn): Cannot find context with specified id",
          );
        }
        return await own.apply(this, args);
      });
      const typed = await call(client, "browser_press_key", { key: "4" });
      expect(typed.isError, typed.text).toBe(true);
      expect(typed.text).toContain("Nothing was typed");
      expect(reads).toBe(1);
      // Keys that write no text are not read: no read, and they go through.
      const passed: [string, boolean, number][] = [];
      for (const key of ["ArrowLeft", "Escape", "Control+a", "Tab", "Backspace", "Delete"]) {
        const before = reads;
        const r = await call(client, "browser_press_key", { key });
        passed.push([key, r.isError, reads - before]);
      }
      expect(passed).toEqual([
        ["ArrowLeft", false, 0],
        ["Escape", false, 0],
        ["Control+a", false, 0],
        ["Tab", false, 0],
        ["Backspace", false, 0],
        ["Delete", false, 0],
      ]);
      vi.restoreAllMocks();
      expect(await result(client, PW_LENGTH)).toBe(0);
    }, 60_000);

    it("reads the field for keys that write text, whatever the order of their modifiers, and for none other", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/secret?kind=password` });
      const focus = countFocusReads(pages[0]!);
      const seen: [string, boolean, number][] = [];
      for (const key of [
        "Space",
        "Shift+a",
        "Shift+KeyA",
        "Control+v",
        "Meta+v",
        "Shift+Insert",
        "AltGraph+q",
        "Control+a",
        "Shift+Control+a",
        "Control+Shift+a",
        "Alt+a",
        "Control+Alt+a",
      ]) {
        const before = focus.reads();
        const r = await call(client, "browser_press_key", { key });
        seen.push([key, r.isError && r.text.includes("that field takes a password"), focus.reads() - before]);
      }
      expect(seen).toEqual([
        ["Space", true, 1],
        ["Shift+a", true, 1],
        ["Shift+KeyA", true, 1],
        ["Control+v", true, 1],
        ["Meta+v", true, 1],
        ["Shift+Insert", true, 1],
        ["AltGraph+q", true, 1],
        ["Control+a", false, 0],
        ["Shift+Control+a", false, 0],
        ["Control+Shift+a", false, 0],
        ["Alt+a", false, 0],
        ["Control+Alt+a", false, 0],
      ]);
      vi.restoreAllMocks();
      expect(await result(client, PW_LENGTH)).toBe(0);
    }, 60_000);

    it("follows the focus into a frame of a frame from another origin, and reads it again when that frame navigates", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/nest` });
      const page = pages[0]!;
      // Every wait of the test has a bound that names its step, so a test that runs out of time
      // says where: each read of a frame being replaced can wait for good.
      const bounded = <T>(work: Promise<T>, ms: number, step: string): Promise<T> => {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms ${step}`)), ms);
        });
        return Promise.race([work, late]).finally(() => clearTimeout(timer));
      };
      /** The inner frame once its password field has the focus, within `ms`. */
      const inner = async (step: string, ms = 10_000) => {
        const until = Date.now() + ms;
        for (;;) {
          const frame = page.frames().find((f) => /\/inner2?$/.test(f.url()));
          const read = frame?.evaluate(() => document.activeElement?.id === "pw").catch(() => false);
          if (frame && (await bounded(read!, 1_000, "").catch(() => false))) return frame;
          if (Date.now() >= until) throw new Error(`the inner frame's field had no focus within ${ms} ms ${step}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      };
      await inner("after the first navigation");
      // The first read of the focus in the inner frame runs into a navigation of that frame, to
      // another page whose password field takes the focus once it loads.
      const proto = Object.getPrototypeOf(page.mainFrame()) as Frame;
      const own = proto.evaluate as (...a: unknown[]) => Promise<unknown>;
      const walked: string[] = [];
      let cut: string | undefined;
      let lost: string | undefined;
      vi.spyOn(proto, "evaluate").mockImplementation(async function (this: Frame, ...args: unknown[]) {
        if (!String(args[0]).includes("document.hasFocus")) return await own.apply(this, args);
        walked.push(new URL(this.url()).pathname);
        if (cut !== undefined || !this.url().endsWith("/inner")) return await own.apply(this, args);
        try {
          await own.call(
            this,
            (to: string) =>
              new Promise((resolve) => {
                location.href = to;
                setTimeout(resolve, 10_000);
              }),
            `${web.url}/inner2`,
          );
          cut = "";
        } catch (error) {
          cut = (error as Error).message;
        }
        // Within the key press's 5 s, so the call answers what this wait found.
        await inner("in the cut read, after the navigation", 4_000).catch((error: Error) => {
          lost = error.message;
          throw error;
        });
        throw new Error(cut || "the read was not cut");
      });
      // browser_press_sequentially takes the same walk; upstream offers it to its skills only, not
      // over MCP, so the key press stands for it here.
      const typed = await bounded(
        call(client, "browser_press_key", { key: "h" }),
        15_000,
        "from browser_press_key, whose action timeout is 5 s",
      );
      expect(lost).toBeUndefined();
      expect(cut).toMatch(/Execution context was destroyed|Frame was detached/);
      vi.restoreAllMocks();
      expect(typed.isError, typed.text).toBe(true);
      expect(typed.text).toContain("that field takes a password");
      // The walk went down the focused frames only, and again from the top once the frame navigated.
      expect(walked).toEqual(["/nest", "/outer", "/inner", "/nest", "/outer", "/inner2"]);
      const frame = await inner("after the key press");
      expect(frame.url()).toMatch(/\/inner2$/);
      expect(await frame.evaluate(() => (document.getElementById("pw") as HTMLInputElement).value)).toBe("");
    }, 60_000);

    it("starts again from the top when the focus leaves a frame for its parent between two reads", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/parent` });
      const page = pages[0]!;
      await expect
        .poll(() =>
          page
            .frames()[1]
            ?.evaluate(() => document.activeElement?.id)
            .catch(() => undefined),
        )
        .toBe("pw");
      // The first read of the main frame's focused frame finds the focus moved to its own field.
      const proto = Object.getPrototypeOf(page.mainFrame()) as Frame;
      const own = proto.evaluateHandle as (...a: unknown[]) => Promise<unknown>;
      let moved = false;
      vi.spyOn(proto, "evaluateHandle").mockImplementation(async function (this: Frame, ...args: unknown[]) {
        if (!moved && this === page.mainFrame() && String(args[0]).includes("shadowRoot")) {
          moved = true;
          await page.mainFrame().evaluate(() => document.getElementById("plain")!.focus());
        }
        return await own.apply(this, args);
      });
      const typed = await call(client, "browser_press_key", { key: "h" });
      vi.restoreAllMocks();
      expect(moved).toBe(true);
      expect(typed.isError, typed.text).toBe(false);
      expect(await result(client, "() => document.getElementById('plain').value")).toBe("h");
      expect(await page.frames()[1]!.evaluate(() => (document.getElementById("pw") as HTMLInputElement).value)).toBe(
        "",
      );
    }, 60_000);

    it("reads the focus again after a frame on its walk was replaced", async () => {
      const client = await start({ timeoutAction: 15_000 });
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/nest` });
      const page = pages[0]!;
      // Every wait has a bound that names its step: a read of a frame being replaced can wait for good.
      const bounded = <T>(work: Promise<T>, ms: number, step: string): Promise<T> => {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms ${step}`)), ms);
        });
        return Promise.race([work, late]).finally(() => clearTimeout(timer));
      };
      // Kept before the spies below, so a snapshot's read is not taken for the key press's own.
      const frameEvaluate = (Object.getPrototypeOf(page.mainFrame()) as Frame).evaluate as (
        this: Frame,
        fn: () => string,
      ) => Promise<string>;
      /** Each frame's URL, focus and focused element, so a wait that ran out says what it found. */
      const focusSnapshot = async () => {
        const states = await Promise.all(
          page.frames().map(async (f) => {
            const read = frameEvaluate
              .call(f, () => `${document.hasFocus()} ${document.activeElement?.tagName}#${document.activeElement?.id}`)
              .catch((e: Error) => `unread (${e.message.split("\n")[0]})`);
            const state = await bounded(read, 1_000, "").catch(() => "no answer");
            return `${URL.parse(f.url())?.pathname ?? (f.url() || "(no url)")}${f.isDetached() ? " (detached)" : ""}: ${state}`;
          }),
        );
        return states.join("; ");
      };
      /** Whether a frame's document has the focus, read past the spies below. */
      const focused = (f: Frame | undefined) =>
        f
          ? bounded(
              frameEvaluate.call(f, () => String(document.hasFocus())),
              1_000,
              "",
            ).then(
              (got) => got === "true",
              () => false,
            )
          : Promise.resolve(false);
      /**
       * Puts the focus down the frame chain to the inner field: after the outer frame is replaced,
       * Chrome does not always move the focus into the new frames, and the field's autofocus alone
       * does not reach a frame that is not focused.
       */
      const focusChain = async () => {
        const chain: [RegExp | undefined, string][] = [
          [undefined, "outer"],
          [/\/outer(\?|$)/, "inner"],
          [/\/inner$/, "pw"],
        ];
        for (const [path, id] of chain) {
          const f = path ? page.frames().find((x) => path.test(x.url()) && !x.isDetached()) : page.mainFrame();
          if (!f) return;
          await bounded(
            f.evaluate((el) => {
              (document.getElementById(el) as HTMLElement | null)?.focus();
            }, id),
            1_000,
            "",
          ).catch(() => {});
        }
      };
      /**
       * The inner frame once its field has the focus. With `refocus`, the focus is put down the chain
       * on each try, and the frame counts only once the nest, outer and inner documents all have it.
       */
      const inner = async (step: string, ms = 4_000, refocus = false) => {
        const until = Date.now() + ms;
        for (;;) {
          if (refocus) await focusChain();
          const frame = page.frames().find((f) => /\/inner$/.test(f.url()));
          const outer = page.frames().find((f) => /\/outer(\?|$)/.test(f.url()) && !f.isDetached());
          const read = frame?.evaluate(() => document.activeElement?.id === "pw").catch(() => false);
          const chained =
            !refocus || ((await focused(page.mainFrame())) && (await focused(outer)) && (await focused(frame)));
          if (frame && chained && (await bounded(read!, 1_000, "").catch(() => false))) return frame;
          if (Date.now() >= until)
            throw new Error(`the inner frame's field had no focus within ${ms} ms ${step} [${await focusSnapshot()}]`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      };
      // A loaded runner may take longer than 4 s to load the nested page.
      const before = await inner("after the navigation", 10_000);
      // As the walk reads the main frame's focused frame, that frame is replaced by a new one whose
      // page is held back. The walk starts again and finds no field; only then is the new frame let
      // load, and the read after that waits until its inner field has the focus.
      let release = () => {};
      held = new Promise<void>((resolve) => (release = resolve));
      const proto = Object.getPrototypeOf(page.mainFrame()) as Frame;
      const ownHandle = proto.evaluateHandle as (...a: unknown[]) => Promise<unknown>;
      const ownEvaluate = proto.evaluate as (...a: unknown[]) => Promise<unknown>;
      let replaced = false;
      vi.spyOn(proto, "evaluateHandle").mockImplementation(async function (this: Frame, ...args: unknown[]) {
        if (!replaced && this === page.mainFrame() && String(args[0]).includes("shadowRoot")) {
          replaced = true;
          await page.mainFrame().evaluate((src) => {
            const frame = document.createElement("iframe");
            frame.id = "outer";
            frame.src = src;
            document.getElementById("outer")!.replaceWith(frame);
          }, `${web.other}/outer?held`);
        }
        return await ownHandle.apply(this, args);
      });
      // Each read of a frame's focus by the key press's check, as `path:what it found`. The flow
      // recorder walks the focus too, after the check: its reads are left out.
      const reads: string[] = [];
      let restartedNone = false;
      vi.spyOn(proto, "evaluate").mockImplementation(async function (this: Frame, ...args: unknown[]) {
        if (!String(args[0]).includes("document.hasFocus") || new Error().stack?.includes("focusedField"))
          return await ownEvaluate.apply(this, args);
        if (restartedNone && this === page.mainFrame() && !reads.includes("focus confirmed"))
          reads.push((await inner("before the read after the pause", 10_000, true)) && "focus confirmed");
        const got = await ownEvaluate.apply(this, args);
        reads.push(`${new URL(this.url()).pathname}:${typeof got === "string" ? got : "field"}`);
        if (replaced && !restartedNone && this === page.mainFrame() && got === "none") {
          restartedNone = true;
          release();
        }
        return got;
      });
      const typed = await bounded(
        call(client, "browser_press_key", { key: "h" }),
        20_000,
        "from browser_press_key, whose action timeout is 15 s",
      );
      vi.restoreAllMocks();
      release();
      expect(replaced).toBe(true);
      expect(typed.isError, typed.text).toBe(true);
      expect(typed.text).toContain("that field takes a password");
      expect(reads).toEqual([
        "/nest:frame",
        "/nest:none",
        "focus confirmed",
        "/nest:frame",
        "/outer:frame",
        "/inner:field",
      ]);
      const after = await inner("after the frame was replaced");
      expect(after).not.toBe(before);
      const value = after.evaluate(() => (document.getElementById("pw") as HTMLInputElement).value);
      expect(await bounded(value, 1_000, "reading the new field's value")).toBe("");
    }, 60_000);

    it("reads a Numpad digit with no Shift in its key: a Shift a failed press left down writes it", async () => {
      const client = await start();
      await ok(client, "browser_navigate", { url: `${web.url}/signin` });
      // The user field is plain: the press goes to the engine, which holds Shift down and then fails
      // on the name it does not know, leaving Shift down.
      const failed = await call(client, "browser_press_key", { key: "Shift+NoSuchKey" });
      expect(failed.isError, failed.text).toBe(true);
      expect(failed.text).toMatch(/Unknown key/);
      await ok(client, "browser_navigate", { url: `${web.url}/secret?kind=password` });
      const typed = await call(client, "browser_press_key", { key: "Numpad1" });
      expect(typed.isError, typed.text).toBe(true);
      expect(typed.text).toContain("that field takes a password");
      expect(await result(client, PW_LENGTH)).toBe(0);
    }, 60_000);

    it("refuses a key that writes text held with Tab, and lets Tab alone through", async () => {
      const client = await start();
      const pages = hostPages();
      await ok(client, "browser_navigate", { url: `${web.url}/tabs` });
      const values = "() => [document.getElementById('user').value, document.getElementById('pw').value]";
      for (const key of ["Tab+a", "Shift+Tab+a"]) {
        const r = await call(client, "browser_press_key", { key });
        expect(r.isError, r.text).toBe(true);
        expect(r.text).toContain("Press them in two calls");
      }
      expect(await result(client, values)).toEqual(["", ""]);
      expect(await result(client, "() => document.activeElement.id")).toBe("user");
      // Tab alone writes nothing and moves the focus, with no read.
      const focus = countFocusReads(pages[0]!);
      await ok(client, "browser_press_key", { key: "Tab" });
      expect(focus.reads()).toBe(0);
      expect(await result(client, "() => document.activeElement.id")).toBe("pw");
      const typed = await call(client, "browser_press_key", { key: "a" });
      expect(typed.text).toContain("that field takes a password");
      vi.restoreAllMocks();
      expect(await result(client, values)).toEqual(["", ""]);
    }, 60_000);

    it("keeps a key a flow records as a step, when no field has the focus and a frame off the focus does not answer", async () => {
      const client = await start();
      await ok(client, "browser_navigate", { url: `${web.url}/sibling` });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await ok(client, "browser_record", { action: "start", name: "keys" });
      await ok(client, "browser_press_key", { key: "a" });
      const stopped = await ok(client, "browser_record", { action: "stop" });
      expect(stopped).toMatch(/Saved flow "keys" with 1 step/);
      expect(stopped).not.toContain("key (sensitive");
    }, 60_000);
  },
);
