import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { identityStateDir } from "../src/ids.js";
import { SESSION_ENDED_METHOD, SESSION_META_KEY } from "../src/session.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { sandbox } from "./helpers/sandbox.js";

/** browser_route_rewrite on a real Google Chrome, through the server dist/, against a local site. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const PAGES: Record<string, string> = {
  "/send": `<script>fetch("/api/a", { method: "POST", body: "x=1", headers: { "x-rw": "no" } })</script>`,
  // A request that carries the vault's username, and a binary body.
  "/carry": `<script>fetch("/api/a", { method: "POST", body: "rw@example.com", headers: { "x-rw": "no" } })</script>`,
  "/bin": `<script>fetch("/api/a", { method: "POST", body: new Uint8Array([255, 0, 128, 254, 65, 195]) })</script>`,
  "/sendc": `<script>fetch("/x/c")</script>`,
  "/sendp": `<script>fetch("/x/p/1")</script>`,
  "/imgs": `<img src="/y/1"><img src="/y/2">`,
  "/sendn": `<script>fetch("/x/n/1")</script>`,
  "/sends": `<script>fetch("/x/s/1")</script>`,
  "/sendt": `<script>fetch("/x/t/1")</script>`,
  "/login": `<form method="post" action="/api/login"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>`,
};

describe.skipIf(reason !== undefined)(reason ? `route rewrite (skipped: ${reason})` : "route rewrite", () => {
  it("rewrites in the same site behind the pace, and keeps the route guards of a route with a body", async () => {
    const [sb, seen] = [sandbox(), [] as { at: number; path: string; sent?: string }[]];
    fakeSecretStore(sb);
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const chunks: Buffer[] = [];
      req
        .on("data", (c: Buffer) => chunks.push(c))
        .on("end", () => {
          const sent = `${req.headers["x-rw"]} ${Buffer.concat(chunks).toString("latin1")}`;
          if (/^\/(api|x)\//.test(path)) seen.push({ at: Date.now(), path, sent });
          res.writeHead(200, { "content-type": "text/html" }).end(PAGES[path] ?? "ok");
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    addIdentity("rw", sb.env);
    const budget = (match: string) => ({ match, limit: 1, window: "3s" });
    const pace = {
      budgets: [
        budget("127.0.0.1:*/api/*"),
        budget("127.0.0.1:*/x/e"),
        budget("127.0.0.1:*/x/p/*"),
        budget("127.0.0.1:*/x/img"),
        budget("127.0.0.1:*/x/m/*"),
        budget("127.0.0.1:*/x/g/*"),
        budget("127.0.0.1:*/x/k/*"),
        budget("127.0.0.1:*/x/f/*"),
      ],
    };
    writeIdentitySettings("rw", { pace }, sb.env);
    const other = base.replace("127.0.0.1", "localhost");
    const entry = { urls: [`${base}/login`, `${other}/login`], username: "rw@example.com", password: "Rewr1te-pa55" };
    await vaultAdd("rw", "local", entry, { env: sb.env });
    vaultSetSubmit("rw", "confirm", { env: sb.env });
    const [args, env] = [[bin, "--identity", "rw", "--headless"], sb.env as Record<string, string>];
    const trace = join(sb.home, "releases");
    const expectPaced = (path: string) => {
      const times: number[] = JSON.parse(readFileSync(trace, "utf8"))[path];
      expect(times).toHaveLength(2);
      expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(3000);
    };
    env.TURNO_TEST_RELEASES = trace;
    args.unshift("--import", new URL("./helpers/trace-releases.mjs", import.meta.url).href);
    const transport = new StdioClientTransport({ command: process.execPath, args, env, cwd: sb.home });
    const client = new Client({ name: "route-rewrite-chrome", version: "0.0.0" });
    onTestFinished(async () => {
      await client.close();
      await stopSandboxProcesses(sb.home);
      await new Promise((resolve) => server.close(resolve));
      sb.cleanup();
    });
    await client.connect(transport);
    const call = async (name: string, a: Record<string, unknown> = {}, _meta?: Record<string, string>) => {
      const res = await client.callTool({ name, arguments: a, ...(_meta ? { _meta } : {}) }, undefined, {
        timeout: 120_000,
      });
      return `${res.isError ? "error: " : ""}${(res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n")}`;
    };
    const rewrite = (pattern: string, url?: string, more = {}) =>
      call("browser_route_rewrite", { pattern, request: { url, ...more } });

    expect(await rewrite(`${base}/api/*`, "http://localhost/api/b")).toMatch(/another site .*Nothing was added/);
    expect(await rewrite("**/api/*", base.replace("//", "//u:p@"))).toMatch(/no user name or password/);
    expect(await rewrite("**/api/*", "http://exa mple.com/x")).toMatch(/must be an http\(s\) address/);
    const refusals: [Record<string, string>, RegExp][] = [
      [{ Cookie: "a=1" }, /never sets or removes Cookie/],
      [{ "x-rw": "a\r\nCookie: z=1" }, /a value holds a line break/],
      [{ "X-Dup": "a", "x-dup": "b" }, /names a header twice/],
      ...["Cookie ", " cookie", "cookie:", "Authorization\t", "x-bad name"].map(
        (h): [Record<string, string>, RegExp] => [{ [h]: "a" }, /not a header/],
      ),
    ];
    for (const [headers, why] of refusals) expect(await rewrite("**/api/*", undefined, { headers })).toMatch(why);
    const more = { headers: { "x-rw": "yes" }, body: [{ find: "x=1", with: "x=2" }] };
    expect(await rewrite("**/api/a", `${base}/api/b`, more)).not.toMatch(/^error/);
    for (const _ of [1, 2]) await call("browser_navigate", { url: `${base}/send` });
    await expect.poll(() => seen.map((s) => s.path), { timeout: 15_000 }).toEqual(["/api/b", "/api/b"]);
    expectPaced("/api/b");
    expect(seen.map((s) => s.sent)).toEqual(["yes x=2", "yes x=2"]);
    // A request that carries a vault value goes on unchanged; a binary body is never edited.
    // A second navigation can cancel the first document's paced fetch before it reaches the server.
    await call("browser_navigate", { url: `${base}/carry` });
    await expect.poll(() => seen.length, { timeout: 15_000 }).toBe(3);
    await call("browser_navigate", { url: `${base}/bin` });
    await expect
      .poll(() => seen.slice(2).map((s) => [s.path, s.sent]), { timeout: 15_000 })
      .toEqual([
        ["/api/a", "no rw@example.com"],
        ["/api/b", `yes ${Buffer.from([255, 0, 128, 254, 65, 195]).toString("latin1")}`],
      ]);
    await call("browser_navigate", { url: `${base}/login` });
    expect(await call("browser_login", { site: "local" })).toMatch(/while a route .* is active \(\*\*\/api\/a\)/);
    expect(await call("browser_route_list")).toMatch(
      /No active routes of browser_route\nRewrites .*\n\*\*\/api\/a: url -> .*\/api\/b, headers x-rw, body; 3 rewritten, 1 unchanged \(a vault value\), 1 with its body as it was/,
    );
    expect(await call("browser_unroute", { pattern: "**/api/a" })).toMatch(
      /Removed 1 rule\(s\) of browser_route_rewrite/,
    );
    expect(await call("browser_route_list")).not.toMatch(/Rewrites/);
    await call("browser_navigate", { url: `${base}/send` });
    await expect.poll(() => seen.at(4)?.sent, { timeout: 15_000 }).toBe("no x=1");
    await call("browser_navigate", { url: `${other}/login` });
    expect(await call("browser_login", { site: "local" })).not.toMatch(/^error/);
    const filled = await rewrite(`${other}/api/login`, `${other}/api/b`);
    expect(filled).toMatch(/browser_route_rewrite adds no rule for .*a value from the vault .*Nothing was added/);
    expect(filled).not.toMatch(/route without a body/);
    // A session's rules end with it: on shared tabs they would go on rewriting the others' requests.
    const A = { [SESSION_META_KEY]: "aaaaaaaa-1111-4111-8111-111111111111" };
    await call("browser_navigate", { url: `${base}/blank` });
    const toD = { pattern: `${base}/x/c`, request: { url: `${base}/x/d` } };
    expect(await call("browser_route_rewrite", toD, A)).not.toMatch(/^error/);
    await client.notification({ method: SESSION_ENDED_METHOD, params: { session: A[SESSION_META_KEY] } } as never);
    // Finish each probe before starting another or installing the next rule.
    const last = async () => {
      const index = seen.length;
      await call("browser_navigate", { url: `${base}/sendc` });
      await expect.poll(() => seen[index], { timeout: 15_000 }).toBeDefined();
      return seen[index]!.path;
    };
    await expect.poll(last, { timeout: 30_000 }).toBe("/x/c");
    // A rule's new URL pays its own budgets too: /x/c has none, /x/e one per 3s.
    expect(await rewrite(`${base}/x/c`, `${base}/x/e`)).not.toMatch(/^error/);
    const n = seen.length;
    for (const _ of [1, 2]) await call("browser_navigate", { url: `${base}/sendc` });
    await expect.poll(() => seen.slice(n).map((s) => s.path), { timeout: 15_000 }).toEqual(["/x/e", "/x/e"]);
    expectPaced("/x/e");
    // Two rules in a row (the rule added last runs first): /x/p/3 does not pay again the /x/p/* budget /x/p/1 paid.
    for (const [from, to] of [
      ["r/2", "p/3"],
      ["p/1", "r/2"],
    ])
      expect(await rewrite(`${base}/x/${from}`, `${base}/x/${to}`)).not.toMatch(/^error/);
    const sent = Date.now();
    await call("browser_navigate", { url: `${base}/sendp` });
    await expect.poll(() => seen.find((s) => s.path === "/x/p/3")?.at, { timeout: 15_000 }).toBeDefined();
    expect(seen.find((s) => s.path === "/x/p/3")!.at - sent).toBeLessThan(2_000);
    // Images are not paced, sent to a URL with a budget or not.
    expect(await rewrite(`${base}/y/*`, `${base}/x/img`)).not.toMatch(/^error/);
    await call("browser_navigate", { url: `${base}/imgs` });
    const imgs = () => seen.filter((s) => s.path === "/x/img").map((s) => s.at);
    await expect.poll(() => imgs().length, { timeout: 15_000 }).toBe(2);
    expect(Math.abs(imgs()[1]! - imgs()[0]!)).toBeLessThan(2_000);
    // A URL a request only passes through between rules never goes out: its budget (/x/m/*) is not paid.
    for (const [from, to] of [
      ["m/1", "q/1"],
      ["n/1", "m/1"],
    ]) {
      expect(await rewrite(`${base}/x/${from}`, `${base}/x/${to}`)).not.toMatch(/^error/);
      if (from === "m/1")
        expect(await call("browser_route", { pattern: `${base}/x/m/1`, headers: ["x-rw: intermediate"] })).not.toMatch(
          /^error/,
        );
    }
    const told: string[] = [];
    for (const _ of [1, 2]) told.push(await call("browser_navigate", { url: `${base}/sendn` }));
    const qs = () => seen.filter((s) => s.path === "/x/q/1").map((s) => s.at);
    await expect.poll(() => qs().length, { timeout: 15_000 }).toBe(2);
    told.push(await call("browser_navigate", { url: `${base}/blank` }));
    expect([qs()[1]! - qs()[0]! < 2_000, told.join("\n").includes("/x/m/")]).toEqual([true, false]);
    // A headers-only route falls through to the next rule. The final URL pays and keeps the header.
    expect(await rewrite(`${base}/x/g/1`, `${base}/x/g/2`)).not.toMatch(/^error/);
    expect(await call("browser_route", { pattern: `${base}/x/g/1`, headers: ["x-rw: route"] })).not.toMatch(/^error/);
    expect(await rewrite(`${base}/x/s/1`, `${base}/x/g/1`)).not.toMatch(/^error/);
    for (const _ of [1, 2]) await call("browser_navigate", { url: `${base}/sends` });
    const gs = () => seen.filter((s) => s.path === "/x/g/2");
    await expect.poll(() => gs().map((s) => s.sent), { timeout: 15_000 }).toEqual(["route ", "route "]);
    expectPaced("/x/g/2");
    // Last, as the gate cannot save its times after it: a charge that fails stops the request, and says why.
    for (const [from, to] of [
      ["k/1", "f/1"],
      ["t/1", "k/1"],
    ])
      expect(await rewrite(`${base}/x/${from}`, `${base}/x/${to}`)).not.toMatch(/^error/);
    const saved = join(identityStateDir("rw", sb.env), "pace.json");
    rmSync(saved, { recursive: true, force: true });
    mkdirSync(join(saved, "taken"), { recursive: true });
    const said = [await call("browser_navigate", { url: `${base}/sendt` })];
    const state = async () => {
      said.push(await call("browser_navigate", { url: `${base}/blank` }));
      return [/PACE_ERROR: /.test(said.join("\n")), seen.filter((s) => /^\/x\/[kf]\//.test(s.path)).map((s) => s.path)];
    };
    await expect.poll(state, { timeout: 15_000 }).toEqual([true, []]);
  }, 120_000);
});
