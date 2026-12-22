import { type Server, createServer, request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { writeFlow } from "../src/flows.js";
import { STEP_SCRIPT_NOTICE } from "../src/human-step.js";
import { addIdentity } from "../src/identities.js";
import { liveLink, liveStatus } from "../src/live-client.js";
import { SESSION_META_KEY } from "../src/session.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, popupConfig, stopSandboxProcesses } from "./helpers/chrome.js";
import { type FakeSecretStore, fakeSecretStore } from "./helpers/fake-secret-store.js";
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
let secrets: FakeSecretStore;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
  secrets = fakeSecretStore(sb);
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function start(id: string, flags: string[] = []): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", "--caps", "network", ...flags],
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
  session?: string,
): Promise<{ text: string; error: boolean }> {
  const res = await client.callTool(
    { name, arguments: args, ...(session ? { _meta: { [SESSION_META_KEY]: session } } : {}) },
    undefined,
    { timeout: 120_000 },
  );
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  expect([USERNAME, PASSWORD].filter((v) => text.includes(v)).length, "vault values in a tool result").toBe(0);
  return { text, error: Boolean(res.isError) };
}

async function until<T>(get: () => Promise<T> | T, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Opens the live view as the person does (a headless Chrome opens a person step only while the
 * view is open): signs in with a one-time link and keeps what its event stream sent.
 */
async function openView(id: string): Promise<{ events(): string; resume(): Promise<void> }> {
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
  let events = "";
  const stream = request({ host: "127.0.0.1", port, path: "/events", headers: { host: `127.0.0.1:${port}`, cookie } });
  stream.on("response", (res) =>
    res.on("data", (c: Buffer) => {
      events += c.toString("utf8");
    }),
  );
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
    events: () => events,
    resume: () =>
      new Promise<void>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/resume",
            headers: {
              host: `127.0.0.1:${port}`,
              cookie,
              origin: `http://127.0.0.1:${port}`,
              "x-turno-live": "1",
              "content-type": "application/json",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(`resume: ${res.statusCode}`))));
          },
        );
        req.on("error", reject);
        req.end("{}");
      }),
  };
}

