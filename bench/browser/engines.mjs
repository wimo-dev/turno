#!/usr/bin/env node
// Read mode against headless Chrome: memory and time to open and read the same pages.
//
//   pnpm build && pnpm bench:engines                       # 5 runs per engine
//   TURNO_LIGHTPANDA_PATH=/abs/path/lightpanda pnpm bench:engines --runs 5 --json --out results.json
//
// Each run starts the built turno-browser-mcp on a throwaway identity in a throwaway HOME:
// headless Chrome, or read mode on Lightpanda (`--engine lightpanda`). Runs alternate between
// the engines. Chrome's identity has `record.screenshots` off: by default it saves a screenshot
// after each action, browser_navigate included, and read mode takes none, so the times compare
// like for like. A run opens three local pages from a fixture server, each --repeat times (5 by
// default), with browser_navigate then browser_snapshot, and records:
//
//   first      the first browser_navigate, browser start included
//   per page   open and snapshot (navigate plus snapshot), the median of the repeats after the
//              first open of the run
//   memory     resident memory (RSS sum) of the browser's processes after the three pages, and
//              its peak during the run (sampled every 200 ms); the server's Node process is left
//              out. On macOS also the total footprint of the same processes.
//
// The pages: an article (40 paragraphs), a list of 2,000 links, and a page that builds 500 table
// rows with a script. Lightpanda is found as read mode finds it (TURNO_LIGHTPANDA_PATH or PATH);
// without it the run says so and measures Chrome only.

import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runInfo } from "./lib/run-info.mjs";
import { DEFAULT_BIN, onInterrupt, runProcesses, startServer } from "./lib/server.mjs";
import { median } from "./lib/stats.mjs";

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "5" },
    repeat: { type: "string", default: "5" },
    json: { type: "boolean", default: false },
    out: { type: "string" },
  },
});
const RUNS = Number(values.runs);
const REPEAT = Number(values.repeat);
if (!Number.isInteger(RUNS) || RUNS < 1 || !Number.isInteger(REPEAT) || REPEAT < 2) {
  process.stderr.write("engines: --runs takes a whole number from 1 and --repeat from 2\n");
  process.exit(2);
}
const log = (msg) => process.stderr.write(`${msg}\n`);
/** identity.json keys of the Chrome runs: no screenshot after each action, as in read mode. */
const CHROME_IDENTITY = { record: { screenshots: false } };

const html = (title, body) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><body>${body}</body></html>`;
const PAGES = {
  "/article": () =>
    html(
      "Article",
      `<article><h1>The new bridge</h1>${Array.from(
        { length: 40 },
        (_, i) =>
          `<p>Paragraph ${i + 1}. The committee met on Tuesday to review the plan for the new bridge, the budget for the next three years and the schedule of public hearings.</p>`,
      ).join("")}</article>`,
    ),
  "/links": () =>
    html(
      "Links",
      `<ul>${Array.from({ length: 2000 }, (_, i) => `<li><a href="/item/${i}">Item ${i}</a></li>`).join("")}</ul>`,
    ),
  "/rows": () =>
    html(
      "Rows",
      `<table><tbody id="b"></tbody></table><script>
