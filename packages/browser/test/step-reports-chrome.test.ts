import { type Server, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * A turno tool that runs stock steps on a real Google Chrome, through the server dist/, passes on
 * what upstream reports once, in the result of the step that sees it: the console's error count
 * in the Page section and the Events section's new console entries. The page's 404 lands after
 * `browser_navigate` returned and before the tool runs, so the tool's first step is the one that
 * sees it, and the stock call after the tool does not report it again.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
  fakeSecretStore(sb);
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

/**
 * A page that asks for /missing as it loads and shows "fetched" once the answer came. The
 * server holds that request until `fail()`, which answers it with a 404 (a console error of the
 * page) and resolves when the answer is sent. /keys asks for a missing page on every key down.
 */
async function site(): Promise<{ url: string; fail(): Promise<void>; close(): Promise<void> }> {
  let held: ServerResponse | undefined;
  let asked: (() => void) | undefined;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/missing") {
      held = res;
      asked?.();
      return;
    }
    if (path === "/keys") {
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(`<title>Keys</title><p>keys</p><script>addEventListener("keydown", () => fetch("/nope"));</script>`);
      return;
    }
    if (path !== "/late") {
      res.writeHead(path === "/favicon.ico" ? 204 : 404).end();
      return;
    }
    res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(
        `<title>Late</title><p id="s">waiting</p><script>fetch("/missing").then(() => { document.getElementById("s").textContent = "fetched"; });</script>`,
      );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    fail: async () => {
      if (!held) await new Promise<void>((resolve) => (asked = resolve));
      const res = held as ServerResponse;
      held = undefined;
      await new Promise<void>((resolve) =>
        res
          .on("finish", () => resolve())
          .writeHead(404)
          .end(),
      );
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A client whose model answers each of browser_act, browser_extract and browser_observe at once. */
async function start(id: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "step-reports-chrome", version: "0.0.0" }, { capabilities: { sampling: {} } });
  client.setRequestHandler(CreateMessageRequestSchema, async (request) => {
    const system = request.params.systemPrompt ?? "";
    const reply = system.includes('{"data"')
      ? { data: { title: "Late" } }
      : system.includes('{"actions"')
        ? { actions: [] }
        : { done: true, success: true, summary: "nothing to do" };
    return { role: "assistant", model: "test-client-model", content: { type: "text", text: JSON.stringify(reply) } };
  });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

const CONSOLE = /^- Console: 1 errors, 0 warnings$/m;
const ENTRIES = /^- New console entries: /m;
const TOKEN = "accesstoken-0123456789";

/**
 * Opens /late with `query` and waits until its 404 came. The page shows the answer once it came;
 * browser_read's text reports no page, so the change of the tab's header is still for the next
 * tool's first step to see.
 */
async function lateError(client: Client, web: { url: string; fail(): Promise<void> }, query: string): Promise<void> {
  expect((await call(client, "browser_navigate", { url: `${web.url}/late${query}` })).error).toBe(false);
  await web.fail();
  const deadline = Date.now() + 10_000;
  for (;;) {
    const read = await call(client, "browser_read", { text: true });
    if (read.text.includes("fetched")) return;
    expect(Date.now(), "the page did not show the answer to /missing").toBeLessThan(deadline);
  }
}

describe.skipIf(reason !== undefined)(
  reason
    ? `what a turno tool's stock steps report once (skipped: ${reason})`
    : "what a turno tool's stock steps report once",
  () => {
    const cases: [string, string, Record<string, unknown>][] = [
      ["browser_batch", "browser_batch", { actions: [{ tool: "browser_press_key", arguments: { key: "Shift" } }] }],
      [
        "browser_batch with a snapshot",
        "browser_batch",
        { actions: [{ tool: "browser_press_key", arguments: { key: "Shift" } }], snapshot: true },
      ],
      ["browser_replay without a snapshot", "browser_replay", { flow: "press", snapshot: false }],
      ["browser_replay", "browser_replay", { flow: "press" }],
      ["browser_act", "browser_act", { instruction: "Nothing to do" }],
      ["browser_extract", "browser_extract", { instruction: "The page title" }],
      ["browser_observe", "browser_observe", { instruction: "Anything to click" }],
      ["browser_read", "browser_read", {}],
    ];

    it.each(cases)(
      "%s passes on the console count and the new console entries",
      async (_label, tool, args) => {
        const web = await site();
        onTestFinished(() => web.close());
        addIdentity("steps", sb.env);
        writeIdentitySettings("steps", { act: {} }, sb.env);
        const client = await start("steps");
        if (tool === "browser_replay") {
          expect((await call(client, "browser_navigate", { url: `${web.url}/late` })).error).toBe(false);
          await web.fail();
          expect((await call(client, "browser_record", { action: "start", name: "press" })).error).toBe(false);
          expect((await call(client, "browser_press_key", { key: "Shift" })).error).toBe(false);
          expect((await call(client, "browser_record", { action: "stop" })).error).toBe(false);
        }
        await lateError(client, web, "?again");

        const result = await call(client, tool, args);
        expect(result.text).toMatch(CONSOLE);
        expect(result.text).toMatch(ENTRIES);
        // Said once: the stock call after the tool has nothing new to say.
        const after = await call(client, "browser_evaluate", { function: "() => 1" });
        expect(after.text).not.toMatch(CONSOLE);
        expect(after.text).not.toMatch(ENTRIES);
      },
      120_000,
    );

    it.each(cases.filter(([label]) => label === "browser_batch" || label === "browser_extract"))(
      "%s passes on the console count on a page whose URL carries a token turno masks",
      async (_label, tool, args) => {
        const web = await site();
        onTestFinished(() => web.close());
        addIdentity("masked", sb.env);
        writeIdentitySettings("masked", { act: {} }, sb.env);
        const client = await start("masked");
        await lateError(client, web, `?access_token=${TOKEN}`);
        const result = await call(client, tool, args);
        expect(result.text).not.toContain(TOKEN);
        expect(result.text).toMatch(/^- Page URL: .*access_token=\[masked:/m);
        expect(result.text).toMatch(CONSOLE);
        expect(result.text).toMatch(ENTRIES);
      },
      120_000,
    );

    it("keeps every step's console entries of a batch, as one range", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("keys", sb.env);
      const client = await start("keys");
      expect((await call(client, "browser_navigate", { url: `${web.url}/keys` })).error).toBe(false);
      const presses = Array.from({ length: 12 }, () => ({ tool: "browser_press_key", arguments: { key: "a" } }));
      const result = await call(client, "browser_batch", { actions: presses, snapshot: true });
      expect(result.error, result.text).toBe(false);
      expect(result.text).toMatch(/^- Console: 12 errors, 0 warnings$/m);
      // Twelve entries, one per step, in one log file: one range of twelve lines.
      const ranges = [...result.text.matchAll(/^- New console entries: .+#L(\d+)(?:-L(\d+))?$/gm)];
      expect(ranges.length, result.text).toBe(1);
      const [, from, to] = ranges[0] as RegExpMatchArray;
      expect(Number(to ?? from) - Number(from) + 1, result.text).toBe(12);
    }, 120_000);
  },
);
