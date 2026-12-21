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
    // Cached for the cache's test only.
    res.setHeader("cache-control", req.url === "/cached" ? "max-age=3600" : "no-store");
    const reload = served.filter((u) => u === "/reload").length < RELOADS;
    const next = {
      "/reload": reload && "setTimeout(() => location.reload(), 300)",
      "/later": LATER,
      "/polls": "fetch('/release').then(() => setInterval(() => fetch('/after').catch(() => {}), 100))",
    }[req.url ?? ""];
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

  it("counts the request times another server saved after this one started, once its browser launches", async () => {
    const budget = { match: "127.0.0.1:*/page", limit: 1, window: "1h" };
    const { site, go } = await start({ budgets: [budget] }, {}, sb.env, false);
    // As a server that had the identity's browser until now leaves it.
    writeFileSync(
      join(identityStateDir("site", sb.env), "pace.json"),
      JSON.stringify({ budgets: { [budget.match]: [Date.now()] } }),
    );
    const first = await go("/page");
    expect([first.error, first.text]).toEqual([
      true,
      expect.stringContaining(`PACE_LIMIT: ${site}/page waits for budget`),
    ]);
    expect(served).not.toContain("/page");
  });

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

  it("holds a batch's navigation and back before they go, and tells a polling page's stops once", async () => {
    const budgets = [
      { match: "127.0.0.1:*/step", limit: 1, window: "8s" },
      { match: "127.0.0.1:*/after", limit: 1, window: "1h" },
    ];
    const { site, go, client } = await start({ budgets });
    await go("/step");
    // Held past the 2 s navigation timeout, which a hold in the route would reach: they wait before they go.
    // An 8 s window leaves 2 s and more after a loaded machine's slowest steps.
    const held = /held a navigation to \S+\/step [2-8]\.\ds/;
    const step = { tool: "browser_navigate", arguments: { url: `${site}/step` } };
    const batch = await call(client, "browser_batch", { actions: [step] });
    expect([batch.error, batch.text.includes("Timeout"), batch.text]).toEqual([
      false,
      false,
      expect.stringMatching(held),
    ]);
    await go("/other");
    const back = await call(client, "browser_navigate_back");
    expect([back.error, back.text.includes("Timeout"), back.text]).toEqual([false, false, expect.stringMatching(held)]);
    // Back within its document, a `#` or a pushState away: Chrome requests nothing, and it waits for nothing.
    for (const away of ["location.hash = 'a'", "history.pushState({}, '', '/spa')"]) {
      const before = served.length;
      await call(client, "browser_evaluate", { function: `() => { ${away}; }` });
      const [inPage, took] = await timed(() => call(client, "browser_navigate_back"));
      expect([inPage.error, inPage.text.includes("### Pace"), took < 2_000, served.length]).toEqual([
        false,
        false,
        true,
        before,
      ]);
    }
    // A tab browser_tabs opens on a URL waits before it goes too.
    const tab = await call(client, "browser_tabs", { action: "new", url: `${site}/step` });
    expect([tab.error, tab.text.includes("Timeout"), tab.text]).toEqual([false, false, expect.stringMatching(held)]);
    // A page that polls past its budget, while a call only waits: its stops are one line.
    await go("/polls");
    const waiting = call(client, "browser_wait_for", { time: 2 });
    await release();
    const { text } = await waiting;
    const once = expect.stringMatching(/stopped: PACE_LIMIT: \S+\/after waits for budget [^\n]+ \(\d+ more like it\)/);
    // One line, or two when the page polled before the call began ("Before this call: ").
    expect([(text.match(/stopped: /g)?.length ?? 0) <= 2, text]).toEqual([true, once]);
  }, 90_000);

  it("answers a browser_route with bad arguments at once while a dialog is up, without setting the route again", async () => {
    const { go, client } = await start({ default: { interval: "1s" } });
    await go("/");
    await call(client, "browser_evaluate", { function: "() => { setTimeout(() => alert('x'), 100); return 1; }" });
    const up = async () => /modal state/i.test((await call(client, "browser_snapshot")).text);
    await vi.waitUntil(up, { timeout: 10_000, interval: 50 });
    const [bad, ms] = await timed(() => call(client, "browser_route", { pattern: 123 }));
    expect([bad.error, bad.text]).toEqual([
      true,
      expect.stringContaining('Invalid arguments for tool "browser_route"'),
    ]);
    // The dialog's answer comes after about 1 s (the call watchdog); this one comes before.
    expect(ms).toBeLessThan(700);
  }, 60_000);

  it("leaves the browser's HTTP cache on when nothing is paced", async () => {
    const { go } = await start({});
    for (const path of ["/cached", "/other", "/cached"]) await go(path);
    expect(served.filter((u) => u === "/cached")).toHaveLength(1);
  }, 60_000);
});
