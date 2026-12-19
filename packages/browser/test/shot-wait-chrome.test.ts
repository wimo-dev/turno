import { existsSync, readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Page } from "patchright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHost, serve } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import { Recording, listRecordings } from "../src/recordings.js";
import { SESSION_ENDED_METHOD, SESSION_META_KEY } from "../src/session.js";
import type { SharingMode } from "../src/sharing.js";
import { writeIdentitySettings } from "../src/settings.js";
import { upstream } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The recording's screenshot of a step is taken after its call returned (`recordings.ts`). Here,
 * against a real Google Chrome with the host in process, that screenshot is held, and what the
 * host does while it waits is checked: the next call's checks read the page after the wait, a
 * read that would bring another tab to front or open one waits too, a close or a session's end
 * lets the shot land first, and a call whose tab closed itself keeps no other session's page.
 * Chrome runs headless on a profile in the sandbox HOME.
 */

const reason = chromeUnavailable();

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";
const CODE = "482913";

/** A form whose field turns into a one-time-code field and whose "Next" turns into "Place order". */
const FORM = `<title>Checkout</title><h1>Checkout</h1><p>Total: $95.50</p>
  <label>Notes <input id="f"></label>
  <button id="b" onclick="this.dataset.clicked = '1'">Next</button>`;

function flip(): void {
  document.getElementById("f")?.setAttribute("autocomplete", "one-time-code");
  const b = document.getElementById("b");
  if (b) b.textContent = "Place order";
}