const b = document.getElementById("b");
for (let i = 0; i < 500; i++) { const tr = document.createElement("tr"); tr.innerHTML = "<td>Row " + i + "</td><td>" + (i * 37) % 101 + "</td>"; b.append(tr); }
</script>`,
    ),
};

async function startSite() {
  const server = createServer((req, res) => {
    const page = PAGES[new URL(req.url ?? "/", "http://x").pathname];
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (!page) res.statusCode = 404;
    res.end(page ? page() : html("Not found", "<p>Not found</p>"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function ps() {
  return new Promise((resolveOut) => {
    execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,rss=,command="], { maxBuffer: 64 * 1024 * 1024 }, (err, out) =>
      resolveOut(err ? "" : out),
    );
  });
}

const isBrowser = (command) =>
  /Chrome|Chromium|chrome-headless-shell|lightpanda/i.test(command) && !/mcp\.js/.test(command);

async function browserProcs(server) {
  return runProcesses(await ps(), server.pid, server.home).filter((p) => isBrowser(p.command));
}

function footprintMB(procs, scratch) {
  if (process.platform !== "darwin" || !procs.length) return undefined;
  const file = join(scratch, "footprint.json");
  try {
    execFileSync(
      "footprint",
      ["--noCategories", "-f", "bytes", "-j", file, ...procs.flatMap((p) => ["-p", String(p.pid)])],
      { stdio: "ignore", timeout: 60_000 },
    );
    return Math.round(JSON.parse(readFileSync(file, "utf8"))["total footprint"] / 1024 ** 2);
  } catch {
    return undefined;
  }
}

const textOf = (res) => (res?.content ?? []).map((c) => c.text ?? "").join("\n");

async function runOnce(engine, site, scratch) {
  const server = await startServer(
    engine === "lightpanda"
      ? { name: engine, args: ["--engine", "lightpanda"] }
      : { name: engine, identity: CHROME_IDENTITY },
  );
  let peakKiB = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const kib = (await browserProcs(server)).reduce((n, p) => n + p.rssKiB, 0);
      if (kib > peakKiB) peakKiB = kib;
      await new Promise((r) => setTimeout(r, 200));
    }
  })();
  try {
    const call = async (tool, args) => {
      const t0 = performance.now();
      const res = await server.client.callTool({ name: tool, arguments: args }, undefined, { timeout: 90_000 });
      if (res.isError) throw new Error(`${engine}: ${tool} failed: ${textOf(res).split("\n")[0]}`);
      return { ms: performance.now() - t0, text: textOf(res) };
    };
    const first = await call("browser_navigate", { url: `${site.url}/article` });
    const userAgent = (await call("browser_evaluate", { function: "() => navigator.userAgent" })).text.match(
      /"([^"]*\/[^"]*)"/,
    )?.[1];
    const pages = {};
    for (const path of Object.keys(PAGES)) {
      const times = [];
      for (let i = 0; i < REPEAT; i++) {
        const nav = await call("browser_navigate", { url: site.url + path });
        const snap = await call("browser_snapshot", {});
        times.push(nav.ms + snap.ms);
      }
      // The first open of each page in a run warms what the others reuse; it is left out.
      pages[path.slice(1)] = { medianMs: Math.round(median(times.slice(1))), runsMs: times.map(Math.round) };
    }
    const procs = await browserProcs(server);
    const memory = {
      processes: procs.length,
      rssMB: Math.round(procs.reduce((n, p) => n + p.rssKiB, 0) / 1024),
      footprintMB: footprintMB(procs, scratch),
    };
    sampling = false;
    await sampler;
    return {
      firstMs: Math.round(first.ms),
      userAgent,
      pages,
      memory: { ...memory, peakRssMB: Math.round(peakKiB / 1024) },
    };
  } finally {
    sampling = false;
    await sampler;
    await server.stop();
  }
}

const lightpanda = await import(pathToFileURL(join(dirname(DEFAULT_BIN), "..", "engine-lightpanda.js")).href);
const found = lightpanda.findLightpanda(process.env);
let lightpandaVersion;
if (found) {
  try {
    lightpandaVersion = execFileSync(found.path, ["version"], { encoding: "utf8", timeout: 10_000 }).trim();
  } catch {
    lightpandaVersion = "unknown";
  }
} else log("engines: Lightpanda is not installed (TURNO_LIGHTPANDA_PATH or PATH); measuring Chrome only");
const engines = ["chrome", ...(found ? ["lightpanda"] : [])];

const info = runInfo({ bins: { "this build": DEFAULT_BIN } });
const scratch = mkdtempSync(join(tmpdir(), "turno-engines-"));
onInterrupt(() => rmSync(scratch, { recursive: true, force: true }));
const site = await startSite();
const runs = Object.fromEntries(engines.map((e) => [e, []]));
try {
  for (let r = 0; r < RUNS; r++)
    for (const engine of r % 2 ? [...engines].reverse() : engines) {
      log(`engines: run ${r + 1}/${RUNS}, ${engine}`);
      runs[engine].push(await runOnce(engine, site, scratch));
    }
} finally {
  await site.close();
  rmSync(scratch, { recursive: true, force: true });
}

const stat = (v) => ({ median: Math.round(median(v)), min: Math.min(...v), max: Math.max(...v) });
const summary = Object.fromEntries(
  engines.map((e) => {
    const list = runs[e];
    const fp = list.map((x) => x.memory.footprintMB).filter((v) => typeof v === "number");
    return [
      e,
      {
        userAgent: list[0]?.userAgent,
        firstMs: stat(list.map((x) => x.firstMs)),
        pages: Object.fromEntries(
          Object.keys(PAGES).map((p) => [p.slice(1), stat(list.map((x) => x.pages[p.slice(1)].medianMs))]),
        ),
        rssMB: stat(list.map((x) => x.memory.rssMB)),
        peakRssMB: stat(list.map((x) => x.memory.peakRssMB)),
        ...(fp.length ? { footprintMB: stat(fp) } : {}),
      },
    ];
  }),
);

const report = {
  version: 1,
  kind: "turno-browser-engines",
  ...info,
  finishedAt: new Date().toISOString(),
  headless: true,
  runs: RUNS,
  repeat: REPEAT,
  chromeIdentity: CHROME_IDENTITY,
  lightpanda: found ? { version: lightpandaVersion } : null,
  summary,
  raw: runs,
};
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  const fmt = (s) => (s ? `${s.median} (${s.min} to ${s.max})` : "-");
  console.log(`\nturno-browser ${info.builds["this build"].turnoBrowser}, ${RUNS} runs, median (min to max):\n`);
  const rows = [
    ["", ...engines],
    ["Memory after the pages, RSS MB", ...engines.map((e) => fmt(summary[e].rssMB))],
    ["Peak RSS MB", ...engines.map((e) => fmt(summary[e].peakRssMB))],
    ["Footprint MB", ...engines.map((e) => fmt(summary[e].footprintMB))],
    ["First call ms", ...engines.map((e) => fmt(summary[e].firstMs))],
    ...Object.keys(PAGES).map((p) => [
      `${p.slice(1)}: open and snapshot ms`,
      ...engines.map((e) => fmt(summary[e].pages[p.slice(1)])),
    ]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  console.log(
    rows
      .map((r) =>
        r
          .map((c, i) => String(c).padEnd(widths[i]))
          .join("  ")
          .trimEnd(),
      )
      .join("\n"),
  );
}
