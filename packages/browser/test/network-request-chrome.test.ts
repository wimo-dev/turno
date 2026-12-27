import {
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { type Server, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { pathWithin, privateRoots } from "turno-core/paths";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { bodySite } from "./helpers/capture-body-site.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_network_request` for a part of a response the request does not have (still waiting
 * for its answer, or failed), and for a body it cannot read (a redirect, a body still arriving, a
 * body the browser no longer holds). Against a real Google Chrome (headless), through the built
 * server.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
/** Larger than Chrome keeps of a response body for the DevTools protocol (measured: it is gone). */
const BIG = 24 * 1024 * 1024;

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function start(): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "net", "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "network-request", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

/**
 * Every file named `name` the server wrote under the sandbox's home (its workspace, and upstream's
 * output folder in it), outside turno's own folders: a file argument never reaches those
 * (`privateFileRefusal`), and the live Chrome profile in them deletes its folders while the walk
 * runs. A folder that goes away during the walk has no file in it to find. `seen` runs for each
 * folder the walk reads.
 */
function written(name: string, seen: (dir: string) => void = () => {}): string[] {
  const own = privateRoots(sb.env);
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    seen(dir);
    for (const d of entries) {
      const path = join(dir, d.name);
      if (d.isDirectory() && !own.some((root) => pathWithin(path, root))) walk(path);
      else if (d.isFile() && d.name === name) found.push(path);
    }
  };
  walk(sb.home);
  return found;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, isError: res.isError === true };
}

