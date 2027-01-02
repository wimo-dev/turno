import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import type { BrowserContext, Page } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STRICT_REFUSAL, coverCaptures } from "../src/capture-mask.js";
import { Redactor, VaultGuard } from "../src/redact.js";
import { redactFields } from "../src/vault.js";
import {
  DIALOG_NOTE,
  STRICT_NOTE,
  type RecordPlan,
  Recording,
  type RecordingOptions,
  changesNothing,
  checkLiveTrace,
  engineMoves,
  listRecordings,
  recordingsDir,
  traceLeaks,
  traceViewerCommand,
  tracesTmpDir,
  zipTexts,
} from "../src/recordings.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** Recordings: folders, the size cap, the trace pause around secrets and the leak check. */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

/** A zip with deflated entries, the way Playwright writes a trace. */
function zip(entries: Record<string, string | Buffer>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = deflateRawSync(Buffer.from(content));
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBuf, end]);
}

/** A page stand-in: a URL, a screenshot and the events the vault guard listens to. */
function fakePage(url = "https://example.com/app?token=abc"): Page & { navigate(): void } {
  const listeners = new Map<string, ((arg: unknown) => void)[]>();
  const page = {
    url: () => url,
    isClosed: () => false,
    screenshot: async () => Buffer.alloc(2048, 1),
    mainFrame: () => page,
    frames: () => [],
    on(event: string, fn: (arg: unknown) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
      return page;
    },
    once(event: string, fn: (arg: unknown) => void) {
      return page.on(event, fn);
    },
    off(event: string, fn: (arg: unknown) => void) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((f) => f !== fn),
      );
      return page;
    },
    navigate() {
      for (const fn of listeners.get("framenavigated") ?? []) fn(page);
    },
  };
  return page as unknown as Page & { navigate(): void };
}

/**
 * A page whose screenshot takes `ms`. Through a CDP session (`Page.captureScreenshot`) it logs
 * when each capture starts and ends and the parameters it was asked with.
 */
function slowPage(ms: number, name: string, log: string[], params: unknown[] = []): Page {
  const page = fakePage() as unknown as Record<string, unknown>;
  page.screenshot = async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return Buffer.alloc(1024, 2);
  };
  page.context = () => ({
    newCDPSession: async () => ({
      async send(method: string, p: unknown) {
        if (method !== "Page.captureScreenshot") throw new Error(`unexpected ${method}`);
        params.push(p);
        log.push(`${name} start`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        log.push(`${name} end`);
        return { data: Buffer.alloc(1024, 2).toString("base64") };
      },
      detach: async () => {},
    }),
  });
  return page as unknown as Page;
}

/** A page whose screenshot (through CDP) is held until `release()`; `log` notes when it starts and ends. */
function heldPage(name: string, log: string[]): { page: Page; release(): void } {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const page = fakePage() as unknown as Record<string, unknown>;
  page.context = () => ({
    newCDPSession: async () => ({
      async send() {
        log.push(`${name} start`);
        await held;
        log.push(`${name} end`);
        return { data: Buffer.alloc(1024, 2).toString("base64") };
      },
      detach: async () => {},
    }),
  });
  return { page: page as unknown as Page, release: () => release() };
}

/** A context whose tracing writes a zip holding whatever `content()` says the page shows. */
function fakeContext(pages: Page[], content: () => string) {
  const calls: string[] = [];
  const context = {
    pages: () => pages,
    tracing: {
      async start(o: { name: string }) {
        calls.push(`start ${o.name}`);
      },
      async stop(o: { path: string }) {
        calls.push("stop");
        mkdirSync(join(o.path, ".."), { recursive: true });
        writeFileSync(o.path, zip({ "trace.trace": content(), "trace.network": "{}", "resources/a.png": "x" }));
      },
    },
  };
  return { context: context as unknown as BrowserContext, calls };
}

async function open(
  settings: Partial<RecordPlan>,
  context: BrowserContext,
  redactor = new Redactor(),
  guard = new VaultGuard(),
  dialogs?: RecordingOptions["dialogs"],
) {
  const r = await Recording.open({
    identity: { id: "work", env: sb.env },
    settings: { screenshots: false, traces: false, ...settings },
    context,
    redactor,
    guard,
    title: "test client",
    ...(dialogs ? { dialogs } : {}),
  });
  if (!r) throw new Error("no recording");
  return { r, redactor, guard };
}

