import { execFile } from "node:child_process";
import { type Server, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { sections } from "../src/batch.js";
import { stopBackground } from "../src/client.js";
import { addIdentity } from "../src/identities.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `turno-browser do read` against a real Google Chrome, through the built CLI and its background
 * server: it prints what it printed when it ran its function (`READ_FUNCTION`) with
 * browser_evaluate, on the bench's pages and on a page with a table and a form; reading a page
 * runs no script of the agent, so `do login` still fills there; a script the agent asks for
 * (`do call browser_evaluate`) still counts.
 */

/** The function `do read` ran with browser_evaluate before browser_read read the text itself. */
const READ_FUNCTION =
  "(element) => { const node = element || document.body || document.documentElement; if (!node) return ''; const text = typeof node.innerText === 'string' ? node.innerText : node.textContent; return String(text || '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim(); }";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const root = join(pkg, "..", "..");

/** The bench's pages (bench/browser/lib/fixtures.mjs) `do read` is compared on. */
const BENCH_PAGES = ["/blank", "/form", "/overlay", "/tabs", "/shadow", "/frames", "/catalog", "/orders"];
const cli = join(pkg, "dist", "cli", "main.js");
const reason = chromeUnavailable();

const USERNAME = "alice.vault@example.com";
const PASSWORD = "Pa55-w0rd-for-tests";

let sb: Sandbox;
/** Identities whose background server a test started. */
const started: string[] = [];
beforeEach(() => {
  sb = sandbox();
  fakeSecretStore(sb);
});
afterEach(async () => {
  // Before the sandbox goes: a server still running holds its folders (EBUSY on Windows).
  for (const id of started.splice(0)) await stopBackground(id, { env: sb.env }).catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

/** The CLI, without blocking this process (the test's site answers from it). */
function tb(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return tbIn(undefined, ...args);
}

/** The CLI with `input` on its stdin. */
function tbIn(input: string | undefined, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [cli, ...args],
      { env: { ...(sb.env as Record<string, string>), TURNO_NO_INPUT: "1" }, timeout: 90_000 },
      (err, stdout, stderr) =>
        resolve({
          code: err ? ((err as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        }),
    );
    if (input !== undefined) child.stdin!.end(input);
  });
}

/**
 * A sign-in page with some text on it. Chrome's request for /favicon.ico gets an empty 204, as
 * on the bench's site: a 404 counts as a console error of the page, and when it arrives after
 * `do open` returned (as on a slow machine) upstream reports the tab's changed header in the next
 * stock call's result as a Page section. With `lateFavicon`, the request is held until
 * `answerFavicon()`, which answers it and resolves when the answer is sent (at once when the
 * browser has not asked). Answered with a 404 there, the parity test fails at its Page check.
 */
async function site(lateFavicon = false): Promise<{
  url: string;
  answerFavicon(): Promise<void>;
  close(): Promise<void>;
}> {
  let held: ServerResponse | undefined;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (lateFavicon && path === "/favicon.ico") {
      held = res;
      return;
    }
    if (path === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    if (path !== "/login") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
      `<title>Sign in</title><h1>Welcome back</h1><p>Sign in to see your mail.</p>
      <p>The <a href="/moon">moon</a>, pulls the <b>oceans</b>.</p>
      <table><tr><th>Item</th><th>Note</th><th>Price</th></tr><tr><td>A-100</td><td></td><td>$12.50</td></tr></table>
      <form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <button>Sign in</button></form>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    answerFavicon: async () => {
      const res = held;
      held = undefined;
      if (!res) return;
      await new Promise<void>((resolve) =>
        res
          .on("finish", () => resolve())
          .writeHead(204)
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

/** An identity with the site in its vault and its background server started headless. */
async function ready(id: string, origin: string): Promise<void> {
  addIdentity(id, sb.env);
  await vaultAdd(id, "local", { urls: [`${origin}/login`], username: USERNAME, password: PASSWORD }, { env: sb.env });
  vaultSetSubmit(id, "confirm", { env: sb.env });
  const start = await tb("background", "start", id, "--headless");
  started.push(id);
  expect(start.code, start.stderr).toBe(0);
}

describe.skipIf(reason !== undefined)(
  reason ? `do read on real Chrome (skipped: ${reason})` : "do read on real Chrome",
  () => {
    it("prints what it printed with browser_evaluate, on the bench's pages and on a table and a form", async () => {
      const web = await site(true);
      onTestFinished(() => web.close());
      const { startSite } = (await import(pathToFileURL(join(root, "bench/browser/lib/fixtures.mjs")).href)) as {
        startSite(): Promise<{ url: string; close(): Promise<void> }>;
      };
      const bench = await startSite();
      onTestFinished(() => bench.close());
      await ready("parity", web.url);
      const pages = [...BENCH_PAGES.map((path) => `${bench.url}${path}`), `${web.url}/login`];
      for (const url of pages) {
        expect((await tb("do", "parity", "open", url)).code).toBe(0);
        // Read first: the script below makes the origin one a script of the agent ran on.
        const text = await tb("do", "parity", "read", "--max-chars", "0");
        const json = await tb("do", "parity", "read", "--max-chars", "0", "--json");
        // The sign-in page's favicon is answered now, after the reads, as on a slow machine.
        if (url.startsWith(web.url)) await web.answerFavicon();
        const before = await tb(
          "do",
          "parity",
          "call",
          "browser_evaluate",
          "--json",
          "--args",
          JSON.stringify({ function: READ_FUNCTION }),
        );
        expect(text.code, text.stderr).toBe(0);
        expect(before.code, before.stderr).toBe(0);
        // What `do read` printed from browser_evaluate's result: the string it returned.
        const parts = sections((JSON.parse(before.stdout) as { result: string }).result);
        const expected = JSON.parse(parts.get("Result")!) as string;
        const now = JSON.parse(json.stdout) as { tool: string; result: string; page: unknown };
        expect(now.tool).toBe("browser_read");
        expect(now.result, url).toBe(expected);
        expect(text.stdout, url).toBe(`${expected}\n`);
        expect(parts.has("Page"), url).toBe(false);
        expect(now.page, url).toBeNull();
      }
    }, 300_000);

    it("runs the actions on stdin in order, each printing what its own command prints, until one fails", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await ready("lines", web.url);
      const url = `${web.url}/login`;
      const open = await tb("do", "lines", "open", url);
      const read = await tb("do", "lines", "read");
      expect([open.code, read.code], open.stderr + read.stderr).toEqual([0, 0]);
      const all = await tbIn(`# the sign-in page\nopen ${url}\n\nread\n`, "do", "lines", "-");
      expect(all.code, all.stderr).toBe(0);
      expect(all.stdout).toBe(open.stdout + read.stdout);
      const stop = await tbIn(`open ${url}\nclick e999\nread\n`, "do", "lines", "-");
      expect(stop.code).toBe(1);
      expect(stop.stdout).toBe(open.stdout);
      expect(stop.stderr).toMatch(/^error: [\s\S]*\nline 2 of stdin failed; the lines after it did not run\n$/);
    }, 120_000);

    it("reads the page without a script of the agent, so do login fills there after it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await ready("reader", web.url);
      expect((await tb("do", "reader", "open", `${web.url}/login`)).code).toBe(0);
      const read = await tb("do", "reader", "read");
      expect(read.code, read.stderr).toBe(0);
      expect(read.stdout).toContain("Welcome back");
      expect(read.stdout).toContain("Sign in to see your mail.");
      expect(read.stdout).toContain("\nThe moon, pulls the oceans.\n");
      expect(read.stdout).toContain("\nItem\tNote\tPrice\nA-100\t\t$12.50\n");
      expect(read.stdout).not.toContain(PASSWORD);
      const login = await tb("do", "reader", "login", "local");
      expect(login.code, login.stderr).toBe(0);
      expect(login.stderr).not.toContain("puts no vault value");
      expect(login.stdout + login.stderr).not.toContain(PASSWORD);
    }, 120_000);

    it("still refuses do login after a script the agent asked for, with do read before it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await ready("scripted", web.url);
      expect((await tb("do", "scripted", "open", `${web.url}/login`)).code).toBe(0);
      expect((await tb("do", "scripted", "read")).code).toBe(0);
      const ran = await tb(
        "do",
        "scripted",
        "call",
        "browser_evaluate",
        "--args",
        '{"function":"() => document.title"}',
      );
      expect(ran.code, ran.stderr).toBe(0);
      const login = await tb("do", "scripted", "login", "local");
      expect(login.code).not.toBe(0);
      expect(login.stderr).toContain(`a script of the agent (browser_evaluate`);
      expect(login.stderr).toContain(`ran on ${web.url}`);
    }, 120_000);
  },
);
