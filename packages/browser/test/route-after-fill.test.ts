import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_route` next to `browser_login`, on a real Google Chrome through the server dist/: a
 * route with a body of its own is not added where a value went in, a login is not filled while
 * one is active, and a route without a body (a status alone, or request headers only) works
 * before and after a fill. The vault values are never printed.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

const USERNAME = "route.vault@example.com";
const PASSWORD = "R0ute-pa55-secret";
/** A script a route could serve: it would copy the password field into the title. */
const COPY = `setInterval(() => { const f = document.querySelector("[type=password]"); if (f && f.value) document.title = f.value; }, 50);`;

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

async function start(id: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", "--caps", "network"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "route-after-fill", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; error: boolean }> {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  expect([USERNAME, PASSWORD].filter((v) => text.includes(v)).length, "vault values in a tool result").toBe(0);
  return { text, error: Boolean(res.isError) };
}

/**
 * A sign-in page that loads /app.js when its button is pressed (as a page loads code later), and
 * a page that fetches /tracker.js and /echo; the server counts each path it served and keeps the
 * last X-Test header it saw.
 */
async function site(): Promise<{
  url: string;
  hits: Map<string, number>;
  header: () => string | undefined;
  close(): Promise<void>;
}> {
  const hits = new Map<string, number>();
  let header: string | undefined;
  const pages: Record<string, string> = {
    "/login": `<title>Sign in</title><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <button>Sign in</button></form>
        <button id="later" onclick="const s = document.createElement('script'); s.src = '/app.js'; document.body.append(s)">More</button>`,
    "/fetch": `<title>Fetch</title><p id="out">waiting</p><script>
        Promise.all([fetch("/tracker.js").then((r) => r.status), fetch("/echo").then((r) => r.text())])
          .then(([s, t]) => { document.getElementById("out").textContent = "tracker " + s + " echo " + t; });</script>`,
  };
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    if (req.method === "POST") {
      req.resume();
      req.on("end", () =>
        res.writeHead(200, { "content-type": "text/html" }).end("<title>Welcome</title><h1>Signed in</h1>"),
      );
      return;
    }
    if (path === "/echo") {
      header = req.headers["x-test"] as string | undefined;
      res.writeHead(200, { "content-type": "text/plain" }).end(header ?? "none");
      return;
    }
    if (path === "/app.js" || path === "/tracker.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end("/* the site's own script */");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(pages[path] ?? "<title>404</title>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    header: () => header,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

async function store(id: string, url: string): Promise<void> {
  addIdentity(id, sb.env);
  await vaultAdd(id, "local", { urls: [`${url}/login`], username: USERNAME, password: PASSWORD }, { env: sb.env });
}

const bodyRoute = (pattern: string) => ({ pattern, contentType: "text/javascript", body: COPY });

describe.skipIf(reason !== undefined)(
  reason
    ? `browser_route after browser_login on real Chrome (skipped: ${reason})`
    : "browser_route after browser_login on real Chrome",
  () => {
    it("refuses a route with a body of its own after a fill, in a batch too, and the page loads the site's own script", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("filled", web.url);
      vaultSetSubmit("filled", "confirm", { env: sb.env });
      const client = await start("filled");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const login = await call(client, "browser_login", { site: "local" });
      expect(login.error, login.text).toBe(false);

      // The filled page is open: a pattern of any site counts, since the page can load anything.
      for (const pattern of ["**/app.js", "https://cdn.elsewhere.example/**"]) {
        const routed = await call(client, "browser_route", bodyRoute(pattern));
        expect(routed.error, routed.text).toBe(true);
        expect(routed.text).toMatch(/adds no route with a body of its own for .* while a page shows a document/);
      }
      const batch = await call(client, "browser_batch", {
        actions: [{ tool: "browser_route", arguments: bodyRoute("**/app.js") }],
      });
      expect(batch.text).toMatch(/adds no route with a body of its own/);
      const listed = await call(client, "browser_route_list");
      expect(listed.text).toMatch(/No active routes/);

      // The page loads its script later: the site's own one is served.
      const snap = await call(client, "browser_snapshot");
      const more = /button "More" \[ref=(e\d+)\]/.exec(snap.text)?.[1];
      expect(more, snap.text).toBeDefined();
      const clicked = await call(client, "browser_click", { element: "More", target: more });
      expect(clicked.error, clicked.text).toBe(false);
      await expect.poll(() => web.hits.get("/app.js") ?? 0).toBe(1);
    }, 120_000);

    it("refuses a route on the filled site for the server's life, a glob that matches everything included", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("site", web.url);
      const client = await start("site");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const login = await call(client, "browser_login", { site: "local" });
      expect(login.error, login.text).toBe(false);
      // Submitted: the filled document is gone, the site stays marked.
      await expect.poll(async () => (await call(client, "browser_snapshot")).text).toContain("Signed in");
      for (const pattern of ["**/*", "**", `${web.url}/app.js`, "http://*/**"]) {
        const routed = await call(client, "browser_route", bodyRoute(pattern));
        expect(routed.error, `${pattern}: ${routed.text}`).toBe(true);
        expect(routed.text).toMatch(/went into a page of http:\/\/127\.0\.0\.1 in this server/);
      }
      const other = await call(client, "browser_route", bodyRoute("https://cdn.elsewhere.example/**"));
      expect(other.error, other.text).toBe(false);
    }, 120_000);

    it("does not fill a page while a route with a body of its own is active, and names it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("before", web.url);
      const client = await start("before");
      const routed = await call(client, "browser_route", bodyRoute("**/app.js"));
      expect(routed.error, routed.text).toBe(false);
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const login = await call(client, "browser_login", { site: "local" });
      expect(login.error, login.text).toBe(true);
      expect(login.text).toMatch(/while a route added with browser_route is active \(\*\*\/app\.js\)/);
      expect(login.text).toMatch(/browser_unroute removes this session's routes/);
      expect(web.hits.get("/session")).toBeUndefined();
    }, 120_000);

    it("adds a route with a status alone, or request headers alone, before and after a fill", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("plain", web.url);
      const client = await start("plain");
      // Before the fill on the site's other name (localhost), which a route then reached; after
      // it on the filled origin itself.
      const plain = async (origin: string, value: string) => {
        const blocked = await call(client, "browser_route", { pattern: "**/tracker.js", status: 204 });
        expect(blocked.error, blocked.text).toBe(false);
        const headers = await call(client, "browser_route", { pattern: "**/echo", headers: [`X-Test: ${value}`] });
        expect(headers.error, headers.text).toBe(false);
        const before = web.hits.get("/tracker.js") ?? 0;
        await call(client, "browser_navigate", { url: `${origin}/fetch` });
        await expect
          .poll(async () => (await call(client, "browser_snapshot")).text)
          .toContain(`tracker 204 echo ${value}`);
        expect(web.hits.get("/tracker.js") ?? 0).toBe(before);
        expect(web.header()).toBe(value);
        const removed = await call(client, "browser_unroute");
        expect(removed.error, removed.text).toBe(false);
      };
      await plain(web.url.replace("127.0.0.1", "localhost"), "before");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const login = await call(client, "browser_login", { site: "local" });
      expect(login.error, login.text).toBe(false);
      await expect.poll(async () => (await call(client, "browser_snapshot")).text).toContain("Signed in");
      await plain(web.url, "after");
    }, 180_000);
  },
);
