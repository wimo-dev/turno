#!/usr/bin/env node
// How long the wait after a click takes on pages that never look still, against the fixed wait.
//
//   pnpm build && node bench/browser/wait-ceiling.mjs --before ../turno-612479e/packages/browser/dist/bin/mcp.js
//   node bench/browser/wait-ceiling.mjs --before <bin> --runs 3 --out results.json
//
// For each build (--before first, then this one) it starts turno-browser-mcp on a throwaway
// identity in a throwaway HOME (headless) and clicks `#go` on eight local pages, --runs times
// each, timing the whole browser_click call:
//
//   busy-noreq   the button sends no request; a script changes the page's text every frame
//   busy-req     the button sends one quick fetch; the text changes every frame
//   busy-late    the button sends a fetch answered after 600 ms, then sets the title; the text
//                changes every frame
//   spin-timer   the button turns a text spinner every frame and replaces it with the answer
//                300 ms later, with no request
//   spin-fetch   the button turns the spinner, sends one quick fetch and replaces the spinner
//                200 ms after the answer
//   calm-req     the button sends one quick fetch and writes its answer once
//   busy-nav     a link to a page whose text changes every frame
//   calm-nav     a link to a page that does not change
//
// For busy-late, spin-timer and spin-fetch it also counts the runs whose result shows the answer
// (the title "answered"): a wait that ends before the answer is fast and wrong.
//
// The fixed wait (612479e, the commit before e2e3b8c) sleeps `settle` around the requests
// whatever the page does. The adaptive wait ends once the page is still for two frames; on a
// page that never is, 0.11.0 to 0.13.0 ran to the ceiling (up to 6 s, 11 s after a navigation),
// later versions stop where Playwright's wait would.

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
const SPINNER = `<p id="s">Ready</p><script>
  let turning = false;
  let turns = 0;
  function spin() {
    turning = true;
    (function f() { if (!turning) return; document.getElementById("s").textContent = "|/-\\\\"[turns++ % 4]; requestAnimationFrame(f); })();
  }
  function done() { turning = false; document.getElementById("s").textContent = "Done"; document.title = "answered"; }
</script>`;
const page = (body) => `<!doctype html><meta charset="utf-8"><title>Page</title><body>${body}</body>`;
const PAGES = {
  "/blank": page(""),
  "/busy-noreq": page(`<button id="go" onclick="document.title = 'clicked'">Go</button>${BUSY}`),
  "/busy-req": page(`<button id="go" onclick="fetch('/api')">Go</button>${BUSY}`),
  "/busy-late": page(
    `<button id="go" onclick="fetch('/api/late').then(() => { document.title = 'answered'; })">Go</button>${BUSY}`,
  ),
  "/spin-timer": page(`<button id="go" onclick="spin(); setTimeout(done, 300)">Go</button>${SPINNER}`),
  "/spin-fetch": page(
    `<button id="go" onclick="spin(); fetch('/api').then(() => setTimeout(done, 200))">Go</button>${SPINNER}`,
  ),
  "/calm-req": page(
    `<button id="go" onclick="fetch('/api').then(() => { document.getElementById('o').textContent = 'done'; })">Go</button><p id="o"></p>`,
  ),
  "/busy-nav": page(`<a id="go" href="/busy-target">Go</a>`),
  "/busy-target": page(BUSY),
  "/calm-nav": page(`<a id="go" href="/calm-target">Go</a>`),
  "/calm-target": page("<p>Done</p>"),
};
const CASES = ["busy-noreq", "busy-req", "busy-late", "spin-timer", "spin-fetch", "calm-req", "busy-nav", "calm-nav"];
/** Cases whose result must show the answer. */
const ANSWERED = new Set(["busy-late", "spin-timer", "spin-fetch"]);

async function startSite() {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/late") {
      res.setHeader("content-type", "application/json");
      setTimeout(() => res.end("{}"), 600);
      return;
    }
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
      let answered = 0;
      for (let i = 0; i < RUNS; i++) {
        await server.client.callTool({ name: "browser_navigate", arguments: { url: `${site.url}/${c}` } });
        const t0 = performance.now();
        const res = await server.client.callTool({ name: "browser_click", arguments: { target: "#go" } }, undefined, {
          timeout: 60_000,
        });
        if (res.isError) throw new Error(`${name}: ${c}: browser_click failed: ${textOf(res).split("\n")[0]}`);
        ms.push(Math.round(performance.now() - t0));
        if (textOf(res).includes("- Page Title: answered")) answered++;
      }
      cases[c] = { medianMs: Math.round(median(ms)), runsMs: ms, ...(ANSWERED.has(c) ? { answered } : {}) };
      const shown = ANSWERED.has(c) ? `, answer shown ${answered}/${RUNS}` : "";
      process.stderr.write(`wait-ceiling: ${name} ${c} ${ms.join(", ")} ms${shown}\n`);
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
const cell = (r, c) => `${r.cases[c].medianMs} ms${ANSWERED.has(c) ? ` (answer ${r.cases[c].answered}/${RUNS})` : ""}`;
for (const c of CASES) console.log([c, ...results.map((r) => cell(r, c))].join("\t"));