describe("a read the engine turns into page events", () => {
  it("is browser_read of the text on Camoufox, and nothing on Chrome", () => {
    expect(engineMoves("camoufox", "browser_read", { text: true })).toBe(true);
    expect(engineMoves("camoufox", "browser_read", {})).toBe(false);
    expect(engineMoves("camoufox", "browser_snapshot", {})).toBe(false);
    expect(engineMoves("chrome", "browser_read", { text: true })).toBe(false);
    expect(engineMoves(undefined, "browser_read", { text: true })).toBe(false);
  });
});

describe("zip reading", () => {
  it("reads the text of deflated entries and leaves images out", () => {
    const texts = zipTexts(zip({ "a.trace": "hello", "b.png": "img", "c.network": '{"x":1}' }));
    expect(texts).toEqual([
      { name: "a.trace", text: "hello" },
      { name: "c.network", text: '{"x":1}' },
    ]);
    expect(() => zipTexts(Buffer.from("not a zip at all, sorry"))).toThrow(/not a zip/);
  });

  it.each(["response", "request", "snapshot"])("discards a live trace with a vault value in a %s body", (kind) => {
    const redactor = new Redactor();
    redactor.add("fixture-value", "mail password");
    const file = `resources/${"b".repeat(40)}.txt`;
    const trace = join(sb.home, "trace-123.trace");
    const network = join(sb.home, "trace-123.network");
    const other = join(sb.home, "trace-456.trace");
    mkdirSync(join(sb.home, "resources"));
    writeFileSync(join(sb.home, file), "fixture-value");
    writeFileSync(other, "{}");
    const snapshot = { resourceOverrides: [{ url: "https://example.com", file }] };
    const resource =
      kind === "request" ? { request: { postData: { _file: file } } } : { response: { content: { _file: file } } };
    writeFileSync(trace, kind === "snapshot" ? JSON.stringify({ snapshot }) : "{}");
    writeFileSync(network, kind === "snapshot" ? "{}" : JSON.stringify({ snapshot: resource }));
    checkLiveTrace(sb.home, "trace-123", redactor);
    expect(existsSync(join(sb.home, file))).toBe(false);
    expect(existsSync(trace)).toBe(false);
    expect(existsSync(network)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it("keeps paths outside the live trace resources untouched", () => {
    const redactor = new Redactor();
    redactor.add("fixture-value", "mail password");
    const file = `${"a".repeat(40)}.txt`;
    mkdirSync(join(sb.home, "resources"));
    const outside = join(sb.home, file);
    writeFileSync(outside, "fixture-value");
    writeFileSync(
      join(sb.home, "trace-123.trace"),
      JSON.stringify([{ file: outside }, { _file: `resources/../${file}` }]),
    );
    writeFileSync(join(sb.home, "trace-123.network"), "{}");
    checkLiveTrace(sb.home, "trace-123", redactor);
    expect(existsSync(outside)).toBe(true);
  });

  it("discards the network log when the live trace cannot be read", () => {
    const network = join(sb.home, "trace-123.network");
    mkdirSync(join(sb.home, "trace-123.trace"));
    writeFileSync(network, "{}");
    checkLiveTrace(sb.home, "trace-123", new Redactor());
    expect(existsSync(network)).toBe(false);
  });

  it("finds a password or a one-time code in a trace, in its encodings, but not a username", () => {
    const redactor = new Redactor();
    redactor.add("alice@example.com", "mail username");
    redactor.add('Pa55 w0rd&"x"', "mail password");
    const file = join(sb.home, "t.zip");
    writeFileSync(file, zip({ "trace.network": `{"postData":"user=alice%40example.com&pw=Pa55+w0rd%26%22x%22"}` }));
    expect(traceLeaks(file, redactor)).toEqual(["mail password"]);
    writeFileSync(file, zip({ "trace.trace": "Signed in as alice@example.com" }));
    expect(traceLeaks(file, redactor)).toEqual([]);
    // A vault's secret extra field (a PIN) counts as a secret; a choice (a profile) does not.
    redactFields(redactor, "app", { pin: "4826-1937", profile: "Staff profile" }, ["profile"]);
    writeFileSync(file, zip({ "trace.trace": `{"fill":"4826-1937"} {"select":"Staff profile"}` }));
    expect(traceLeaks(file, redactor)).toEqual(["app secret pin"]);
    writeFileSync(file, "garbage");
    expect(traceLeaks(file, redactor)).toEqual(["unreadable"]);
  });
});

describe("a recording", () => {
  it("writes screenshots and an index per step, without the query string, and nothing for read-only work", async () => {
    const page = fakePage();
    const { context } = fakeContext([page], () => "");
    const { r } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", element: "Sign in button", ok: true, page, screenshot: true });
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    expect(rec).toMatchObject({ steps: 1, screenshots: 1, traces: [], title: "test client" });
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps[0]).toMatchObject({
      tool: "browser_click",
      element: "Sign in button",
      url: "https://example.com/app",
    });
    expect(readdirSync(join(rec!.dir, "steps"))).toEqual(["001-browser_click.jpg"]);
    expect(index.ended).toBeTruthy();
  });

  it("takes no screenshot of a tab --strict-captures holds, and says so in the index", async () => {
    const page = fakePage();
    let held = true;
    coverCaptures(page, {
      check: () => {
        if (held) throw new Error(STRICT_REFUSAL);
      },
      hides: () => false,
    });
    const { context } = fakeContext([page], () => "");
    const { r } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", element: "Next", ok: true, page, screenshot: true });
    await r.settled();
    held = false;
    await r.afterStep({ tool: "browser_click", element: "Next", ok: true, page, screenshot: true });
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps[0].note).toBe(STRICT_NOTE);
    expect(index.steps[0].screenshot).toBeUndefined();
    expect(index.steps[1].note).toBeUndefined();
    expect(index.steps[1].screenshot).toBe("steps/002-browser_click.jpg");
  });

  it("takes no screenshot for browser_tabs list, and one for the tab actions that change what is shown", () => {
    expect(changesNothing("browser_tabs", { action: "list" })).toBe(true);
    for (const action of ["select", "new", "close"])
      expect(changesNothing("browser_tabs", { action }), action).toBe(false);
    expect(changesNothing("browser_click", { action: "list" })).toBe(false);
  });

  it("lets a call that only reads go on while the last step's shot is held, and an acting call after it waits for that shot", async () => {
    const log: string[] = [];
    const { page, release } = heldPage("click", log);
    const { context } = fakeContext([page], () => "");
    const { r } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", ok: true, page, screenshot: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log).toEqual(["click start"]);
    // A snapshot returns while the shot is held.
    const read = await Promise.race([
      r.settledFor("browser_snapshot", {}).then(() => "returned"),
      new Promise((resolve) => setTimeout(resolve, 200, "waited")),
    ]);
    expect(read).toBe("returned");
    // A click after it still waits for the same shot, and goes on once it is on disk.
    let acted = false;
    const acting = r.settledFor("browser_click", { target: "e2" }).then(() => {
      acted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(acted).toBe(false);
    release();
    await acting;
    expect(acted).toBe(true);
    expect(log).toEqual(["click start", "click end"]);
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps).toHaveLength(1);
    expect(index.steps[0]).toMatchObject({
      n: 1,
      tool: "browser_click",
      screenshot: join("steps", "001-browser_click.jpg"),
    });
  });

  it("waits for the last shot before every call but the reads on its list", async () => {
    const log: string[] = [];
    const { page, release } = heldPage("click", log);
    const { context } = fakeContext([page], () => "");
    const { r } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", ok: true, page, screenshot: true });
    const returns = async (tool: string, args: Record<string, unknown> = {}) =>
      await Promise.race([
        r.settledFor(tool, args).then(() => true),
        new Promise<boolean>((resolve) => setTimeout(resolve, 50, false)),
      ]);
    const reads: [string, Record<string, unknown>][] = [
      ["browser_snapshot", {}],
      ["browser_find", { text: "Sign in" }],
      ["browser_read", { target: "e3" }],
      ["browser_wait_for", { text: "Done" }],
      ["browser_tabs", { action: "list" }],
      ["browser_console_messages", {}],
      ["browser_network_requests", {}],
      ["browser_network_request", { index: 1 }],
    ];
    for (const [tool, args] of reads) expect(await returns(tool, args), tool).toBe(true);
    const others: [string, Record<string, unknown>][] = [
      ["browser_click", { target: "e2" }],
      ["browser_type", { target: "e1", text: "x" }],
      ["browser_hover", { target: "e2" }],
      ["browser_tabs", { action: "select", index: 1 }],
      ["browser_navigate", { url: "https://example.com" }],
      ["browser_take_screenshot", {}],
      ["browser_evaluate", { function: "() => 1" }],
      ["browser_run_code_unsafe", { code: "1" }],
      ["browser_batch", { actions: [] }],
      ["browser_close", {}],
      ["browser_extract", {}],
    ];
    for (const [tool, args] of others) expect(await returns(tool, args), tool).toBe(false);
    release();
    await r.close();
  });

  it("makes a read wait too when the host around it changes what a tab shows, and tells whose shot is pending", async () => {
    const log: string[] = [];
    const { page, release } = heldPage("click", log);
    const other = fakePage("https://example.com/other");
    const { context } = fakeContext([page, other], () => "");
    const { r } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", ok: true, page, screenshot: true });
    // Bringing the shot's own tab to front changes nothing it shows; another tab would.
    expect(r.shootingBesides(page)).toBe(false);
    expect(r.shootingBesides(other)).toBe(true);
    expect(r.shootingBesides(undefined)).toBe(true);
    let read = false;
    const reading = r.settledFor("browser_snapshot", {}, true).then(() => {
      read = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(read).toBe(false);
    release();
    await reading;
    expect(r.shootingBesides(other)).toBe(false);
    await r.close();
  });

  it("returns from a step before its screenshot is written, and stop waits for it", async () => {
    const params: unknown[] = [];
    const page = slowPage(200, "click", [], params);
    const { context } = fakeContext([page], () => "");
    const { r } = await open({ screenshots: true }, context);
    const t0 = performance.now();
    await r.afterStep({ tool: "browser_click", ok: true, page, screenshot: true });
    expect(performance.now() - t0).toBeLessThan(50);
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps[0]).toMatchObject({
      n: 1,
      tool: "browser_click",
      screenshot: join("steps", "001-browser_click.jpg"),
    });
    expect(existsSync(join(rec!.dir, "steps", "001-browser_click.jpg"))).toBe(true);
    expect(params).toEqual([{ format: "jpeg", quality: 60, optimizeForSpeed: true, captureBeyondViewport: false }]);
  });

  it("skips the shot when Chrome's capture fails, detaches that session and opens another for the next", async () => {
    const page = fakePage() as unknown as Record<string, unknown>;
    let sessions = 0;
    const sent: string[] = [];
    const detached: number[] = [];
    page.context = () => ({
      newCDPSession: async () => {
        const n = ++sessions;
        return {
          async send() {
            sent.push(`session ${n}`);
            if (n === 1) throw new Error("Target closed");
            return { data: Buffer.alloc(512, 3).toString("base64") };
          },
          detach: async () => {
            detached.push(n);
          },
        };
      },
    });
    const { context } = fakeContext([page as unknown as Page], () => "");
    const { r } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", ok: true, page: page as unknown as Page, screenshot: true });
    await r.afterStep({ tool: "browser_type", ok: true, page: page as unknown as Page, screenshot: true });
    await r.close();
    expect(sent).toEqual(["session 1", "session 2"]);
    // The session that failed is let go of, not left attached to the page.
    expect(detached).toEqual([1]);
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps.map((s: { screenshot?: string }) => s.screenshot)).toEqual([
      undefined,
      join("steps", "002-browser_type.jpg"),
    ]);
    expect(readFileSync(join(rec!.dir, "steps", "002-browser_type.jpg"))).toEqual(Buffer.alloc(512, 3));
  });

  it("does not wait on Playwright's screenshot when Chrome's capture fails, as behind an open dialog", async () => {
    const page = fakePage() as unknown as Record<string, unknown>;
    let playwright = 0;
    page.screenshot = () => {
      playwright++;
      return new Promise(() => {}); // what a page an open dialog holds does
    };
    page.context = () => ({
      newCDPSession: async () => ({
        async send() {
          throw new Error("Unable to capture screenshot");
        },
        detach: async () => {},
      }),
    });
    const { context } = fakeContext([page as unknown as Page], () => "");
    const { r } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", ok: true, page: page as unknown as Page, screenshot: true });
    const t0 = performance.now();
    await r.settledFor("browser_type", {});
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(playwright).toBe(0);
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps.map((s: { screenshot?: string }) => s.screenshot)).toEqual([undefined]);
  });

  it("skips the shot of a page a dialog holds, one open before the shot or one that opens during it", async () => {
    const page = fakePage() as unknown as Record<string, unknown>;
    let sends = 0;
    page.context = () => ({
      newCDPSession: async () => ({
        send() {
          sends++;
          return new Promise(() => {}); // Chrome's capture behind an open dialog
        },
        detach: async () => {},
      }),
    });
    let held = false;
    const opened = new Set<() => void>();
    const dialogs = {
      holds: () => held,
      opens: (_page: Page, then: () => void) => {
        opened.add(then);
        return () => opened.delete(then);
      },
    };
    const { context } = fakeContext([page as unknown as Page], () => "");
    const { r } = await open({ screenshots: true }, context, undefined, undefined, dialogs);
    // A dialog opens while the shot is taken: the shot ends there, not after 5 s.
    await r.afterStep({ tool: "browser_click", ok: true, page: page as unknown as Page, screenshot: true });
    await vi.waitFor(() => expect(sends).toBe(1));
    held = true;
    for (const then of opened) then();
    const t0 = performance.now();
    await r.settledFor("browser_type", {});
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(opened.size).toBe(0);
    // The dialog is still open at the next step: no capture is tried.
    await r.afterStep({ tool: "browser_type", ok: true, page: page as unknown as Page, screenshot: true });
    await r.settled();
    expect(sends).toBe(1);
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps.map((s: { screenshot?: string }) => s.screenshot)).toEqual([undefined, undefined]);
    // The index says why, as for a page the vault holds.
    expect(index.steps.map((s: { note?: string }) => s.note)).toEqual([DIALOG_NOTE, DIALOG_NOTE]);
  });

  it("notes a step the host gives no shot because a dialog holds its page", async () => {
    const { context } = fakeContext([], () => "");
    const { r } = await open({ screenshots: true }, context);
    const page = fakePage() as unknown as Page;
    await r.afterStep({ tool: "browser_click", ok: true, page, screenshot: false, note: DIALOG_NOTE });
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps[0]).toMatchObject({ n: 1, tool: "browser_click", note: DIALOG_NOTE });
    expect(index.steps[0].screenshot).toBeUndefined();
  });

  it("takes the shots one at a time in step order, so a slow shot keeps the next one waiting", async () => {
    const log: string[] = [];
    const slow = slowPage(150, "first", log);
    const fast = slowPage(5, "second", log);
    const { context } = fakeContext([slow, fast], () => "");
    const { r } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", ok: true, page: slow, screenshot: true });
    await r.afterStep({ tool: "browser_type", ok: true, page: fast, screenshot: true });
    await r.settled();
    // One shot at a time, in step order: the faster second shot waits for the first.
    expect(log).toEqual(["first start", "first end", "second start", "second end"]);
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(
      index.steps.map((s: { n: number; tool: string; screenshot?: string }) => [s.n, s.tool, s.screenshot]),
    ).toEqual([
      [1, "browser_click", join("steps", "001-browser_click.jpg")],
      [2, "browser_type", join("steps", "002-browser_type.jpg")],
    ]);
  });

  it("decides at the call: a page held then gets no shot even when released before the shot would run", async () => {
    const log: string[] = [];
    const first = slowPage(150, "first", log);
    const held = slowPage(5, "held", log) as Page & { navigate(): void };
    const { context } = fakeContext([first, held], () => "");
    const { r, guard } = await open({ screenshots: true }, context);
    guard.mark(held);
    await r.afterStep({ tool: "browser_click", ok: true, page: first, screenshot: true });
    await r.afterStep({ tool: "browser_type", ok: true, page: held, screenshot: true });
    // Released while the first shot still runs, before the held page's turn would come.
    held.navigate();
    await guard.settled();
    expect(guard.holds(held)).toBe(false);
    await r.settled();
    expect(log).toEqual(["first start", "first end"]);
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps[1].note).toMatch(/no screenshot: the page holds vault or sensitive values/);
    expect(index.steps[1].screenshot).toBeUndefined();
  });

  it("looks again when the shot runs: a page free at the call but held by then gets no shot", async () => {
    const log: string[] = [];
    const first = slowPage(150, "first", log);
    const later = slowPage(5, "later", log);
    const { context } = fakeContext([first, later], () => "");
    const { r, guard } = await open({ screenshots: true }, context);
    await r.afterStep({ tool: "browser_click", ok: true, page: first, screenshot: true });
    await r.afterStep({ tool: "browser_type", ok: true, page: later, screenshot: true });
    // Held while its shot waits behind the first one. The host's calls that mark a page wait for
    // the pending shot first (`settled`); the shot checks again all the same.
    guard.mark(later);
    await r.settled();
    expect(log).toEqual(["first start", "first end"]);
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps[1].note).toMatch(/no screenshot: the page holds vault or sensitive values/);
    expect(index.steps[1].screenshot).toBeUndefined();
  });

  it("stops the trace before a secret, keeps it stopped while the page holds it, and starts again after it navigates", async () => {
    const page = fakePage();
    let shows = "the form";
    const { context, calls } = fakeContext([page], () => shows);
    const { r, redactor } = await open({ traces: true, screenshots: true }, context);
    expect(calls).toEqual(["start segment-1"]);
    await r.pauseForSecret(page);
    redactor.add("hunter2-secret", "mail password");
    expect(calls).toEqual(["start segment-1", "stop"]);
    await r.beforeCall(); // the page still holds the value: no new trace
    await r.afterStep({ tool: "browser_type", ok: true, page, screenshot: true });
    expect(calls).toEqual(["start segment-1", "stop"]);
    page.navigate();
    await r.beforeCall();
    expect(calls).toEqual(["start segment-1", "stop", "start segment-2"]);
    shows = "a page that echoes hunter2-secret";
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.steps[0].note).toMatch(/no screenshot: the page holds vault or sensitive values/);
    expect(index.steps[0].screenshot).toBeUndefined();
    expect(index.traces.map((t: { file: string; discarded?: string }) => [t.file, t.discarded ?? "kept"])).toEqual([
      ["trace-1.zip", "kept"],
      ["trace-2.zip", "deleted: it held a vault or sensitive value"],
    ]);
    expect(existsSync(join(rec!.dir, "trace-2.zip"))).toBe(false);
    expect(rec!.traces.map((t) => t.file)).toEqual([join(rec!.dir, "trace-1.zip")]);
    expect(existsSync(tracesTmpDir("work", sb.env))).toBe(false);
  });

  it('keeps only the traces with a failed step by default ("failed")', async () => {
    const page = fakePage();
    const { context } = fakeContext([page], () => "");
    const { r } = await open({ traces: "failed" }, context);
    await r.afterStep({ tool: "browser_click", ok: true, page, screenshot: false });
    await r.pauseForSecret(page); // ends segment 1, whose only step worked
    page.navigate();
    await r.beforeCall();
    await r.afterStep({ tool: "browser_click", ok: false, page, screenshot: false });
    await r.close();
    const [rec] = listRecordings("work", sb.env);
    const index = JSON.parse(readFileSync(join(rec!.dir, "index.json"), "utf8"));
    expect(index.traces.map((t: { file: string; discarded?: string }) => [t.file, t.discarded ?? "kept"])).toEqual([
      ["trace-1.zip", "deleted: no step failed (traces are kept for failed steps only)"],
      ["trace-2.zip", "kept"],
    ]);
    expect(rec!.traces.map((t) => t.file)).toEqual([join(rec!.dir, "trace-2.zip")]);
  });

  it("keeps the recordings under the size cap, the oldest going first", async () => {
    for (const name of ["20261101-000000-000", "20261102-000000-000"]) {
      const dir = join(recordingsDir("work", sb.env), name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "index.json"),
        JSON.stringify({ version: 1, identity: "work", title: "old", started: "x", steps: [], traces: [], notes: [] }),
      );
      writeFileSync(join(dir, "big.bin"), Buffer.alloc(4 * 1024 ** 2));
    }
    const page = fakePage();
    const { context } = fakeContext([page], () => "");
    const { r } = await open({ screenshots: true, maxSize: "10MB" }, context);
    // At start, older recordings may take half the cap: the oldest goes.
    expect(listRecordings("work", sb.env).map((x) => x.name)).not.toContain("20261101-000000-000");
    await r.afterStep({ tool: "browser_click", ok: true, page, screenshot: true });
    expect(listRecordings("work", sb.env).length).toBe(2);
  });
});

describe("the trace viewer", () => {
  it("is patchright-core's own show-trace on 127.0.0.1, never npx", () => {
    const { command, args } = traceViewerCommand("/tmp/trace-1.zip");
    expect(command).toBe(process.execPath);
    expect(args[0]).toMatch(/patchright-core[/\\]cli\.js$/);
    expect(args.slice(1)).toEqual(["show-trace", "--host", "127.0.0.1", "--port", "0", "/tmp/trace-1.zip"]);
  });
});
