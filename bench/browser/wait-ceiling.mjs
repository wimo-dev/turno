#!/usr/bin/env node
// How long the wait after a click takes on pages that never look still, against the fixed wait.
//
//   pnpm build && node bench/browser/wait-ceiling.mjs --before ../turno-612479e/packages/browser/dist/bin/mcp.js
//   node bench/browser/wait-ceiling.mjs --before <bin> --runs 3 --out results.json
//
// For each build (--before first, then this one) it starts turno-browser-mcp on a throwaway
// identity in a throwaway HOME (headless) and clicks `#go` on five local pages, --runs times
// each, timing the whole browser_click call:
//
//   busy-noreq   the button sends no request; a script changes the page's text every frame
//   busy-req     the button sends one quick fetch; the text changes every frame
//   calm-req     the button sends one quick fetch and writes its answer once
//   busy-nav     a link to a page whose text changes every frame
//   calm-nav     a link to a page that does not change
//
// The adaptive wait ends once the page is still for two frames, so on the busy pages it runs to
// its ceiling; the fixed wait (612479e, the commit before e2e3b8c) sleeps `settle` around the
// requests whatever the page does.

import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { runInfo } from "./lib/run-info.mjs";
import { DEFAULT_BIN, startServer, warmUp } from "./lib/server.mjs";
import { median } from "./lib/stats.mjs";

const { values } = parseArgs({
  options: {
    before: { type: "string" },
    runs: { type: "string", default: "3" },
    out: { type: "string" },
  },
});
const RUNS = Number(values.runs);
if (!Number.isInteger(RUNS) || RUNS < 1) {
  process.stderr.write("wait-ceiling: --runs takes a whole number from 1\n");
  process.exit(2);
}

const BUSY = `<p id="t">0</p><script>let n = 0; (function f() { document.getElementById("t").textContent = String(++n); requestAnimationFrame(f); })();</script>`;
const page = (body) => `<!doctype html><meta charset="utf-8"><title>Page</title><body>${body}</body>`;
const PAGES = {
  "/blank": page(""),
  "/busy-noreq": page(`<button id="go" onclick="document.title = 'clicked'">Go</button>${BUSY}`),
  "/busy-req": page(`<button id="go" onclick="fetch('/api')">Go</button>${BUSY}`),
  "/calm-req": page(
    `<button id="go" onclick="fetch('/api').then(() => { document.getElementById('o').textContent = 'done'; })">Go</button><p id="o"></p>`,
  ),
  "/busy-nav": page(`<a id="go" href="/busy-target">Go</a>`),
  "/busy-target": page(BUSY),
  "/calm-nav": page(`<a id="go" href="/calm-target">Go</a>`),
  "/calm-target": page("<p>Done</p>"),
};
const CASES = ["busy-noreq", "busy-req", "calm-req", "busy-nav", "calm-nav"];

async function startSite() {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api") {
      res.setHeader("content-type", "application/json");
      res.end("{}");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (!PAGES[path]) res.statusCode = 404;
    res.end(PAGES[path] ?? page("Not found"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const textOf = (res) => (res?.content ?? []).map((c) => c.text ?? "").join("\n");

async function measure(name, bin, site) {
  const server = await startServer({ name, bin });
  try {
    const { browser } = await warmUp(server.client, `${site.url}/blank`);
    const cases = {};
    for (const c of CASES) {
      const ms = [];
      for (let i = 0; i < RUNS; i++) {
        await server.client.callTool({ name: "browser_navigate", arguments: { url: `${site.url}/${c}` } });
        const t0 = performance.now();
        const res = await server.client.callTool({ name: "browser_click", arguments: { target: "#go" } }, undefined, {
          timeout: 60_000,
        });
        if (res.isError) throw new Error(`${name}: ${c}: browser_click failed: ${textOf(res).split("\n")[0]}`);
        ms.push(Math.round(performance.now() - t0));
      }
      cases[c] = { medianMs: Math.round(median(ms)), runsMs: ms };
      process.stderr.write(`wait-ceiling: ${name} ${c} ${ms.join(", ")} ms\n`);
    }
    return { name, browser, cases };
  } finally {
    await server.stop();
  }
}

const bins = { ...(values.before ? { before: resolve(values.before) } : {}), "this build": DEFAULT_BIN };
const info = runInfo({ bins });
const site = await startSite();
const results = [];
try {
  for (const [name, bin] of Object.entries(bins)) results.push(await measure(name, bin, site));
} finally {
  await site.close();
}

const report = {
  version: 1,
  kind: "turno-browser-wait-ceiling",
  ...info,
  finishedAt: new Date().toISOString(),
  headless: true,
  runs: RUNS,
  results,
};
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
console.log(["case", ...results.map((r) => r.name)].join("\t"));
for (const c of CASES) console.log([c, ...results.map((r) => `${r.cases[c].medianMs} ms`)].join("\t"));
