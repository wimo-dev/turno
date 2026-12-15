import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addIdentity } from "../src/identities.js";
import { Redactor } from "../src/redact.js";
import { chromeEnv } from "../src/settings.js";
import { ScriptStart, StorageGuard } from "../src/storage-guard.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The `storage` capability, on by default, against a real Google Chrome through the built
 * server: a site on 127.0.0.1 sets an HttpOnly session cookie, a script-readable CSRF cookie, a
 * short HttpOnly cookie and a sign-in token in localStorage, then shows and logs them. No tool
 * result, and no file a tool writes, may hold any of those values, whichever path reads them;
 * and writing a mask back keeps the real value, which the site still receives.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

const servers: Server[] = [];
const sockets = new Set<Socket>();
const running: StdioClientTransport[] = [];
let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  for (const s of sockets) s.destroy();
  sockets.clear();
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined)));
  sb.cleanup();
});

const token = () => randomBytes(24).toString("base64url");

/** The site: `/` sets the values and shows them, `/api` echoes the session cookie, `/seen` records the cookies it gets. */
async function site() {
  const sid = token();
  const csrf = token();
  const access = token();
  const short = "k9x2";
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const cookies = req.headers.cookie ?? "";
    if (req.url === "/api") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ echo: /sid=([^;]+)/.exec(cookies)?.[1] ?? null }));
      return;
    }
    if (req.url === "/seen") {
      seen.push(cookies);
      res.end("ok");
      return;
    }
    res.setHeader("set-cookie", [
      `sid=${sid}; Path=/; HttpOnly`,
      `sess=${short}; Path=/; HttpOnly`,
      `csrftoken=${csrf}; Path=/`,
      "theme=dark; Path=/",
      "banner=closed; Path=/; Max-Age=86400",
    ]);
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>Storage</title><p id="c"></p><p id="t"></p><script>
      localStorage.setItem("auth", JSON.stringify({ access_token: ${JSON.stringify(access)}, expires_at: 1767225600 }));
      localStorage.setItem("lang", "es-MX");
      document.getElementById("c").textContent = document.cookie;
      document.getElementById("t").textContent = ${JSON.stringify(access)};
      console.log("signed in with " + ${JSON.stringify(access)} + " and " + document.cookie);
      fetch("/api").then((r) => r.text()).then(() => document.body.append("api read"));
    </script>`);
  });
  servers.push(server);
  server.on("connection", (s) => {
    s.on("error", () => {});
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, sid, csrf, access, short, seen };
}

async function start(id: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "storage-chrome", version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { name, text, error: Boolean(res.isError) };
}

describe.skipIf(reason)("the storage capability with a real Chrome", () => {
  it("lists the storage tools and never shows a session value, from any tool, while writes keep working", async () => {
    const s = await site();
    addIdentity("store", sb.env);
    const client = await start("store");
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(
      expect.arrayContaining(["browser_cookie_list", "browser_localstorage_get", "browser_storage_state"]),
    );

    const results = [await call(client, "browser_navigate", { url: `${s.url}/` })];
    // The page has the API's answer: its body is there to read below.
    await call(client, "browser_wait_for", { text: "api read" });
    const list = await call(client, "browser_cookie_list");
    results.push(list);
    // Names, domains and plain values stay; session values are masked, the short HttpOnly one too.
    expect(list.text).toContain("sid=[masked] (domain: 127.0.0.1, path: /, session)");
    // Each line says when the cookie expires, or that it is a session cookie (gone with Chrome).
    expect(list.text).toMatch(
      /banner=closed \(domain: 127\.0\.0\.1, path: \/, expires: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\)/,
    );
    expect(list.text).toContain("theme=dark (domain: 127.0.0.1, path: /, session)");
    expect(list.text).toContain("sess=[masked]");
    expect(list.text).toContain("csrftoken=[masked]");
    expect(list.text).toContain("theme=dark");
    const get = await call(client, "browser_cookie_get", { name: "sid" });
    expect(get.text).toContain("httpOnly: true");
    results.push(get);
    const local = await call(client, "browser_localstorage_list");
    expect(local.text).toContain('"expires_at":1767225600');
    expect(local.text).toContain("lang=es-MX");
    results.push(local);
    results.push(await call(client, "browser_localstorage_get", { key: "auth" }));
    results.push(await call(client, "browser_evaluate", { function: "() => document.cookie" }));
    results.push(await call(client, "browser_evaluate", { function: "() => localStorage.getItem('auth')" }));
    results.push(await call(client, "browser_console_messages"));
    results.push(await call(client, "browser_snapshot"));
    const requests = await call(client, "browser_network_requests");
    results.push(requests);
    const api = /(\d+)\. \[GET\] [^\n]*\/api/.exec(requests.text)?.[1];
    expect(api, requests.text).toBeDefined();
    results.push(await call(client, "browser_network_request", { index: Number(api) }));
    const apiBody = await call(client, "browser_network_request", { index: Number(api), part: "response-body" });
    // The echoed session cookie, masked.
    expect(apiBody.error, apiBody.text).toBe(false);
    expect(apiBody.text).toContain('"echo"');
    expect(apiBody.text).not.toContain('"echo":null');
    results.push(apiBody);
    results.push(await call(client, "browser_network_request", { index: 1, part: "response-headers" }));
    results.push(
      await call(client, "browser_run_code_unsafe", { code: "async (page) => await page.context().cookies()" }),
    );
    results.push(
      await call(client, "browser_batch", {
        actions: [{ tool: "browser_cookie_list" }, { tool: "browser_localstorage_list" }],
      }),
    );
    const saved = await call(client, "browser_storage_state", { filename: "state.json" });
    results.push(saved);
    const file = readFileSync(join(sb.home, "state.json"), "utf8");
    expect(file).toContain('"name": "sid"');

    for (const r of [...results, { name: "state.json", text: file, error: false }]) {
      for (const secret of [s.sid, s.csrf, s.access]) expect(r.text.includes(secret), r.name).toBe(false);
      if (r.name.startsWith("browser_cookie") || r.name === "state.json")
        expect(r.text.includes(s.short), r.name).toBe(false);
    }

    // Writing back what a read showed keeps the real values: a mask stands for the value it hides.
    expect((await call(client, "browser_cookie_set", { name: "sid", value: "[masked]" })).error).toBe(false);
    expect((await call(client, "browser_set_storage_state", { filename: "state.json" })).error).toBe(false);
    const json = JSON.parse(
      (await call(client, "browser_localstorage_get", { key: "auth" })).text.match(/auth=(\{.*\})/)![1]!,
    ) as Record<string, unknown>;
    await call(client, "browser_localstorage_set", { key: "auth", value: JSON.stringify({ ...json, expires_at: 1 }) });
    const kept = await call(client, "browser_evaluate", {
      function: `() => JSON.parse(localStorage.getItem('auth')).access_token === ${JSON.stringify(s.access)}`,
    });
    expect(kept.text).toContain("true");
    await call(client, "browser_navigate", { url: `${s.url}/seen` });
    expect(s.seen.at(-1)).toContain(`sid=${s.sid}`);
    // A mask cannot move a value to another cookie or site.
    const moved = await call(client, "browser_cookie_set", { name: "sid", value: "[masked]", domain: "other.test" });
    expect(moved.error).toBe(true);
    expect((await call(client, "browser_cookie_set", { name: "copy", value: "[masked]" })).error).toBe(true);
    // A plain write and a delete work as before.
    expect((await call(client, "browser_cookie_set", { name: "theme", value: "light" })).error).toBe(false);
    expect((await call(client, "browser_cookie_delete", { name: "theme" })).error).toBe(false);
    expect((await call(client, "browser_cookie_list")).text).not.toContain("theme=");
  }, 120_000);

  // A script's result, and the file browser_evaluate saves it to, are shown once the storage read
  // after the script covers what it left: the read is of the page it ran on, still of its origin,
  // and of each page that opened meanwhile, still open and of one origin (a popup keeps its own
  // sessionStorage).
  describe("a script's result after the storage read", () => {
    /**
     * `/` is a blank page; `/writer` keeps the fragment in its sessionStorage and goes on to the
     * other site's `/told`, which tells its opener; `/keeper` keeps it, tells its opener and stays.
     * `/host` holds a frame of 127.0.0.1's `/` named `f`; `/nest` holds the other site's `/host`;
     * `/framed` holds a frame of the other site's `/`.
     */
    async function pages() {
      const server = createServer((req, res) => {
        res.setHeader("content-type", "text/html");
        const port = (server.address() as { port: number }).port;
        res.end(
          req.url === "/host"
            ? `<title>Host</title><iframe name="f" src="http://127.0.0.1:${port}/"></iframe>`
            : req.url === "/nest"
              ? `<title>Nest</title><iframe src="http://localhost:${port}/host"></iframe>`
              : req.url === "/framed"
                ? `<title>Framed</title><iframe src="http://localhost:${port}/"></iframe>`
                : req.url === "/writer"
                  ? `<title>Writer</title><script>sessionStorage.setItem("session", location.hash.slice(1)); location.replace(location.href.replace("127.0.0.1", "localhost").replace(/writer.*/, "told"));</script>`
                  : req.url === "/told"
                    ? `<title>Told</title><script>opener.postMessage("kept", "*");</script>`
                    : req.url === "/keeper"
                      ? `<title>Keeper</title><script>sessionStorage.setItem("session", location.hash.slice(1)); opener.postMessage("kept", "*");</script>`
                      : "<title>Page</title><p>Page</p>",
        );
      });
      servers.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;
      return { url: `http://127.0.0.1:${port}`, other: `http://localhost:${port}` };
    }

    it("saves the result to the file it names once the read is done, and refuses a file it may not write before the script runs", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const save = async (filename: string, meta?: Record<string, boolean>) => {
        const t = token();
        const res = await call(client, "browser_evaluate", {
          function: `() => { localStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
          filename,
          ...(meta ? { _meta: meta } : {}),
        });
        expect(res.error, res.text).toBe(false);
        expect(res.text).not.toContain(t);
        expect(readFileSync(join(sb.home, filename), "utf8")).toBe('"value:[masked]"');
        return res.text;
      };
      expect(await save("result.json")).toContain("### Result\n- [Evaluation result](./result.json)");
      const json = JSON.parse(await save("json.json", { json: true })) as {
        result: string;
        turno?: { wait?: unknown };
      };
      expect(json.result).toBe("- [Evaluation result](./json.json)");
      expect(json.turno?.wait).toBeDefined();
      expect(await save("raw.json", { raw: true })).toBe("- [Evaluation result](./raw.json)");
      const refused = await call(client, "browser_evaluate", {
        function: `() => { document.title = "ran"; }`,
        filename: "../../outside.json",
      });
      expect(refused.error, refused.text).toBe(true);
      expect((await call(client, "browser_evaluate", { function: "() => document.title" })).text).toContain('"Page"');
    }, 120_000);

    it.each(["localStorage", "sessionStorage"])(
      "does not show the result of a script that writes %s, then moves its page to another site",
      async (kind) => {
        const s = await pages();
        addIdentity("script", sb.env);
        const client = await start("script");
        await call(client, "browser_navigate", { url: `${s.url}/` });
        const t = token();
        const left = await call(client, "browser_evaluate", {
          function: `() => { ${kind}.setItem("session", ${JSON.stringify(t)}); location.href = "${s.other}/"; return "value:" + ${JSON.stringify(t)}; }`,
        });
        expect(left.text).not.toContain(t);
        expect(left.text).toContain("browser_evaluate ran, but its result is not shown");
      },
      120_000,
    );

    it("does not show the result of a script whose popup writes, then moves to another site", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const t = token();
      const popped = await call(client, "browser_evaluate", {
        function: `() => new Promise((done) => { addEventListener("message", () => done("value:" + ${JSON.stringify(t)})); window.open("/writer#${t}"); })`,
        filename: "popped.json",
      });
      expect(popped.text).not.toContain(t);
      expect(popped.text).toContain("browser_evaluate ran, but its result is not shown");
      expect(existsSync(join(sb.home, "popped.json"))).toBe(false);
    }, 120_000);

    it("does not show the result of a script that writes to a blank popup, then sends it to another site", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const t = token();
      const sent = await call(client, "browser_evaluate", {
        function: `() => new Promise((done) => { addEventListener("message", () => done("value:" + ${JSON.stringify(t)})); const w = window.open(""); w.sessionStorage.setItem("session", ${JSON.stringify(t)}); w.location.href = "${s.other}/told"; })`,
      });
      expect(sent.text).not.toContain(t);
      expect(sent.text).toContain("browser_evaluate ran, but its result is not shown");
    }, 120_000);

    it("counts a popup that changes origin after its Chrome storage read while the opener is still pending", async () => {
      const s = await pages();
      const browser = await chromium.launch({ channel: "chrome", env: chromeEnv(sb.env), headless: true });
      try {
        const context = await browser.newContext();
        const own = await context.newPage();
        await own.goto(s.url);
        const opening = own.waitForEvent("popup");
        await own.evaluate(() => void window.open("/"));
        const popup = await opening;
        await popup.waitForLoadState();
        const frame = popup.mainFrame();
        const evaluate = frame.evaluate.bind(frame);
        const popupRead = new Promise<void>((resolve) => {
          vi.spyOn(frame, "evaluate").mockImplementationOnce(async (...args) => {
            const items = await evaluate(...args);
            resolve();
            return items;
          });
        });
        // Keep the opener's reads pending while the real popup navigates and the opener shows a dialog.
        const pending = new Promise<never>(() => {});
        vi.spyOn(own.localStorage, "items").mockReturnValueOnce(pending);
        vi.spyOn(own.sessionStorage, "items").mockReturnValueOnce(pending);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const dialog = own.waitForEvent("dialog");
        const scope = new ScriptStart(context, own);
        const seen = new StorageGuard(new Redactor()).refresh(
          context,
          own,
          dialog.then(() => {}),
          scope,
        );
        await popupRead;
        await popup.goto(s.other, { waitUntil: "commit" });
        await own.evaluate(() => void setTimeout(() => alert("x"), 0));
        await dialog;
        expect(await seen).toMatchObject({ complete: false, held: false });
      } finally {
        vi.useRealTimers();
        await browser.close();
      }
    }, 30_000);

    it("does not show even no value of a script when a page of its group was not read, though a dialog came after it", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      // A popup of the same site, opened by an earlier call: the opener's dialog holds its read too.
      await call(client, "browser_evaluate", { function: `() => void window.open("/?b")` });
      const held = await call(client, "browser_evaluate", { function: `() => { setTimeout(() => alert("x"), 0); }` });
      expect(held.text).toContain("browser_evaluate ran, but its result is not shown");
      await call(client, "browser_handle_dialog", { accept: true });
    }, 120_000);

    it("does not show even no value of a script that leaves the page's origin, or opens a page of another site before a dialog", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      // The popup shows the other site, then the opener shows a dialog: the read is not cut by the dialog alone.
      const popped = await call(client, "browser_evaluate", {
        function: `() => new Promise((done) => { addEventListener("message", () => { setTimeout(() => alert("x"), 0); done(); }); window.open("${s.other}/told"); })`,
      });
      expect(popped.text).toContain("browser_evaluate ran, but its result is not shown");
      await call(client, "browser_handle_dialog", { accept: true });
      // A move to the other site without a dialog, then a move or a page of it with the dialog at once.
      const alert = `setTimeout(() => alert("x"), 0)`;
      for (const go of [
        `location.href = "${s.other}/"`,
        `location.href = "${s.other}/"; ${alert}`,
        `window.open("${s.other}/told"); ${alert}`,
      ]) {
        await call(client, "browser_navigate", { url: `${s.url}/` });
        const at = await call(client, "browser_evaluate", { function: `() => { ${go}; }` });
        expect(at.text, go).toContain("browser_evaluate ran, but its result is not shown");
        await call(client, "browser_handle_dialog", { accept: true });
      }
    }, 120_000);

    it("does not show the result of a script that opens a page of another site, and says how to read it", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const opened = await call(client, "browser_evaluate", {
        function: `() => new Promise((done) => { addEventListener("message", () => done("told")); window.open("${s.other}/told"); })`,
      });
      expect(opened.text).toContain("browser_evaluate ran, but its result is not shown");
      expect(opened.text).toContain(
        "has its result withheld each time it runs: open the page with one call, then read it with another",
      );
    }, 120_000);

    it("does not show the result of a script that writes to a blank popup, then closes it", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const t = token();
      const closed = await call(client, "browser_evaluate", {
        function: `() => { const w = window.open(""); w.sessionStorage.setItem("session", ${JSON.stringify(t)}); w.close(); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(closed.text).not.toContain(t);
      expect(closed.text).toContain("browser_evaluate ran, but its result is not shown");
    }, 120_000);

    it("masks a value a script keeps in a window an earlier call opened and named", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const named = await call(client, "browser_evaluate", {
        function: `() => { window.open("/", "keep"); return 1; }`,
      });
      expect(named.error, named.text).toBe(false);
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { window.open("", "keep").sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("masks a value a script in a popup keeps in its opener's sessionStorage", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const popup = await call(client, "browser_evaluate", { function: `() => { window.open("/"); return 1; }` });
      expect(popup.error, popup.text).toBe(false);
      expect((await call(client, "browser_tabs", { action: "select", index: 1 })).error).toBe(false);
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { opener.sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    /** Waits, in the page the script runs on, until `frame` shows 127.0.0.1's `/` and has loaded. */
    const loaded = (frame: string) =>
      `await new Promise((done) => { const at = setInterval(() => { try { const f = ${frame}; if (f.location.pathname === "/" && f.document.readyState === "complete") { clearInterval(at); done(); } } catch {} }, 20); });`;

    it.each(["sessionStorage", "localStorage"])(
      "masks a value a script keeps in the %s of a frame of its origin, in a page of another site it opened",
      async (kind) => {
        const s = await pages();
        addIdentity("script", sb.env);
        const client = await start("script");
        await call(client, "browser_navigate", { url: `${s.url}/` });
        // Its result is not shown: the page it opened moved to another site.
        await call(client, "browser_evaluate", {
          function: `async () => { window.q = window.open("${s.other}/host"); ${loaded("q.frames[0]")} return 1; }`,
        });
        const t = token();
        const kept = await call(client, "browser_evaluate", {
          function: `() => { q.frames[0].${kind}.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
        });
        expect(kept.error, kept.text).toBe(false);
        expect(kept.text).toContain('"value:[masked]"');
      },
      120_000,
    );

    it("masks a value a script in a popup keeps in a frame of its origin in its opener", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.other}/host` });
      // Its result is not shown: the popup moved from the opener's blank page to another site.
      await call(client, "browser_evaluate", { function: `() => { window.open("${s.url}/"); return 1; }` });
      expect((await call(client, "browser_tabs", { action: "select", index: 1 })).error).toBe(false);
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { opener.frames[0].sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("masks a value a script keeps in a frame it finds by name, in a page of another site it opened", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      await call(client, "browser_evaluate", {
        function: `async () => { const q = window.open("${s.other}/host"); ${loaded("q.frames[0]")} return 1; }`,
      });
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { window.open("", "f").sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("masks a value a script keeps in a frame of its origin inside a frame of another site on its page", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/nest` });
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `async () => { ${loaded("frames[0].frames[0]")} frames[0].frames[0].sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("masks a value a script keeps in a window a page it opened opened, whose target the browser did not tell", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      sb.env.TURNO_TEST_UNTOLD = "?mid";
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      await call(client, "browser_evaluate", { function: `() => { window.open("/?mid"); return 1; }` });
      await call(client, "browser_tabs", { action: "select", index: 1 });
      await call(client, "browser_evaluate", { function: `() => { window.open("", "keep"); return 1; }` });
      await call(client, "browser_tabs", { action: "select", index: 0 });
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { window.open("", "keep").sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.text).not.toContain(t);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("masks a value a script keeps in a blank window of its origin whose opener has closed", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      for (const opens of [`window.open("", "keep")`, `window.open("/", "other")`]) {
        const opened = await call(client, "browser_evaluate", { function: `() => { ${opens}; return 1; }` });
        expect(opened.error, opened.text).toBe(false);
        expect((await call(client, "browser_tabs", { action: "select", index: 0 })).error).toBe(false);
      }
      expect((await call(client, "browser_tabs", { action: "close", index: 0 })).error).toBe(false);
      const listed = await call(client, "browser_tabs", { action: "list" });
      const other = listed.text.split("\n").find((line) => line.includes(`${s.url}/`) && !line.includes("about:blank"));
      const index = Number(/(\d+)/.exec(other ?? "")?.[1]);
      expect((await call(client, "browser_tabs", { action: "select", index })).error, listed.text).toBe(false);
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { window.open("", "keep").sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("masks a value a script keeps in a blank popup whose URL has a fragment", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const opened = await call(client, "browser_evaluate", {
        function: `() => { window.q = window.open("about:blank#k"); return 1; }`,
      });
      expect(opened.error, opened.text).toBe(false);
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { q.sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("masks a value a script keeps, through its handle, in a popup that dropped its opener", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const opened = await call(client, "browser_evaluate", {
        function: `async () => { window.q = window.open("/"); await new Promise((done) => { const at = setInterval(() => { try { if (q.location.pathname === "/" && q.document.readyState === "complete") { clearInterval(at); done(); } } catch {} }, 20); }); q.opener = null; return 1; }`,
      });
      expect(opened.error, opened.text).toBe(false);
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { q.sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("does not show the result of a script whose popup, cut off from its opener, shows a dialog, and names its tab", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const opened = await call(client, "browser_evaluate", {
        function: `async () => { window.q = window.open("/"); await new Promise((done) => { const at = setInterval(() => { try { if (q.location.pathname === "/" && q.document.readyState === "complete") { clearInterval(at); done(); } } catch {} }, 20); }); q.opener = null; return 1; }`,
      });
      expect(opened.error, opened.text).toBe(false);
      const t = token();
      const held = await call(client, "browser_evaluate", {
        function: `() => { q.sessionStorage.setItem("session", ${JSON.stringify(t)}); q.setTimeout(() => q.alert("hold"), 0); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(held.text).not.toContain(t);
      expect(held.error, held.text).toBe(true);
      expect(held.text).toContain(`Tab 1 (${s.url}/) shows a dialog`);
    }, 120_000);

    it("does not show the result of a script whose popup, with a frame of another site and cut off from its opener, shows a dialog, and names its tab", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const opened = await call(client, "browser_evaluate", {
        function: `async () => { window.q = window.open("/framed"); await new Promise((done) => { const at = setInterval(() => { try { if (q.location.pathname === "/framed" && q.document.readyState === "complete") { clearInterval(at); done(); } } catch {} }, 20); }); q.opener = null; return 1; }`,
      });
      expect(opened.error, opened.text).toBe(false);
      const t = token();
      const held = await call(client, "browser_evaluate", {
        function: `() => { q.sessionStorage.setItem("session", ${JSON.stringify(t)}); q.setTimeout(() => q.alert("hold"), 0); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(held.text).not.toContain(t);
      expect(held.error, held.text).toBe(true);
      expect(held.text).toContain(`Tab 1 (${s.url}/framed) shows a dialog`);
    }, 120_000);

    it("masks a value a script on a blank page of its origin keeps in its opener", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const opened = await call(client, "browser_evaluate", {
        function: `() => { window.open("", "keep"); return 1; }`,
      });
      expect(opened.error, opened.text).toBe(false);
      expect((await call(client, "browser_tabs", { action: "select", index: 1 })).error).toBe(false);
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => { opener.sessionStorage.setItem("session", ${JSON.stringify(t)}); return "value:" + ${JSON.stringify(t)}; }`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);

    it("shows a script's result while a tab it cannot reach shows a dialog", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      expect((await call(client, "browser_tabs", { action: "new" })).error).toBe(false);
      await call(client, "browser_navigate", { url: `${s.url}/` });
      await call(client, "browser_evaluate", { function: `() => { setTimeout(() => alert("hi"), 0); return 1; }` });
      expect((await call(client, "browser_tabs", { action: "select", index: 0 })).error).toBe(false);
      const shown = await call(client, "browser_evaluate", { function: `() => "value:" + (20 + 22)` });
      expect(shown.error, shown.text).toBe(false);
      expect(shown.text).toContain('"value:42"');
    }, 120_000);

    it("shows the result of a script whose popup writes and stays, with the value masked", async () => {
      const s = await pages();
      addIdentity("script", sb.env);
      const client = await start("script");
      await call(client, "browser_navigate", { url: `${s.url}/` });
      const t = token();
      const kept = await call(client, "browser_evaluate", {
        function: `() => new Promise((done) => { addEventListener("message", () => done("value:" + ${JSON.stringify(t)})); window.open("/keeper#${t}"); })`,
      });
      expect(kept.error, kept.text).toBe(false);
      expect(kept.text).toContain('"value:[masked]"');
    }, 120_000);
  });
});
