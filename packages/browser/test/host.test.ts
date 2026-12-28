import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext } from "patchright-core";
import {
  type Engine,
  type IdentityRef,
  type LaunchRequest,
  type LaunchedBrowser,
  selectEngine,
  usesChromeEngine,
} from "../src/engine.js";
import { readHealth } from "../src/health.js";
import { writeDetectedHealth } from "../src/health-detect.js";
import { writeIdentitySettings } from "../src/settings.js";
import {
  CallIdleTimer,
  SERVER_INFO,
  SESSION_END_WAIT_MS,
  SessionEnds,
  createHost,
  mergeTextParts,
  serve,
  unseenReason,
  withoutUnchosenUserTab,
} from "../src/host.js";
import { SESSION_META_KEY } from "../src/session.js";
import { routeRewriteTool } from "../src/route-rewrite.js";
import { TURNO_TOOLS, type TurnoTool, checkTurnoTools, turnoZod } from "../src/tools.js";
import { type IdleTimerLike, type McpConfig, upstream } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The host in process, without a browser: the tool list, the turno tool registry, how calls
 * are routed, and which engine a config selects. A fake engine records launches and fails
 * them, so nothing here starts Chrome (the real Chrome runs are in chrome-lifecycle.test.ts).
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

async function config(options: Record<string, unknown> = {}): Promise<McpConfig> {
  return await upstream().tools.resolveCLIConfigForMCP(
    { browser: "chrome", userDataDir: `${sb.home}/profile`, ...options },
    {},
  );
}

/** A test-only turno tool: echoes its argument without the browser. */
function echoTool(): TurnoTool {
  const z = turnoZod();
  return {
    schema: {
      name: "turno_test_echo",
      title: "Echo (test)",
      description: "Returns its text argument.",
      inputSchema: z.object({ text: z.string().describe("Text to echo") }),
      type: "readOnly",
    },
    browser: false,
    async handle(ctx, params) {
      return {
        content: [
          { type: "text", text: `echo: ${String(params.text)}` },
          { type: "text", text: `client: ${ctx.clientInfo.clientName}` },
        ],
      };
    },
  };
}

function failingEngine(): Engine & { launches: LaunchRequest[] } {
  const launches: LaunchRequest[] = [];
  return {
    id: "chrome",
    launches,
    async launch(request) {
      launches.push(request);
      throw new Error("no browser in this test");
    },
  };
}