/** Waits until a person step holds the browser. */
async function stepStarted(id: string): Promise<void> {
  const s = await until(
    () => liveStatus(id, sb.env),
    (v) => v?.paused?.by === "browser_request_human",
  );
  expect(s?.paused?.by).toBe("browser_request_human");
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

    it("refuses a route with a body of its own while a document a flow typed a secret into is shown", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("flow", sb.env);
      // No live view and no recording: the replay itself holds the page it typed into.
      writeIdentitySettings(
        "flow",
        { live: { enabled: false }, record: { traces: false, screenshots: false } },
        sb.env,
      );
      secrets.write("flow-password", PASSWORD);
      writeFlow(
        "flow",
        {
          version: 1,
          name: "type-password",
          identity: "flow",
          created: "2026-12-12T10:00:00.000Z",
          updated: "2026-12-12T10:00:00.000Z",
          params: [{ name: "password", sensitive: true }],
          steps: [
            { tool: "browser_navigate", args: { url: `${web.url}/login` } },
            {
              tool: "browser_type",
              args: { text: { $param: "password" } },
              targets: {
                target: {
                  description: "Password",
                  locators: [{ kind: "role", selector: 'internal:role=textbox[name="Password"s]' }],
                },
              },
            },
          ],
        },
        sb.env,
      );
      const client = await start("flow");
      const replayed = await call(client, "browser_replay", {
        flow: "type-password",
        params: { password: "keychain:flow-password" },
      });
      expect(replayed.error, replayed.text).toBe(false);
      // The typed document is on screen: a script of another host counts, since the page can load it.
      const routed = await call(client, "browser_route", bodyRoute("https://cdn.elsewhere.example/**"));
      expect(routed.error, routed.text).toBe(true);
      expect(routed.text).toMatch(/adds no route with a body of its own for .* while a page shows a document/);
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

    it("starts no person step while a route with a body of its own is active, and names it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await store("human", web.url);
      const client = await start("human", ["--live"]);
      const view = await openView("human");
      const routed = await call(client, "browser_route", bodyRoute("https://cdn.elsewhere.example/**"));
      expect(routed.error, routed.text).toBe(false);
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const step = { instruction: "Sign in with your password" };
      const refused = await call(client, "browser_request_human", step);
      expect(refused.error, refused.text).toBe(true);
      expect(refused.text).toMatch(/browser_request_human does not start while a route added with browser_route/);
      expect(refused.text).toMatch(/browser_unroute removes this session's "https:\/\/cdn\.elsewhere\.example\/\*\*"/);
      // A route without a body does not hold the step back; removed, the body route does not either.
      const plain = await call(client, "browser_route", { pattern: "**/tracker.js", status: 204 });
      expect(plain.error, plain.text).toBe(false);
      const removed = await call(client, "browser_unroute", { pattern: "https://cdn.elsewhere.example/**" });
      expect(removed.error, removed.text).toBe(false);
      const after = await call(client, "browser_request_human", { ...step, waitMs: 1_000 });
      expect(after.error, after.text).toBe(false);
      expect(after.text).toMatch(/^### Person step still open/);
      await stepStarted("human");
      await view.resume();
      const ended = await call(client, "browser_request_human", { continue: true });
      expect(ended.text).toMatch(/^### Person step\nThe step ended after/);
    }, 120_000);

    it("starts no person step once browser_run_code_unsafe ran, and a fresh server does", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("code", sb.env);
      const step = { instruction: "Sign in with your password" };
      const client = await start("code");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const ran = await call(client, "browser_run_code_unsafe", { code: "async (page) => page.title()" });
      expect(ran.error, ran.text).toBe(false);
      const refused = await call(client, "browser_request_human", step);
      expect(refused.error, refused.text).toBe(true);
      expect(refused.text).toMatch(/browser_request_human starts no step in this browser: browser_run_code_unsafe ran/);
      expect(refused.text).toMatch(/restart the server, or use another identity/);
      await client.close();

      const fresh = await start("code", ["--live"]);
      const view = await openView("code");
      await call(fresh, "browser_navigate", { url: `${web.url}/login` });
      const after = await call(fresh, "browser_request_human", { ...step, waitMs: 1_000 });
      expect(after.error, after.text).toBe(false);
      expect(after.text).toMatch(/^### Person step still open/);
      await stepStarted("code");
      await view.resume();
      const ended = await call(fresh, "browser_request_human", { continue: true });
      expect(ended.text).toMatch(/^### Person step\nThe step ended after/);
      // The origin the first server's script ran on is kept with the identity: the step says so.
      expect(ended.text).toContain(STEP_SCRIPT_NOTICE);
    }, 120_000);

    it("lets a route and browser_run_code_unsafe held behind a step run once the step ends", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("held", sb.env);
      const client = await start("held", ["--live", "--sharing", "session"]);
      const view = await openView("held");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const first = await call(client, "browser_request_human", { instruction: "Look at the page", waitMs: 1_000 });
      expect(first.text).toMatch(/^### Person step still open/);
      await stepStarted("held");
      const routed = call(client, "browser_route", bodyRoute("https://cdn.elsewhere.example/**"), "other");
      const ran = call(client, "browser_run_code_unsafe", { code: "async (page) => page.url()" }, "third");
      await until(
        () => liveStatus("held", sb.env),
        (s) => s?.waiting === 2,
      );
      expect((await liveStatus("held", sb.env))?.waiting).toBe(2);
      // The person hands the browser back: the held calls go on at once, before the step has
      // read that it ended.
      await view.resume();
      const ended = await call(client, "browser_request_human", { continue: true });
      expect(ended.text).toMatch(/The step ended after \d+s/);
      const route = await routed;
      expect(route.error, route.text).toBe(false);
      expect(route.text).not.toMatch(/while a person step/);
      const code = await ran;
      expect(code.error, code.text).toBe(false);
      expect(code.text).not.toMatch(/while a person step/);
    }, 120_000);

    it("tells the person, and the agent, when a script of the agent ran on the step's site", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("told", sb.env);
      const client = await start("told", ["--live"]);
      const view = await openView("told");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const ran = await call(client, "browser_evaluate", { function: "() => document.title" });
      expect(ran.error, ran.text).toBe(false);
      const first = await call(client, "browser_request_human", { instruction: "Sign in", waitMs: 1_000 });
      expect(first.text).toMatch(/^### Person step still open/);
      await stepStarted("told");
      await until(
        () => view.events(),
        (e) => e.includes(STEP_SCRIPT_NOTICE),
      );
      expect(view.events()).toContain(STEP_SCRIPT_NOTICE);
      await view.resume();
      const ended = await call(client, "browser_request_human", { continue: true });
      expect(ended.text).toContain(`The person was told: ${STEP_SCRIPT_NOTICE}`);
    }, 120_000);

    it("tells the person whenever a script sent with the step ran on the step's page", async () => {
      addIdentity("race", sb.env);
      const client = await start("race", ["--live"]);
      const view = await openView("race");
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      let before = 0;
      for (const first of ["script", "step"] as const)
        for (const gap of [0, 5, 10]) {
          // A new site each time: an origin a script ran on counts for the server's life.
          const web = await site();
          onTestFinished(() => web.close());
          await call(client, "browser_navigate", { url: `${web.url}/login` });
          const mark = view.events().length;
          let settled = false;
          const script = () =>
            call(client, "browser_evaluate", { function: "() => document.title" }).finally(() => {
              settled = true;
            });
          const step = () => call(client, "browser_request_human", { instruction: "Sign in", waitMs: 1_000 });
          let ran: ReturnType<typeof script>;
          let opened: ReturnType<typeof step>;
          if (first === "script") {
            ran = script();
            await sleep(gap);
            opened = step();
          } else {
            opened = step();
            await sleep(gap);
            ran = script();
          }
          expect((await opened).text, `${first} first, ${gap} ms`).toMatch(/^### Person step still open/);
          await stepStarted("race");
          // The script either ran before the step held the browser, or waits behind the step.
          await until(
            () => liveStatus("race", sb.env),
            (v) => settled || v?.waiting === 1,
          );
          const early = settled;
          if (early) {
            before++;
            await until(
              () => view.events().slice(mark),
              (e) => e.includes(STEP_SCRIPT_NOTICE),
            );
            expect(view.events().slice(mark), `${first} first, ${gap} ms: live view`).toContain(STEP_SCRIPT_NOTICE);
          }
          await view.resume();
          const ended = await call(client, "browser_request_human", { continue: true });
          expect(ended.text).toMatch(/The step ended after \d+s/);
          if (early)
            expect(ended.text, `${first} first, ${gap} ms: result`).toContain(
              `The person was told: ${STEP_SCRIPT_NOTICE}`,
            );
          else expect(ended.text, `${first} first, ${gap} ms: held`).not.toContain("The person was told");
          const result = await ran;
          expect(result.error, result.text).toBe(false);
        }
      // Otherwise the test saw no script run before a step held the browser.
      expect(before).toBeGreaterThan(0);
    }, 240_000);

    it("tells the person on an about:blank window a page the agent ran a script on opened", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("blank", sb.env);
      const client = await start("blank", ["--live", ...popupConfig(sb.home)]);
      const view = await openView("blank");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const opened = await call(client, "browser_evaluate", {
        function: `() => { const w = window.open(""); w.document.write("<p>Sign in</p><input type=password>"); return 1; }`,
      });
      // The call that opened the window holds its result; the window is still the agent's to show the person.
      expect(
        [
          opened.error,
          opened.text.includes("browser_evaluate ran, but a window opened during this call; its result is held."),
        ],
        opened.text,
      ).toEqual([true, true]);
      const tabs = await call(client, "browser_tabs", { action: "select", index: 1 });
      expect(tabs.error, tabs.text).toBe(false);
      const first = await call(client, "browser_request_human", { instruction: "Sign in", waitMs: 1_000 });
      expect(first.text).toMatch(/^### Person step still open/);
      await stepStarted("blank");
      await until(
        () => view.events(),
        (e) => e.includes(STEP_SCRIPT_NOTICE),
      );
      expect(view.events()).toContain(STEP_SCRIPT_NOTICE);
      await view.resume();
      const ended = await call(client, "browser_request_human", { continue: true });
      expect(ended.text).toContain(`The person was told: ${STEP_SCRIPT_NOTICE}`);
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

describe.skipIf(reason !== undefined)("browser_capture on a browser_login sign-in", () => {
  it("withholds the bodies the tab sends from the sign-in on, whatever their fields are named", async () => {
    // Field names that say nothing: only the vault guard knows this is a sign-in.
    const form = `<title>Sign in</title><form method="post" action="/in">
      <input name="who" type="email" autocomplete="username"><input name="w" type="password" autocomplete="current-password">
      <button>Sign in</button></form>`;
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.method !== "POST") return void res.end(form);
      // The page after the sign-in, another document, posts again: the tab is still the one that signed in.
      const next = `<script>setTimeout(() => fetch("/after", { method: "POST", body: "after=1" }), 300)</script>`;
      req.resume().on("end", () => res.end(`<title>Welcome</title><h1>Signed in</h1>${next}`));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    onTestFinished(() => new Promise<void>((r) => server.close(() => r())));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await store("capture", url);
    const client = await start("capture");
    await call(client, "browser_capture", { action: "start", bodies: true });
    await call(client, "browser_navigate", { url: `${url}/login` });
    const login = await call(client, "browser_login", { site: "local" });
    expect(login.error, login.text).toBe(false);
    const list = await until(
      async () => (await call(client, "browser_capture", { action: "list" })).text,
      (t) => /\[POST\] \S+\/after => \[200\]/.test(t),
    );
    for (const path of ["in", "after"]) {
      const index = Number(new RegExp(`(\\d+)\\. \\[POST\\] \\S+/${path} `).exec(list)?.[1]);
      const got = await call(client, "browser_capture", { action: "get", index });
      expect(got.text).toContain("### Request body\n[withheld: sign-in]");
    }
  }, 120_000);
});