/** `/held` answers only once the test releases it; `/gone` drops the connection without an answer. */
async function site() {
  let held: ServerResponse | undefined;
  const server: Server = createServer((req, res) => {
    if (req.url === "/held") {
      held = res;
      return;
    }
    if (req.url === "/gone") {
      req.socket.destroy();
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(`<title>Orders</title><p>Orders</p><script>
      fetch("/held").then((r) => r.text()).then(() => document.body.append("held answered"));
      fetch("/gone").catch(() => document.body.append("gone failed"));
    </script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url,
    release: () => {
      held?.setHeader("content-type", "application/json");
      held?.end('{"orders":3}');
    },
    close: () =>
      new Promise<void>((r) => {
        held?.destroy();
        server.close(() => r());
      }),
  };
}

describe("written", () => {
  it("finds a saved file wherever the server may put it, leaves turno's own folders out, and goes on past a folder removed during the walk", () => {
    const [config, state, data] = privateRoots(sb.env) as [string, string, string];
    sb.write("saved.txt", "workspace");
    sb.write(join("nested", "deeper", "saved.txt"), "nested");
    sb.write(join(".playwright-mcp", "saved.txt"), "output folder");
    // The live profile, where Chrome removes its scoped_dir folders while it runs.
    mkdirSync(join(data, "identities", "net", "Default", "Web Applications", "Temp", "scoped_dir1"), {
      recursive: true,
    });
    for (const root of [config, state, data]) sb.write(join(root.slice(sb.home.length + 1), "saved.txt"), "own");
    mkdirSync(join(sb.home, "gone", "inner"), { recursive: true });
    const read: string[] = [];
    const found = written("saved.txt", (dir) => {
      read.push(dir);
      // Listed under home, removed before the walk reaches it.
      if (dir === sb.home) rmSync(join(sb.home, "gone"), { recursive: true });
    });
    expect(found.sort()).toEqual(
      [
        join(sb.home, "saved.txt"),
        join(sb.home, "nested", "deeper", "saved.txt"),
        join(sb.home, ".playwright-mcp", "saved.txt"),
      ].sort(),
    );
    expect(read).not.toContain(join(sb.home, "gone"));
    expect(read.filter((dir) => [config, state, data].some((root) => pathWithin(dir, root)))).toEqual([]);
  });
});

describe.skipIf(reason !== undefined)("browser_network_request on a real Chrome", () => {
  it("says a request has no response yet, or failed, instead of an empty result, and reads it once it answered", async () => {
    const web = await site();
    onTestFinished(() => web.close());
    const client = await start();
    await call(client, "browser_navigate", { url: `${web.url}/` });
    await call(client, "browser_wait_for", { text: "gone failed" });
    const list = (await call(client, "browser_network_requests", { static: true })).text;
    const held = Number(/(\d+)\. \[GET\] [^\n]*\/held/.exec(list)?.[1]);
    const gone = Number(/(\d+)\. \[GET\] [^\n]*\/gone/.exec(list)?.[1]);
    expect(held, list).toBeGreaterThan(0);
    expect(gone, list).toBeGreaterThan(0);

    const body = await call(client, "browser_network_request", { index: held, part: "response-body" });
    expect(body.isError, body.text).toBe(true);
    expect(body.text).toContain(
      `No response has arrived for request #${held} yet, so there is no response body to return.`,
    );
    expect(body.text).toContain("browser_wait_for");
    const headers = await call(client, "browser_network_request", { index: held, part: "response-headers" });
    expect(headers.isError, headers.text).toBe(true);
    expect(headers.text).toContain("so there are no response headers to return.");
    const saved = await call(client, "browser_network_request", {
      index: held,
      part: "response-body",
      filename: "held.json",
    });
    expect(saved.isError, saved.text).toBe(true);
    expect(saved.text).toContain("no response body to save");
    expect(written("held.json")).toEqual([]);

    const failed = await call(client, "browser_network_request", { index: gone, part: "response-body" });
    expect(failed.isError, failed.text).toBe(true);
    expect(failed.text).toMatch(new RegExp(`Request #${gone} failed \\(net::ERR_\\w+\\) and got no response`));

    // The whole request needs no response: its details come back while it waits.
    const details = await call(client, "browser_network_request", { index: held });
    expect(details.isError, details.text).toBe(false);
    expect(details.text).toContain(`#${held} [GET]`);

    web.release();
    await call(client, "browser_wait_for", { text: "held answered" });
    const answered = await call(client, "browser_network_request", { index: held, part: "response-body" });
    expect(answered.isError, answered.text).toBe(false);
    expect(answered.text).toContain('{"orders":3}');
    const file = await call(client, "browser_network_request", {
      index: held,
      part: "response-body",
      filename: "held.json",
    });
    expect(file.isError, file.text).toBe(false);
    const files = written("held.json");
    expect(files).toHaveLength(1);
    expect(readFileSync(files[0]!, "utf8")).toBe('{"orders":3}');
  }, 120_000);

  it("says a redirect has no body, a body the browser no longer holds, one cut off, and one still arriving, at once", async () => {
    // `/hop` redirects to `/landing`; `/big` is larger than Chrome keeps of a response's body;
    // `/cut` promises 1000 bytes and closes the connection after 4; `/stream` sends its headers
    // and a first chunk, and the rest only once the test releases it.
    let streaming: ServerResponse | undefined;
    const server: Server = createServer((req, res) => {
      if (req.url === "/hop") {
        res.writeHead(302, { location: "/landing", "content-type": "text/html" });
        res.end("<a href=/landing>moved</a>");
        return;
      }
      if (req.url === "/landing") {
        res.setHeader("content-type", "application/json");
        res.end('{"landed":true}');
        return;
      }
      if (req.url === "/big") {
        res.setHeader("content-type", "text/plain");
        res.end("x".repeat(BIG));
        return;
      }
      if (req.url === "/cut") {
        res.writeHead(200, { "content-type": "text/plain", "content-length": "1000" });
        res.write("part");
        setTimeout(() => res.destroy(), 50);
        return;
      }
      if (req.url === "/stream") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first chunk\n");
        streaming = res;
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end(`<title>Orders</title><p>Orders</p><script>
        fetch("/hop").then((r) => r.text()).then(() => document.body.append("hop read"));
        fetch("/big").then((r) => r.text()).then(() => document.body.append("big read"));
        fetch("/cut").then((r) => r.text()).catch(() => document.body.append("cut failed"));
        fetch("/stream").then(() => document.body.append("stream started"));
      </script>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    onTestFinished(
      () =>
        new Promise<void>((r) => {
          streaming?.destroy();
          server.close(() => r());
        }),
    );
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = await start();
    await call(client, "browser_navigate", { url: `${url}/` });
    await call(client, "browser_wait_for", { text: "hop read" });
    await call(client, "browser_wait_for", { text: "big read" });
    await call(client, "browser_wait_for", { text: "cut failed" });
    await call(client, "browser_wait_for", { text: "stream started" });
    const list = (await call(client, "browser_network_requests", { static: true })).text;
    const index = (path: string) => Number(new RegExp(`(\\d+)\\. \\[GET\\] [^\\n]*${path} `).exec(list)?.[1]);
    const [hop, landing, big, cut, stream] = ["/hop", "/landing", "/big", "/cut", "/stream"].map(index);
    for (const i of [hop, landing, big, cut, stream]) expect(i, list).toBeGreaterThan(0);

    // A redirect has no body: the request it led to is named.
    const redirect = await call(client, "browser_network_request", { index: hop, part: "response-body" });
    expect(redirect.isError, redirect.text).toBe(true);
    expect(redirect.text).toContain(
      `Request #${hop} was answered with a redirect (302), which has no body, so there is no response body to return. The request it led to is #${landing}.`,
    );
    const landed = await call(client, "browser_network_request", { index: landing, part: "response-body" });
    expect(landed.text).toContain('{"landed":true}');
    // Its headers are there.
    const hopHeaders = await call(client, "browser_network_request", { index: hop, part: "response-headers" });
    expect(hopHeaders.isError, hopHeaders.text).toBe(false);
    expect(hopHeaders.text).toContain("location: /landing");

    // A body the browser let go of.
    const evicted = await call(client, "browser_network_request", { index: big, part: "response-body" });
    expect(evicted.isError, evicted.text).toBe(true);
    expect(evicted.text).toContain(`The browser no longer holds the body of the response to request #${big}`);
    const evictedSave = await call(client, "browser_network_request", {
      index: big,
      part: "response-body",
      filename: "big.txt",
    });
    expect(evictedSave.isError, evictedSave.text).toBe(true);
    expect(evictedSave.text).toContain("so there is no response body to save");
    expect(written("big.txt")).toEqual([]);

    // A body cut off: the browser's error says why, not the browser's limit.
    const partial = await call(client, "browser_network_request", { index: cut, part: "response-body" });
    expect(partial.isError, partial.text).toBe(true);
    expect(partial.text).toContain(
      `The body of the response to request #${cut} did not arrive in full (net::ERR_CONTENT_LENGTH_MISMATCH), so there is no response body to return.`,
    );

    // A body still arriving: the call answers now, while the server still holds the rest.
    const arriving = await call(client, "browser_network_request", { index: stream, part: "response-body" });
    expect(arriving.isError, arriving.text).toBe(true);
    expect(arriving.text).toContain(
      `The body of the response to request #${stream} is still arriving, so there is no response body to return yet.`,
    );
    const arrivingSave = await call(client, "browser_network_request", {
      index: stream,
      part: "response-body",
      filename: "stream.txt",
    });
    expect(arrivingSave.isError, arrivingSave.text).toBe(true);
    expect(written("stream.txt")).toEqual([]);
    const streamHeaders = await call(client, "browser_network_request", { index: stream, part: "response-headers" });
    expect(streamHeaders.isError, streamHeaders.text).toBe(false);

    streaming?.end("last chunk\n");
    await call(client, "browser_evaluate", { function: "() => new Promise((r) => setTimeout(r, 0))" });
    let done = await call(client, "browser_network_request", { index: stream, part: "response-body" });
    for (let i = 0; done.isError && i < 50; i++) {
      await call(client, "browser_wait_for", { time: 0.1 });
      done = await call(client, "browser_network_request", { index: stream, part: "response-body" });
    }
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain("first chunk\nlast chunk");
  }, 60_000);
});

/**
 * Pages on 127.0.0.1 that each fetch `/api` once; "mixed" holds a frame of its own site and one of
 * another (localhost), and each frame fetches too.
 */
async function pages(): Promise<string> {
  const server = createServer((req, res) => {
    const page = req.url?.slice(1) || "one";
    // Frames with no site of their own (srcdoc, about:blank) count as the site of the page that wrote them.
    const doc = (name: string) => `<iframe srcdoc="<script>fetch('/api?page=${name}')</script>"></iframe>`;
    const blank = `<script>const f = document.body.appendChild(document.createElement("iframe")); f.contentWindow.fetch("/api?page=blank")</script>`;
    const hash = `<script>const h = document.body.appendChild(document.createElement("iframe")); h.src = "about:blank#x"; const go = () => (h.contentWindow.location.hash ? h.contentWindow.fetch("/api?page=hash") : setTimeout(go, 20)); go()</script>`;
    const frames = `<iframe src="/own"></iframe><iframe src="http://localhost:${port}/frame"></iframe>${doc("srcdoc")}${blank}${hash}`;
    const html = `<title>${page}</title>${page === "mixed" ? frames : page === "frame" ? doc("framedoc") : ""}<script>fetch("/api?page=${page}&token=Zq81xVb")</script>`;
    res.setHeader("content-type", "text/html");
    res.end(page.startsWith("api") ? "ok" : html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => new Promise<void>((r) => server.close(() => r())));
  const port = (server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}`;
}

describe.skipIf(reason !== undefined)("browser_capture on a real Chrome", () => {
  it("keeps frames of the page's own site, others only with frames all, and clears", async () => {
    const url = await pages();
    const client = await start();
    const capture = async (action: string, frames?: string) =>
      (await call(client, "browser_capture", { action, ...(frames ? { frames } : {}) })).text;
    await capture("start");
    await call(client, "browser_navigate", { url: `${url}/mixed` });
    let text = await capture("list");
    for (
      let i = 0;
      // Until each request is listed with its answer, not only sent.
      i < 50 &&
      !["page=own&token=[redacted]", "page=srcdoc", "page=blank", "page=hash"].every((p) =>
        text.includes(`${p} => [200]`),
      );
      i++
    )
      text = await new Promise((r) => setTimeout(r, 200)).then(() => capture("list"));
    expect(text).toContain(`[GET] ${url}/api?page=own&token=[redacted] => [200] (fetch)`);
    expect(text).toContain(`[GET] ${url}/api?page=srcdoc => [200] (fetch)`);
    expect(text).toContain(`[GET] ${url}/api?page=blank => [200] (fetch)`);
    expect(text).toContain(`[GET] ${url}/api?page=hash => [200] (fetch)`); // about:blank#x has no host either
    expect(text).not.toContain("page=frame"); // the other site's frame, and its own srcdoc frame
    expect(text).toMatch(
      /### Capture\n\d+ kept, [1-9]\d* from other sites' frames left out \(frames "all" keeps them\)/,
    );
    expect(await capture("clear")).toContain("### Capture\n0 kept");
    expect(await capture("list")).toContain("No request recorded yet.");
    await capture("start", "all");
    await call(client, "browser_navigate", { url: `${url}/mixed` });
    text = await capture("list");
    // Until both requests are listed with their answers, not only sent.
    for (
      let i = 0;
      i < 50 && !["page=frame&token=[redacted]", "page=framedoc"].every((p) => text.includes(`${p} => [200]`));
      i++
    )
      text = await new Promise((r) => setTimeout(r, 200)).then(() => capture("list"));
    expect(text).toMatch(/\[GET\] http:\/\/localhost:\d+\/api\?page=frame&token=\[redacted\] => \[200\] \(fetch\)/);
    expect(text).toMatch(/\[GET\] http:\/\/localhost:\d+\/api\?page=framedoc => \[200\] \(fetch\)/);
  }, 90_000);
});

// A file a tool writes where the agent names it: upstream's (a screenshot, a PDF) and turno's (browser_evaluate).
describe.skipIf(reason !== undefined || process.platform === "win32")("files written through a link", () => {
  it("refuses a linked folder or file that leads outside, whatever path names it, and writes a nested folder", async () => {
    const outside = mkdtempSync(join(tmpdir(), "turno-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "kept.txt"), "kept");
    symlinkSync(outside, join(sb.home, "folder"));
    symlinkSync(join(outside, "kept.txt"), join(sb.home, "kept.txt"));
    symlinkSync(sb.home, join(outside, "alias")); // another path to the workspace
    const client = await start();
    const writes: [string, Record<string, unknown>][] = [
      ["browser_take_screenshot", { type: "png" }],
      ["browser_pdf_save", {}],
      ["browser_evaluate", { function: "() => 'from the page'" }],
    ];
    const seen: Record<string, string> = {};
    for (const [name, args] of writes) {
      // A link to a file that does not exist yet, named also through the alias: the write would create it outside.
      symlinkSync(join(outside, `${name}.txt`), join(sb.home, `${name}.txt`));
      const alias = join(outside, "alias", `${name}.txt`);
      seen[name] = "";
      for (const f of [alias, "folder/out.txt", "kept.txt", `${name}.txt`, `a/b/${name}.out`, "../plain.txt"]) {
        const got = await call(client, name, { ...args, filename: f });
        seen[name] += got.isError ? "refused " : "written ";
        if (f === "../plain.txt")
          expect(got.text).toContain("outside allowed roots"); // upstream's own check
        else if (got.isError) expect(got.text).toContain("outside the workspace through a link"); // turno's
      }
    }
    const each = "refused refused refused refused written refused ";
    expect(seen).toEqual(Object.fromEntries(writes.map(([name]) => [name, each])));
    for (const [name] of writes) expect(existsSync(join(sb.home, "a", "b", `${name}.out`))).toBe(true);
    expect(readdirSync(outside)).toEqual(["alias", "kept.txt"]);
  }, 120_000);

  it("refuses browser_capture get's file through a link that leads outside, as the other tools' files", async () => {
    const outside = mkdtempSync(join(tmpdir(), "turno-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "kept.txt"), "kept");
    symlinkSync(outside, join(sb.home, "folder"));
    symlinkSync(join(outside, "kept.txt"), join(sb.home, "kept.txt"));
    symlinkSync(join(outside, "new.txt"), join(sb.home, "new.txt")); // a link to a file that does not exist yet
    symlinkSync(sb.home, join(outside, "alias")); // another path to the workspace
    const { url, release } = await bodySite();
    const client = await start();
    const capture = async (args: Record<string, unknown>) => call(client, "browser_capture", args);
    const until = async (done: (text: string) => boolean) => {
      let text = (await capture({ action: "list" })).text;
      for (let i = 0; i < 50 && !done(text); i++)
        text = await new Promise((r) => setTimeout(r, 200)).then(async () => (await capture({ action: "list" })).text);
      return text;
    };
    await capture({ action: "start", bodies: true });
    await call(client, "browser_navigate", { url });
    await until((t) => t.includes("/set =>"));
    release();
    const list = await until((t) => /\/echo => \[200\]/.test(t));
    const index = Number(/(\d+)\. \[\w+\] http:\/\/127\.0\.0\.1:\d+\/echo /.exec(list)?.[1]);
    let seen = "";
    for (const f of [join(outside, "alias", "new.txt"), "folder/out.txt", "kept.txt", "new.txt", "a/b/echo.out"]) {
      const got = await capture({ action: "get", index, filename: f });
      seen += got.isError ? "refused " : "written ";
      if (got.isError) expect(got.text).toContain("outside the workspace through a link");
    }
    expect(seen).toBe("refused refused refused refused written ");
    expect(existsSync(join(sb.home, "a", "b", "echo.out"))).toBe(true);
    expect(readdirSync(outside)).toEqual(["alias", "kept.txt"]);
    expect(readFileSync(join(outside, "kept.txt"), "utf-8")).toBe("kept");
  }, 120_000);
});

describe.skipIf(reason !== undefined)("browser_capture bodies on a real Chrome", () => {
  it("keeps text bodies with bodies true, masked whole before the cut, and none to or from another site's frame", async () => {
    const { url, release } = await bodySite();
    const client = await start();
    const capture = async (args: Record<string, unknown>) => (await call(client, "browser_capture", args)).text;
    const until = async (args: Record<string, unknown>, done: (text: string) => boolean) => {
      let text = await capture(args);
      for (let i = 0; i < 50 && !done(text); i++)
        text = await new Promise((r) => setTimeout(r, 200)).then(() => capture(args));
      return text;
    };
    await capture({ action: "start", bodies: true, frames: "all" });
    await call(client, "browser_navigate", { url });
    const posts = [
      "/set =>",
      "/postframe =>",
      "/postto =>",
      "/postchild =>",
      "/postq?",
      "/psrcdoc =>",
      "/pblank =>",
      "/pdet =>",
      "/pframedoc =>",
    ];
    await until({ action: "list" }, (t) => posts.every((p) => t.includes(p)));
    release(); // the cookie comes after the navigation's storage read: only get's own read knows it
    let list = await until({ action: "list" }, (t) => /\/echo => \[200\]/.test(t));
    const get = (path: string, host = "127.0.0.1", more = {}) => {
      const index = Number(new RegExp(`(\\d+)\\. \\[\\w+\\] http://${host}:\\d+${path} `).exec(list)?.[1]);
      return until({ action: "get", index, ...more }, (t) => !/\((not read|no answer) yet\)/.test(t));
    };
    expect(await get("/set")).toContain('{"access_token":"[redacted]","note":"kept"}');
    expect(await get("/echo")).toContain("### Response body\nseen [masked]");
    expect(await get("/post")).toContain("### Request body\nfrom the page\n");
    // The page's own srcdoc and about:blank frames send as the page; a srcdoc in a frame of another site does not.
    // The srcdoc frame keeps busy after its post, so the responses come before the frames' origins are read.
    expect(await get("/psrcdoc")).toContain("### Request body\nfrom srcdoc\n### Response body\nok");
    expect(await get("/pblank")).toContain("### Request body\nfrom blank\n### Response body\nok");
    for (const [path, host] of [
      ["/post", "localhost"],
      ["/postframe", "127.0.0.1"],
      ["/postto", "localhost"],
      ["/postchild", "127.0.0.1"],
      ["/pframedoc", "127.0.0.1"],
      ["/pdet", "127.0.0.1"], // its frame went before its origin was read
    ] as const)
      expect(await get(path, host)).toContain("### Request body\n[withheld: a frame of another site]");
    expect(await get("/big")).toContain("[not read: 3145728 bytes, over 2 MB]");
    expect(await get("/png")).toContain("[not kept: image/png, 8 bytes]");
    for (const [path, part] of [
      ["/split", "Response"],
      ["/splitcookie", "Response"],
      ["/splitwide", "Response"],
      ["/shrink", "Response"],
      ["/postsplit", "Request"],
    ] as const) {
      const body = (await get(path)).split(`### ${part} body\n`)[1]?.split("\n### Response body")[0] ?? "";
      expect(/Tk7a|Kq4v|part value/.test(body), path).toBe(false);
      const shown = body.slice(0, body.indexOf("\n[truncated at 256 KB of "));
      expect(Buffer.byteLength(shown), path).toBe(
        ({ "/splitwide": 262_137, "/shrink": 190_133 } as Record<string, number>)[path] ?? 262_144,
      );
    }
    // Saved to a file: redacted as read now, the cookie learned after the capture started included.
    for (const [path, seen] of [
      ["set", '"access_token":"[redacted]"'],
      ["echo", "seen [masked]"],
      ["split", "[truncated at 256 KB of "],
    ]) {
      const saved = await get(`/${path}`, undefined, { filename: `${path}.txt` });
      expect(saved).toMatch(new RegExp(`Saved to \\S*${path}\\.txt, masked as of now\\. Nothing deletes the file\\.`));
      const text = readFileSync(written(`${path}.txt`)[0] ?? "", "utf-8");
      expect(text).toContain(seen);
      expect(text).not.toMatch(/Tk7a|Kq4v/);
    }
    await get("/postq\\?\\S+", undefined, { filename: "q.txt" }); // a file skips the result's own redaction
    expect(readFileSync(written("q.txt")[0] ?? "", "utf-8")).toMatch(/\/postq\?access_token=\[redacted\]\n/);
    await call(client, "browser_navigate", { url: `${url}top` }); // its frame of another site posts into the top page
    list = await until({ action: "list" }, (t) => /\/posttop => \[200\]/.test(t));
    expect(await get("/posttop")).toContain("### Request body\n[withheld: a frame of another site]");
    // Another site navigates its own frame of the page to about:blank and posts from it: that document is its own.
    await call(client, "browser_navigate", { url: `${url}nav` });
    list = await until({ action: "list" }, (t) => t.includes("/pnav =>") && t.includes("/navdone => [200]"));
    expect(await get("/pnav")).toContain("### Request body\n[withheld: a frame of another site]");
    await capture({ action: "start", bodies: true }); // frames "top" leaves that frame out, its post included
    await call(client, "browser_navigate", { url: `${url}nav` });
    const left = /\/navdone => \[200\][\s\S]*\n\d+ kept, 3 from other sites' frames left out/;
    expect(await until({ action: "list" }, (t) => left.test(t))).not.toContain("/pnav");
  }, 90_000);
});