async function connect(
  cfg: McpConfig,
  turnoTools: TurnoTool[],
  engine: Engine,
  identity?: IdentityRef,
): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await serve(
    createHost({ config: cfg, cliOptions: {}, turnoTools, engine, ...(identity ? { identity } : {}) }),
    serverSide,
  );
  const client = new Client({ name: "host-test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

describe("host", () => {
  it("leaves a turno tool out with its capability, and refuses it the same way", async () => {
    const client = await connect({ ...(await config()), capabilities: [] }, [routeRewriteTool()], failingEngine());
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("browser_route_rewrite");
    const res = await client.callTool({ name: "browser_route_rewrite", arguments: { pattern: "**", request: {} } });
    expect((res.content as { text: string }[])[0]!.text).toMatch(/not available: the network capability is off/);
  });

  it("does not offer browser_route fields turno refuses", async () => {
    const client = await connect({ ...(await config()), capabilities: ["network"] }, [], failingEngine());
    const route = (await client.listTools()).tools.find((t) => t.name === "browser_route");
    const fields = Object.keys((route?.inputSchema.properties ?? {}) as object);
    expect(fields).toEqual(expect.arrayContaining(["pattern", "status", "body", "bodyFile", "resourceType", "abort"]));
    expect(fields).not.toContain("upstream");
    expect(fields).not.toContain("allowOrigin");
    await client.close();
  });

  it("lists the stock tools first, then the turno tools, rendered like stock tools", async () => {
    // No default capabilities, so the list is upstream's core tools (the contract test pins the defaults).
    const client = await connect({ ...(await config()), capabilities: [] }, [echoTool()], failingEngine());
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toHaveLength(26);
    expect(names.at(-1)).toBe("turno_test_echo");
    expect(names.slice(0, 2)).toEqual(["browser_close", "browser_resize"]);
    const echo = tools.at(-1)!;
    expect(echo.annotations).toEqual({
      title: "Echo (test)",
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(echo.inputSchema).toMatchObject({
      type: "object",
      properties: { text: { type: "string", description: "Text to echo" } },
      required: ["text"],
    });
    expect(client.getServerVersion()).toEqual(SERVER_INFO);
    await client.close();
  });

  it("calls a turno tool without launching the browser, and joins its text parts", async () => {
    const engine = failingEngine();
    const client = await connect(await config(), [echoTool()], engine);
    const res = await client.callTool({ name: "turno_test_echo", arguments: { text: "hi" } });
    expect(res).toEqual({ content: [{ type: "text", text: "echo: hi\nclient: host-test" }] });
    expect(engine.launches).toEqual([]);
    await client.close();
  });

  it("hands a turno tool the client session mcpd put in _meta, and nothing when it is missing or malformed", async () => {
    const seen: (string | undefined)[] = [];
    const z = turnoZod();
    const sessionTool: TurnoTool = {
      schema: {
        name: "turno_test_session",
        title: "Session (test)",
        description: "Reports the session.",
        inputSchema: z.object({}),
        type: "readOnly",
      },
      browser: false,
      async handle(ctx) {
        seen.push(ctx.session);
        return { content: [{ type: "text", text: `session: ${ctx.session ?? "none"}` }] };
      },
    };
    const engine = failingEngine();
    const client = await connect(await config(), [sessionTool], engine);
    const call = (meta?: Record<string, unknown>) =>
      client.callTool({ name: "turno_test_session", arguments: {}, ...(meta ? { _meta: meta } : {}) });
    expect(await call({ [SESSION_META_KEY]: "0b6f5c1e-2a43-4d4c-9b0e-5d7a1f3c2e11" })).toEqual({
      content: [{ type: "text", text: "session: 0b6f5c1e-2a43-4d4c-9b0e-5d7a1f3c2e11" }],
    });
    await call();
    await call({ [SESSION_META_KEY]: 42 });
    await call({ [SESSION_META_KEY]: "has space" });
    await call({ [SESSION_META_KEY]: "x".repeat(129) });
    expect(seen).toEqual(["0b6f5c1e-2a43-4d4c-9b0e-5d7a1f3c2e11", undefined, undefined, undefined, undefined]);
    expect(engine.launches).toEqual([]);
    await client.close();
  });

  it("rejects bad arguments of a turno tool with upstream's message", async () => {
    const client = await connect(await config(), [echoTool()], failingEngine());
    const res = await client.callTool({ name: "turno_test_echo", arguments: { text: 5 } });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toMatch(
      /^### Error\nInvalid arguments for tool "turno_test_echo":\n.*expected string/s,
    );
    await client.close();
  });

  it("sends stock tools to the engine's browser, launched on demand, and reports a failed launch as a tool error", async () => {
    const engine = failingEngine();
    const client = await connect(await config(), [], engine);
    expect(engine.launches).toEqual([]);
    const res = await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect(res).toEqual({
      content: [{ type: "text", text: "### Error\nError: no browser in this test" }],
      isError: true,
    });
    // The next call tries again instead of keeping the failure.
    await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect(engine.launches).toHaveLength(2);
    expect(engine.launches[0]).toMatchObject({
      title: "host-test",
      clientInfo: { clientName: "host-test", cwd: process.cwd() },
    });
    expect(engine.launches[1]!.title).toBe("host-test (2)");
    await client.close();
  });
});

/**
 * An engine whose browser is a fake context: one page that "shows" nothing, so a health check
 * on it fails as a signed-out page would.
 */
function signedOutEngine(): Engine & { launches: LaunchRequest[]; closed: number } {
  const engine = {
    id: "chrome" as const,
    launches: [] as LaunchRequest[],
    closed: 0,
    async launch(request: LaunchRequest): Promise<LaunchedBrowser> {
      engine.launches.push(request);
      const timeout = Object.assign(new Error("Timeout 10000ms exceeded"), { name: "TimeoutError" });
      const missing = {
        first: () => missing,
        filter: () => missing,
        and: () => missing,
        waitFor: async () => Promise.reject(timeout),
      };
      const page = Object.assign(new EventEmitter(), {
        url: () => "about:blank",
        content: async () => "",
        goto: async () => null,
        getByText: () => missing,
        locator: () => missing,
        mainFrame: () => page,
        frames: () => [page],
        close: async () => {},
      });
      const context = Object.assign(new EventEmitter(), { pages: () => [page], newPage: async () => page });
      return {
        engine: "chrome",
        context: context as unknown as BrowserContext,
        isOpen: () => true,
        async close() {
          engine.closed++;
        },
      };
    },
  };
  return engine;
}

describe("identity", () => {
  it("passes the identity to the engine", async () => {
    const engine = failingEngine();
    const client = await connect(await config(), [], engine, { id: "client", env: sb.env });
    await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect(engine.launches[0]!.identity).toEqual({ id: "client", env: sb.env });
    await client.close();
  });

  it("fails a call with NEEDS_AUTH when the health check finds no signed-in page, and closes that Chrome", async () => {
    writeIdentitySettings("client", { health: { url: "https://mail.example.com/", text: "Inbox" } }, sb.env);
    const engine = signedOutEngine();
    const client = await connect(await config(), [], engine, { id: "client", env: sb.env });
    const res = await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect(res.isError).toBe(true);
    const text = (res.content as { text: string }[])[0]!.text;
    expect(text).toMatch(
      /^### Error\nError: NEEDS_AUTH: browser identity "client" is not signed in: the page did not show "Inbox" at https:\/\/mail\.example\.com\//,
    );
    expect(text).toContain("`turno-browser login client`");
    expect(engine.closed).toBe(1);
    expect(readHealth("client", sb.env)).toMatchObject({ status: "needs_auth", url: "https://mail.example.com/" });

    // Right after, calls fail the same way without opening another Chrome.
    const again = await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect((again.content as { text: string }[])[0]!.text).toMatch(/NEEDS_AUTH/);
    expect(engine.launches).toHaveLength(1);
    await client.close();
  });

  it("never refuses a call for the check login found, which is a guess", async () => {
    writeDetectedHealth("found", sb.env, { url: "https://bank.example.com/", selector: "#account" });
    const client = await connect(await config(), [], signedOutEngine(), { id: "found", env: sb.env });
    const res = await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect((res.content as { text: string }[])[0]!.text).not.toMatch(/NEEDS_AUTH/);
    expect(readHealth("found", sb.env)).toMatchObject({ status: "needs_auth", url: "https://bank.example.com/" });
    await client.close();
  });

  it("runs no health check for an identity without one", async () => {
    const engine = failingEngine();
    const client = await connect(await config(), [], engine, { id: "plain", env: sb.env });
    const res = await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect((res.content as { text: string }[])[0]!.text).toBe("### Error\nError: no browser in this test");
    expect(readHealth("plain", sb.env)).toBeUndefined();
    await client.close();
  });
});

/** An idle timer that records what the session does with it, instead of counting. */
function recordingTimer(): IdleTimerLike & { events: string[]; armed: boolean } {
  const timer = {
    events: [] as string[],
    armed: false,
    poke() {
      timer.events.push("poke");
      timer.armed = true;
    },
    dispose() {
      timer.events.push("dispose");
      timer.armed = false;
    },
  };
  return timer;
}

/** An engine whose fake browser has one blank page and the given idle timer. */
function idleEngine(idleTimer: IdleTimerLike): Engine {
  return {
    id: "chrome",
    async launch(): Promise<LaunchedBrowser> {
      const page = Object.assign(new EventEmitter(), {
        url: () => "about:blank",
        isClosed: () => false,
        close: async () => {},
        frames: () => [],
        mainFrame: () => undefined,
      });
      const context = Object.assign(new EventEmitter(), {
        pages: () => [page],
        newPage: async () => page,
        browser: () => null,
      });
      return {
        engine: "chrome",
        context: context as unknown as BrowserContext,
        isOpen: () => true,
        idleTimer,
        async close() {},
      };
    },
  };
}

describe("a person step on a headless Chrome", () => {
  it("starts only while the live view has a viewer, and otherwise says how to open one", () => {
    expect(unseenReason({ viewerCount: 1 }, "work")).toBeUndefined();
    expect(unseenReason({ viewerCount: 0 }, "work")).toContain("`turno-browser live work`");
    expect(unseenReason(undefined, "work")).toContain("`turno-browser set work --live true`");
    expect(unseenReason(undefined, undefined)).toContain("without --headless");
  });
});

describe("idle limit", () => {
  it("does not count while a call runs, and counts again from the end of the last call", async () => {
    const timer = recordingTimer();
    let release!: () => void;
    const seen: boolean[] = [];
    const z = turnoZod();
    const slow: TurnoTool = {
      schema: {
        name: "turno_test_slow",
        title: "Slow (test)",
        description: "Waits until the test releases it.",
        inputSchema: z.object({}),
        type: "readOnly",
      },
      async handle() {
        seen.push(timer.armed);
        await new Promise<void>((r) => {
          release = r;
        });
        seen.push(timer.armed);
        return { content: [{ type: "text", text: "done" }] };
      },
    };
    const client = await connect(await config(), [slow], idleEngine(timer));
    const call = client.callTool({ name: "turno_test_slow", arguments: {} });
    await vi.waitFor(() => expect(release).toBeDefined());
    // A call longer than the idle limit must not have Chrome closed under it.
    expect(timer.armed).toBe(false);
    release();
    expect(await call).toEqual({ content: [{ type: "text", text: "done" }] });
    expect(seen).toEqual([false, false]);
    expect(timer.armed).toBe(true);
    expect(timer.events.at(-1)).toBe("poke");
    await client.close();
  });

  it("keeps counting stopped until the last of two overlapping calls ends", () => {
    const inner = recordingTimer();
    const timer = new CallIdleTimer(inner, () => true);
    const a = timer.begin();
    const b = timer.begin();
    timer.poke(); // upstream pokes at the start of each call
    expect(inner.armed).toBe(false);
    a();
    expect(inner.armed).toBe(false);
    b();
    expect(inner.armed).toBe(true);
    b(); // ending twice changes nothing
    inner.dispose();
    timer.poke();
    expect(inner.armed).toBe(true);
  });

  it("does not start counting again for a browser that already closed", () => {
    const inner = recordingTimer();
    let open = true;
    const timer = new CallIdleTimer(inner, () => open);
    const end = timer.begin();
    open = false;
    end();
    expect(inner.armed).toBe(false);
    timer.poke();
    expect(inner.armed).toBe(false);
  });
});

describe("session ends", () => {
  const A = "aaaaaaaa-1111-4111-8111-111111111111";
  const B = "bbbbbbbb-2222-4222-8222-222222222222";
  afterEach(() => vi.useRealTimers());

  /** Whether `p` has settled once the microtasks queued so far ran. */
  async function settledNow(p: Promise<unknown>): Promise<boolean> {
    let done = false;
    void p.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    return done;
  }

  it("holds a session's call until its end is done", async () => {
    vi.useFakeTimers();
    const ends = new SessionEnds();
    let finish!: () => void;
    const ending = ends.run(
      A,
      () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    );
    const call = ends.settled(A);
    expect(await settledNow(call)).toBe(false);
    finish();
    expect(await settledNow(call)).toBe(true);
    await ending;
    // With the end done, the next call does not wait.
    expect(await settledNow(ends.settled(A))).toBe(true);
  });

  it("lets a call go on once the bound passes when the end never settles, and leaves the tabs to it", async () => {
    vi.useFakeTimers();
    const ends = new SessionEnds();
    let overtaken!: () => boolean;
    void ends.run(A, (o) => {
      overtaken = o;
      return new Promise<void>(() => {});
    });
    const call = ends.settled(A);
    await vi.advanceTimersByTimeAsync(SESSION_END_WAIT_MS - 1);
    expect(await settledNow(call)).toBe(false);
    expect(overtaken()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settledNow(call)).toBe(true);
    // The late end must not drop what the call works in, and the session's next calls do not wait again.
    expect(overtaken()).toBe(true);
    expect(await settledNow(ends.settled(A))).toBe(true);
  });

  it("lets a call go on when the end fails", async () => {
    vi.useFakeTimers();
    const ends = new SessionEnds();
    let fail!: (e: Error) => void;
    let overtaken!: () => boolean;
    const ending = ends.run(A, (o) => {
      overtaken = o;
      return new Promise<void>((_, reject) => {
        fail = reject;
      });
    });
    ending.catch(() => {});
    const call = ends.settled(A);
    fail(new Error("the end failed"));
    expect(await settledNow(call)).toBe(true);
    await expect(ending).rejects.toThrow("the end failed");
    expect(overtaken()).toBe(false);
  });

  it("lets a cancelled call go on at once, and the end keeps the tabs", async () => {
    vi.useFakeTimers();
    const ends = new SessionEnds();
    let overtaken!: () => boolean;
    void ends.run(A, (o) => {
      overtaken = o;
      return new Promise<void>(() => {});
    });
    const cancel = new AbortController();
    const call = ends.settled(A, cancel.signal);
    expect(await settledNow(call)).toBe(false);
    cancel.abort();
    expect(await settledNow(call)).toBe(true);
    expect(overtaken()).toBe(false);
  });

  it("never holds another session's call, or a call with no session", async () => {
    vi.useFakeTimers();
    const ends = new SessionEnds();
    void ends.run(A, () => new Promise<void>(() => {}));
    expect(await settledNow(ends.settled(B))).toBe(true);
    expect(await settledNow(ends.settled(undefined))).toBe(true);
  });
});

describe("turno tool registry", () => {
  const stock = () => upstream().tools.browserTools;

  it("ships browser_batch, browser_read, browser_login, browser_passkey_register, the flow tools and browser_request_human, after the stock tools", () => {
    const names = [
      "browser_batch",
      "browser_read",
      "browser_login",
      "browser_passkey_register",
      "browser_record",
      "browser_replay",
      "browser_flows",
      "browser_request_human",
      "browser_capture",
      "browser_save_page",
      "browser_route_rewrite",
    ];
    expect(TURNO_TOOLS.map((t) => t.schema.name)).toEqual(names);
    const host = createHost({
      config: { server: {}, browser: { browserName: "chromium", launchOptions: {} } } as McpConfig,
      cliOptions: {},
    });
    expect(
      host
        .listTools()
        .slice(-names.length)
        .map((t) => t.name),
    ).toEqual(names);
  });

  it("refuses a turno tool with the name of any upstream tool, a duplicate or a bad name", () => {
    const named = (name: string): TurnoTool => ({ ...echoTool(), schema: { ...echoTool().schema, name } });
    expect(() => checkTurnoTools([named("browser_snapshot")], stock())).toThrow(/name of a Playwright MCP tool/);
    // Capability-gated tools count too, enabled or not.
    expect(() => checkTurnoTools([named("browser_pdf_save")], stock())).toThrow(/name of a Playwright MCP tool/);
    expect(() => checkTurnoTools([named("turno_x"), named("turno_x")], stock())).toThrow(/twice/);
    expect(() => checkTurnoTools([named("Turno-X")], stock())).toThrow(/must match/);
    expect(() => checkTurnoTools([echoTool()], stock())).not.toThrow();
  });

  it("is checked when the host starts", async () => {
    const clash: TurnoTool = { ...echoTool(), schema: { ...echoTool().schema, name: "browser_navigate" } };
    expect(() => createHost({ config: { server: {} } as McpConfig, cliOptions: {}, turnoTools: [clash] })).toThrow(
      /name of a Playwright MCP tool/,
    );
  });
});

describe("engine selection", () => {
  it("launches the default persistent Chrome itself and hands every other mode to upstream", async () => {
    const fallback = failingEngine();
    fallback.id = "upstream";
    expect(usesChromeEngine(await config())).toBe(true);
    expect(selectEngine(await config(), fallback).id).toBe("chrome");
    for (const options of [
      { isolated: true, userDataDir: undefined },
      { cdpEndpoint: "http://127.0.0.1:9222" },
      { extension: true },
      { sharedBrowserContext: true },
      { browser: "firefox" },
      { userDataDir: undefined },
    ]) {
      const cfg = await config(options);
      expect(selectEngine(cfg, fallback).id, JSON.stringify(options)).toBe("upstream");
    }
  });
});

describe("mergeTextParts", () => {
  it("joins runs of text parts and keeps other parts in place, like upstream", () => {
    const image = { type: "image", data: "AA", mimeType: "image/png" };
    expect(
      mergeTextParts({
        content: [{ type: "text", text: "a" }, { type: "text", text: "b" }, image, { type: "text", text: "c" }],
        isError: false,
      }),
    ).toEqual({ content: [{ type: "text", text: "a\nb" }, image, { type: "text", text: "c" }], isError: false });
  });

  it("reads nothing but each part's type and text, as upstream does", () => {
    let reads = 0;
    const part = {
      type: "text",
      text: "b",
      get _meta() {
        reads++;
        return { "turno/note": "provenance" };
      },
    };
    expect(mergeTextParts({ content: [{ type: "text", text: "a" }, part] }).content).toEqual([
      { type: "text", text: "a\nb" },
    ]);
    expect(reads).toBe(0);
  });
});

describe("withoutUnchosenUserTab", () => {
  it("removes the snapshot file upstream wrote, and never a file a forged link names", () => {
    const out = join(sb.home, ".playwright-mcp");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "page.yml"), "- text: the person's page");
    const victim = join(sb.home, "keep.txt");
    writeFileSync(victim, "keep");
    // Page text in a result (an evaluate error, console text) can look like a section and a link.
    const text = [
      "### Error",
      "Error: boom",
      "### Snapshot",
      `- [Snapshot](${victim})`,
      "### Page",
      "- Page URL: https://person.example/",
      "### Snapshot",
      "- [Snapshot](.playwright-mcp/page.yml)",
    ].join("\n");
    const result = withoutUnchosenUserTab({ content: [{ type: "text", text }] }, 0, false, {
      relativeTo: sb.home,
      roots: [out],
    });
    const kept = (result.content[0] as { text: string }).text;
    expect(existsSync(victim)).toBe(true);
    expect(existsSync(join(out, "page.yml"))).toBe(false);
    expect(kept).toContain("The agent's tab closed, and the tab now current (tab 0)");
    expect(kept).not.toContain("person.example");
  });
});
