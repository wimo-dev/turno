import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserSlot } from "../src/browser-slots.js";
import { identityStateDir } from "../src/ids.js";
import type { PaceSettings } from "../src/pace.js";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * An identity's pace on a real Google Chrome, through the built server, on a local site that counts what it
 * serves: `/reload` reloads every 300 ms, RELOADS times, `/later` goes on to `/once` once its `/release` is answered.
 */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
let sb: Sandbox;
let transport: StdioClientTransport | undefined;
let server: Server | undefined;
const served: string[] = [];
const releases: { end: (body: string) => void }[] = [];
const RELOADS = 8;
const LATER =
  "fetch('/release').then(() => { location.href = '/once'; return fetch('/after'); }).then(() => document.body.append('tried'))";
beforeEach(() => void (sb = sandbox()));
afterEach(async () => {
  await transport?.close().catch(() => {});
  await new Promise((r) => server?.close(r));
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function call(client: Client, name: string, args: Record<string, unknown> = {}, onprogress?: () => void) {
  const res = await client.callTool({ name, arguments: args }, undefined, { onprogress });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

/**
 * The server on `pace` (budgets on `127.0.0.1:*`, the site), with `pace.json` as `used` left it, its
 * browser launched by a call the 2 s call limit leaves alone (it counts a launch) unless not `launch`.
 */
async function start(pace: PaceSettings, used: Record<string, number[]> = {}, env = sb.env, launch = true) {
  served.length = 0;
  server = createServer((req, res) => {
    served.push(req.url ?? "");
    if (req.url === "/release") return void releases.push(res);
    res.setHeader("content-type", "text/html");
    res.setHeader("cache-control", "max-age=3600");
    const reload = served.filter((u) => u === "/reload").length < RELOADS;
    const next = { "/reload": reload && "setTimeout(() => location.reload(), 300)", "/later": LATER }[req.url ?? ""];
    res.end(`<title>site</title>${next ? `<script>${next}</script>` : ""}`);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  writeIdentitySettings("site", { pace }, sb.env);
  mkdirSync(identityStateDir("site", sb.env), { recursive: true });
  writeFileSync(join(identityStateDir("site", sb.env), "pace.json"), JSON.stringify({ budgets: used }));
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "site", "--headless", "--timeout-navigation", "2000"],
    env: { TURNO_BROWSER_CALL_TIMEOUT: "2s", ...env } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  const client = new Client({ name: "pace-chrome", version: "0.0.0" });
  await client.connect(transport);
  const site = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  const go = (path: string, note?: () => void) => call(client, "browser_navigate", { url: `${site}${path}` }, note);
  if (launch) expect((await call(client, "browser_wait_for", { time: 0.1 })).error).toBe(false);
  return { site, go, client };
}

/** Lets the `/later` page go on to `/once`, until it fetched `/after`. */
async function release(from = served.length, soon = { timeout: 10_000, interval: 20 }) {
  await vi.waitUntil(() => releases.splice(0).map((res) => res.end("go")).length, soon);
  await vi.waitUntil(() => served.slice(from).includes("/after"), soon);
}
const timed = async <T>(go: () => Promise<T>, t0 = Date.now()) => [await go(), Date.now() - t0] as const;

describe.skipIf(reason)(`the pace in Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  it("holds browser_navigate before it navigates, its first too, and stops what goes past the longest hold", async (t) => {
    const budgets = [
      { match: "127.0.0.1:*/page", limit: 1, window: "20s" }, // Past a slow start: the gate reads pace.json only then.
      { match: "127.0.0.1:*/once", limit: 2, window: "1h" },
      { match: "127.0.0.1:*/api", limit: 1, window: "1h" },
    ];
    // The first call, with the budget used by an earlier server and the one browser allowed held by another
    // process for a moment (told of): several seconds of window remain, past the 2 s navigation timeout.
    const env = { ...sb.env, TURNO_BROWSER_MAX_BROWSERS: "1", TURNO_BROWSER_CALL_TIMEOUT: "20s" };
    const { site, go, client } = await start({ budgets }, { "127.0.0.1:*/page": [Date.now()] }, env, false);
    setTimeout(await browserSlot("other", env, () => {}), 1_000);
    let notes = 0;
    const [held, took] = await timed(() => go("/page", () => notes++));
    expect([held.error, took >= 3_000, notes > 0], held.text).toEqual([false, true, true]);
    expect(held.text).toContain(`### Pace\nheld a navigation to ${site}/page `);
    // A fragment is not requested: it counts once.
    expect([(await go("/once#top")).error, (await go("/once")).error]).toEqual([false, false]);
    const limit = `PACE_LIMIT: ${site}/once waits for budget 127.0.0.1:*/once allows 2 per 1h; its next slot is in`;
    expect(await go("/once")).toEqual({ error: true, text: expect.stringContaining(limit) });
    // The page's own navigation: in a call that acts, its error; in one that only waits (5 times: a wrong verdict
    // now and then fails), or between calls, told below the next. Again only if seen after the call (snapshot: during).
    const [told, owed] = [`### Pace\nstopped: ${limit}`, `Before this call: stopped: ${limit}`];
    const later = async (next: () => Promise<{ text: string; error: boolean }>, shows: string, times = 1) => {
      let [got, late, hits, tries] = [{ text: "", error: false }, false, 0, 0];
      while (hits < times && tries++ < times + 4) {
        releases.length = 0; // An earlier page's, left waiting, is no release of this one.
        expect((await go("/later")).text.includes(owed), `try ${tries}`).toBe(late);
        const hit = (got = await next()).text.includes(shows) && got.error === (shows === limit);
        late = !got.error && shows !== owed && !got.text.includes("PACE_LIMIT");
        expect(hit || late || (!got.error && shows === owed && got.text.includes(told)), `try ${tries}`).toBe(true);
        hits += Number(hit);
      }
      await t.annotate(`${JSON.stringify(shows.split(":")[0])}: ${tries} tries`);
      expect(hits, `${tries} tries, the last: ${got.text}`).toBe(times);
    };
    const script = "async () => { location.href = '/once'; await fetch('/after'); }";
    await later(() => call(client, "browser_evaluate", { function: script }), limit);
    const wait = () => call(client, "browser_wait_for", { text: "tried" });
    await later(async () => (await Promise.all([wait(), release()]))[0], told, 5);
    await later(() => release().then(() => call(client, "browser_snapshot")), owed);
    expect(served.filter((u) => u === "/once")).toHaveLength(2);
    // A script's burst past a budget: the call is an error that keeps what the script returned.
    const burst =
      "() => Promise.allSettled([1, 2, 3].map(() => fetch('/api'))).then((all) => all.map((r) => r.status))";
    const api = await call(client, "browser_evaluate", { function: burst });
    expect([api.error, api.text]).toEqual([true, expect.stringContaining(`PACE_LIMIT: ${site}/api waits for budget`)]);
    expect(api.text).toMatch(/\(1 more stopped as well\)[\s\S]*"fulfilled",\n  "rejected",\n  "rejected"/);
    // In JSON, one document: the error with the script's result in it.
    const asJson = await call(client, "browser_evaluate", { function: burst, _meta: { json: true } });
    expect(JSON.parse(asJson.text)).toMatchObject({ isError: true, error: expect.stringMatching(/PACE_LIMIT/) });
    expect(JSON.stringify(JSON.parse(asJson.text).result)).toMatch(/rejected/);
  }, 90_000);

  it("keeps the agent's gap to the calls that act, and masks the pace's URLs like the rest", async () => {
    const segment = randomBytes(24).toString("base64url");
    const budgets = [{ match: `127.0.0.1:*/tok/*`, limit: 1, window: "3s" }];
    const pageScripts = { ...sb.env, TURNO_BROWSER_PAGE_SCRIPTS: "on" };
    const { go, client } = await start({ budgets, default: { interval: "2s" } }, {}, pageScripts);
    const held = await go(`/tok/${segment}`).then(() => go(`/tok/${segment}`));
    expect([held.error, held.text.includes("### Pace"), held.text.includes(segment)]).toEqual([false, true, false]);
    // A navigation the agent's script starts is the agent's too.
    const next = "async () => { location.href = '/next'; await new Promise((r) => setTimeout(r, 2500)); }";
    const gap = (to: string) => new RegExp(`held a navigation to \\S+/${to} \\S+: at least 2s between the agent's`);
    expect((await call(client, "browser_evaluate", { function: next })).text).toMatch(gap("next"));
    expect((await go("/reload")).text).toMatch(gap("reload"));
    // The page loads itself again every 300 ms while calls only wait: none of it is the agent's.
    const waits: string[] = [];
    while (served.filter((u) => u === "/reload").length < RELOADS)
      waits.push((await call(client, "browser_wait_for", { time: 0.5 })).text);
    expect([waits.length > 0, waits.filter((t) => t.includes("between the agent's requests"))]).toEqual([true, []]);
    // The agent's code runs under the pace's tag (`pace-route.ts`), which what it reads leaves out:
    // its errors tell its places as with no pace, a batch's step's and a script's page code's too.
    const broken = { function: "() => null.x" };
    await go("/still");
    const broke = [
      await call(client, "browser_evaluate", broken),
      await call(client, "browser_evaluate_page", broken),
      await call(client, "browser_batch", { actions: [{ tool: "browser_evaluate", arguments: broken }] }),
      await call(client, "browser_run_code_unsafe", { code: "async (page) => page.evaluate(() => null.x)" }),
    ];
    for (const { text } of broke) expect(text).toMatch(/TypeError: [^\n]+\n\s+at eval \(<anonymous>:1:13\)/);
    const stack = await call(client, "browser_evaluate", { function: "() => new Error().stack" });
    expect(stack.text).toMatch(
      /Ran Playwright code\n```js\nawait page\.evaluate\('\(\) => new Error\(\)\.stack'\);\n```/,
    );
    // A result saved to a file leaves it out too.
    const saved = await call(client, "browser_evaluate", {
      function: "() => new Error().stack",
      filename: "stack.txt",
    });
    const file = readFileSync(join(sb.home, "stack.txt"), "utf-8");
    const tagged = /sourceURL|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
    expect([...broke, stack, saved].map((r) => r.text).filter((t) => tagged.test(t))).toEqual([]);
    expect([tagged.test(file), file.includes("<anonymous>")]).toEqual([false, true]);
    // Its requests are the agent's: the gap applies, to a batch's step and a script's page code too.
    const twice = "() => Promise.allSettled([fetch('/x'), fetch('/x')]).then((all) => all.map((r) => r.status))";
    const bursts = [
      await call(client, "browser_evaluate", { function: twice }),
      await call(client, "browser_batch", { actions: [{ tool: "browser_evaluate", arguments: { function: twice } }] }),
      await call(client, "browser_run_code_unsafe", { code: `async (page) => page.evaluate(${twice})` }),
    ];
    for (const { text } of bursts) expect(text).toMatch(/PACE_LIMIT: \S+\/x waits for at least 2s between the agent's/);
  }, 90_000);

  it("leaves the browser's HTTP cache on when nothing is paced", async () => {
    const { go } = await start({});
    for (const path of ["/cached", "/other", "/cached"]) await go(path);
    expect(served.filter((u) => u === "/cached")).toHaveLength(1);
  }, 60_000);
});