let sb: Sandbox;
let web: { url: string; server: Server };
const clients: Client[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const;

beforeAll(async () => {
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const name = path.slice(1) || "home";
    const body =
      path === "/form"
        ? FORM
        : path === "/opener"
          ? `<title>opener</title><a href="/closer" target="_blank">Open popup</a>`
          : path === "/closer"
            ? `<title>closer</title><button onclick="window.close()">Close</button>`
            : `<title>${name}</title><h1>Page ${name}</h1>`;
    res.setHeader("content-type", "text/html");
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

/** A host in process for the identity "shots", which records screenshots, headless with background throttling. */
async function start(sharing: SharingMode, tabLocks?: { ended: "close" }): Promise<Client> {
  addIdentity("shots", sb.env);
  writeIdentitySettings("shots", { record: { screenshots: true, traces: false, flows: true } }, sb.env);
  const config = await upstream().tools.resolveCLIConfigForMCP(
    {
      browser: "chrome",
      userDataDir: join(sb.home, "profile"),
      headless: true,
      outputDir: join(sb.home, "output"),
      timeoutAction: 15_000,
    },
    {},
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await serve(
    createHost({
      config,
      cliOptions: {},
      tuning: { sharing, backgroundThrottling: true },
      ...(tabLocks ? { tabLocks } : {}),
      identity: { id: "shots", env: sb.env },
    }),
    serverSide,
  );
  const client = new Client({ name: "mcpd-like", version: "0.0.0" });
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

async function as(
  client: Client,
  session: string | undefined,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  const res = await client.callTool({
    name,
    arguments: args,
    ...(session ? { _meta: { [SESSION_META_KEY]: session } } : {}),
  });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, isError: Boolean(res.isError) };
}

async function ok(client: Client, session: string | undefined, name: string, args: Record<string, unknown> = {}) {
  const r = await as(client, session, name, args);
  expect(r.isError, r.text).toBe(false);
  return r.text;
}

function ref(snapshot: string, role: string, name: string): string {
  const found = new RegExp(`${role} "${name}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snapshot)?.[1];
  if (!found) throw new Error(`no ${role} "${name}" in:\n${snapshot}`);
  return found;
}

type Shoot = (page: Page) => Promise<Buffer | undefined>;
type SettledFor = (...args: unknown[]) => Promise<void>;
const proto = Recording.prototype as unknown as { shoot: Shoot; settledFor: SettledFor };

/** Holds every screenshot from here on until `release()`; `shot` lists the pages held. */
function holdShots(): { shot: Page[]; release(): void } {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const shot: Page[] = [];
  const shoot = proto.shoot;
  vi.spyOn(proto, "shoot").mockImplementation(async function (this: unknown, page: Page) {
    shot.push(page);
    await released;
    return await shoot.call(this, page);
  });
  return { shot, release: () => release() };
}

/** Runs `during` once, when a call of `tool` starts to wait for the held screenshots. */
function whenWaiting(tool: string, during: () => Promise<void>): void {
  const settledFor = proto.settledFor;
  let armed = true;
  vi.spyOn(proto, "settledFor").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (armed && args[0] === tool) {
      armed = false;
      await during();
    }
    return await settledFor.apply(this, args);
  });
}

function steps(): { tool: string; url?: string; screenshot?: string; note?: string }[] {
  const [rec] = listRecordings("shots", sb.env);
  const file = rec ? join(rec.dir, "index.json") : "";
  return file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).steps : [];
}

describe.skipIf(reason !== undefined)(
  reason ? `the wait for the last step's screenshot (skipped: ${reason})` : "the wait for the last step's screenshot",
  () => {
    for (const sharing of ["session", "tabs"] as const)
      it(`checks a call's target as the page is after the wait, not before it (sharing "${sharing}")`, async () => {
        const client = await start(sharing);
        const s = sharing === "tabs" ? A : undefined;
        await ok(client, s, "browser_navigate", { url: `${web.url}/form` });
        let snap = await ok(client, s, "browser_snapshot");
        // The field turns into a one-time-code field while the hover's screenshot is held.
        let held = holdShots();
        await ok(client, s, "browser_hover", { target: ref(snap, "button", "Next") });
        whenWaiting("browser_type", async () => {
          await held.shot[0]!.evaluate(flip);
          held.release();
        });
        const typed = await as(client, s, "browser_type", { target: ref(snap, "textbox", "Notes"), text: CODE });
        expect(typed.isError, typed.text).toBe(true);
        expect(typed.text).not.toContain(CODE);
        vi.restoreAllMocks();
        // "Next" turns into "Place order" while the hover's screenshot is held: the person clicks it.
        await ok(client, s, "browser_navigate", { url: `${web.url}/form` });
        snap = await ok(client, s, "browser_snapshot");
        held = holdShots();
        await ok(client, s, "browser_hover", { target: ref(snap, "textbox", "Notes") });
        whenWaiting("browser_click", async () => {
          await held.shot[0]!.evaluate(flip);
          held.release();
        });
        const clicked = await as(client, s, "browser_click", { target: ref(snap, "button", "Next") });
        expect(clicked.isError, clicked.text).toBe(true);
        expect(clicked.text).toContain("This click would buy");
        expect(await held.shot[0]!.evaluate(() => document.getElementById("b")?.dataset.clicked)).toBeUndefined();
      }, 90_000);

    it("makes a read wait when it would bring its tab to front or open one while another tab's shot is held", async () => {
      const client = await start("tabs");
      await ok(client, A, "browser_navigate", { url: `${web.url}/a` });
      await ok(client, B, "browser_navigate", { url: `${web.url}/b` });
      const held = holdShots();
      await ok(client, A, "browser_press_key", { key: "Shift" });
      const done: string[] = [];
      const b = ok(client, B, "browser_snapshot").then((text) => (done.push("B"), text));
      const c = ok(client, C, "browser_snapshot").then((text) => (done.push("C"), text));
      // A's own read goes on: its tab is the one in the shot.
      expect(await ok(client, A, "browser_snapshot")).toContain('heading "Page a"');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(done).toEqual([]);
      held.release();
      expect(await b).toContain('heading "Page b"');
      await c;
      expect(done.sort()).toEqual(["B", "C"]);
      expect(await waitFor(() => steps().some((s) => s.tool === "browser_press_key" && s.screenshot), 5_000)).toBe(
        true,
      );
    }, 90_000);

    it("lets the last step's shot land before browser_close closes the session's tabs", async () => {
      const client = await start("tabs");
      await ok(client, B, "browser_navigate", { url: `${web.url}/b` });
      await ok(client, A, "browser_navigate", { url: `${web.url}/a` });
      const held = holdShots();
      await ok(client, A, "browser_press_key", { key: "Shift" });
      whenWaiting("browser_close", async () => held.release());
      await ok(client, A, "browser_close");
      held.release();
      const shotOf = () => steps().find((s) => s.tool === "browser_press_key")?.screenshot;
      expect(await waitFor(() => shotOf() !== undefined, 5_000)).toBe(true);
    }, 90_000);

    it("lets the last step's shot land before an ended session's tabs close", async () => {
      const client = await start("tabs", { ended: "close" });
      await ok(client, B, "browser_navigate", { url: `${web.url}/b` });
      await ok(client, A, "browser_navigate", { url: `${web.url}/a` });
      const held = holdShots();
      await ok(client, A, "browser_press_key", { key: "Shift" });
      await client.notification({ method: SESSION_ENDED_METHOD, params: { session: A } } as never);
      // The tab would close at once; the shot is let go only after that would have happened.
      await new Promise((resolve) => setTimeout(resolve, 500));
      held.release();
      const shotOf = () => steps().find((s) => s.tool === "browser_press_key")?.screenshot;
      expect(await waitFor(() => shotOf() !== undefined, 5_000)).toBe(true);
      expect(await waitFor(() => held.shot[0]!.isClosed(), 5_000)).toBe(true);
    }, 90_000);

    it("keeps no other session's page for a call whose own tab closed itself", async () => {
      const client = await start("tabs");
      await ok(client, B, "browser_navigate", { url: `${web.url}/b` });
      await ok(client, A, "browser_navigate", { url: `${web.url}/opener` });
      const opener = await ok(client, A, "browser_snapshot");
      await ok(client, A, "browser_click", { target: ref(opener, "link", "Open popup") });
      // A keeps only the popup: once it closes, the tab next to it is B's.
      const list = await ok(client, A, "browser_tabs", { action: "list" });
      const index = /- (\d+):[^\n]*\[opener\]/.exec(list)?.[1];
      expect(index, list).toBeDefined();
      await ok(client, A, "browser_tabs", { action: "close", index: Number(index) });
      const popup = await ok(client, A, "browser_snapshot");
      const closed = await as(client, A, "browser_click", { element: "Close", target: ref(popup, "button", "Close") });
      expect(closed.text).not.toContain("Page b");
      const clicks = () => steps().filter((s) => s.tool === "browser_click");
      expect(await waitFor(() => clicks().length === 2, 5_000)).toBe(true);
      const last = clicks().at(-1);
      expect(last?.url ?? "").not.toContain("/b");
      expect(last?.screenshot).toBeUndefined();
    }, 90_000);
  },
);
