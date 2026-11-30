#!/usr/bin/env node
// How much memory one identity's Chrome holds with the pages a session opens, with turno's
// defaults, the low-resource preset, and the Chrome flags that were tried and left out.
//
//   pnpm build && pnpm bench:memory                        # every setting, 5 runs each
//   pnpm bench:memory --settings defaults,low --runs 3     # some settings, fewer runs
//   pnpm bench:memory --json --out results.json
//   pnpm bench:memory --list                               # the settings
//
// Each run starts the built turno-browser-mcp on a throwaway identity in a throwaway HOME
// (headless unless --headed), opens five local pages the way an agent does (the first with
// browser_navigate, the others with browser_tabs new), waits --settle seconds (10 by default)
// and reads the memory of Chrome's processes. A setting with a later reading waits on in the
// same session, without a call, and reads it again: that is when the tab governor has parked a
// tab. The five pages, from a fixture server on 127.0.0.1 (frames from *.localhost names, which
// Chrome resolves to this machine and treats as other sites, so each gets its own renderer):
//
//   news       an article with 12 decoded images and an animated ad frame from another site
//   dashboard  a table of 3,000 rows by 8 columns built by a script
//   mail       a list of 200 messages and three frames from three other sites
//   canvas     a canvas animation running on requestAnimationFrame
//   docs       a long documentation page (300 sections with code blocks)
//
// Memory is read two ways for every process whose command line is Chrome's (the server's own
// Node process is left out): the sum of resident memory (RSS from ps, which counts a page shared
// by two processes twice), and on macOS the total footprint `footprint` reports for the group
// (dirty and compressed memory, shared memory once: what the machine is charged). Settings run
// interleaved, one run of each per round, so a machine that gets busier weighs on all of them.
// Flags that turno does not set go through a Playwright MCP config file of the run's own
// (`--config`, `browser.launchOptions.args`); a `--disable-features` switch repeats turno's list,
// since Chrome reads only the last one.

import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runInfo } from "./lib/run-info.mjs";
import { DEFAULT_BIN, onInterrupt, runProcesses, startServer, warmUp } from "./lib/server.mjs";
import { median } from "./lib/stats.mjs";

const { values } = parseArgs({
  options: {
    settings: { type: "string" },
    runs: { type: "string", default: "5" },
    settle: { type: "string", default: "10" },
    headed: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    out: { type: "string" },
    list: { type: "boolean", default: false },
  },
});

const log = (msg) => process.stderr.write(`${msg}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { storagePartitioningArgs } = await import(
  pathToFileURL(join(dirname(DEFAULT_BIN), "..", "chrome-features.js")).href
);
/** turno's own `--disable-features` list (with the preset's when `low`), plus `extra`. */
const disableFeatures = (extra, low = false) =>
  `${storagePartitioningArgs(low ? ["BackForwardCache"] : []).args[0]},${extra.join(",")}`;

const LOW = ["--resources", "low"];
const NORMAL = ["--resources", "normal"];

/**
 * The settings. `args` are turno-browser-mcp flags, `chrome` extra Chrome switches, `later` a
 * second reading this many ms after the first. `--resources normal` pins the defaults: `auto`
 * would turn the preset on at launch while macOS reports memory pressure.
 */
const SETTINGS = [
  { name: "defaults", description: "turno's defaults, five tabs open", args: NORMAL },
  {
    name: "parked",
    description: "defaults, then the four background tabs parked (--park-after 20s)",
    args: [...NORMAL, "--park-after", "20s"],
    later: 45_000,
  },
  {
    name: "parked-no-bfcache",
    description: "the same, with the back/forward cache off (the preset's feature, its tab limits off)",
    args: [...LOW, "--max-tabs", "8", "--park-after", "20s"],
    later: 45_000,
  },
  {
    name: "low",
    description: "--resources low: two tabs while the agent works, then the other one parked 2 minutes later",
    args: LOW,
    later: 150_000,
  },
  {
    name: "low-throttling",
    description: "--resources low and --background-throttling (two tabs)",
    args: [...LOW, "--background-throttling"],
  },
  {
    name: "low-low-end-device",
    description: "--resources low and Chrome's --enable-low-end-device-mode",
    args: LOW,
    chrome: ["--enable-low-end-device-mode"],
  },
  {
    name: "low-no-spare-renderer",
    description: "--resources low and Chrome's spare renderer off (SpareRendererForSitePerProcess)",
    args: LOW,
    chrome: [disableFeatures(["SpareRendererForSitePerProcess"], true)],
  },
  {
    name: "renderer-limit-2",
    description: "defaults and --renderer-process-limit=2 (five tabs)",
    args: NORMAL,
    chrome: ["--renderer-process-limit=2"],
  },
  {
    name: "process-per-site",
    description: "defaults and --process-per-site (five tabs)",
    args: NORMAL,
    chrome: ["--process-per-site"],
  },
  { name: "no-gpu", description: "defaults and --disable-gpu (five tabs)", args: NORMAL, chrome: ["--disable-gpu"] },
  {
    name: "no-site-isolation",
    description: "defaults and --disable-site-isolation-trials (five tabs; not an option, for scale)",
    args: NORMAL,
    chrome: ["--disable-site-isolation-trials"],
  },
];

if (values.list) {
  for (const s of SETTINGS) console.log(`  ${s.name.padEnd(22)} ${s.description}`);
  process.exit(0);
}

const picked = values.settings
  ? values.settings.split(",").map((n) => {
      const s = SETTINGS.find((x) => x.name === n);
      if (!s) {
        log(`memory: unknown setting ${n} (--list shows them)`);
        process.exit(2);
      }
      return s;
    })
  : SETTINGS;
const RUNS = Number(values.runs);
const SETTLE_MS = Number(values.settle) * 1000;
if (!Number.isInteger(RUNS) || RUNS < 1 || !(SETTLE_MS >= 0)) {
  log("memory: --runs takes a whole number from 1 and --settle seconds");
  process.exit(2);
}

// --- Fixture pages ---------------------------------------------------------------------------

/** A 24-bit BMP of w x h with a pattern of its own per seed: an image Chrome must decode. */
function bmp(w, h, seed) {
  const row = Math.ceil((w * 3) / 4) * 4;
  const buf = Buffer.alloc(54 + row * h);
  buf.write("BM", 0);
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = 54 + y * row + x * 3;
      buf[o] = (x * seed) & 255;
      buf[o + 1] = (y * 3 + seed * 40) & 255;
      buf[o + 2] = ((x ^ y) + seed * 17) & 255;
    }
  return buf;
}

const IMAGES = Array.from({ length: 13 }, (_, i) => bmp(640, 400, i + 1));
const lorem =
  "The committee met on Tuesday to review the plan for the new bridge, the budget for the next three years and the schedule of public hearings. ";
const html = (title, body) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><body>${body}</body></html>`;

function pages(port) {
  const other = (host, path) => `http://${host}.localhost:${port}${path}`;
  return {
    "/blank": () => html("Ready", "<p>Ready</p>"),
    "/news": () =>
      html(
        "City news",
        `<header><h1>City news</h1><nav><a href="#">Politics</a> <a href="#">Sports</a></nav></header><main>${Array.from(
          { length: 12 },
          (_, i) =>
            `<article><h2>Story ${i + 1}</h2><img src="/img/${i}.bmp" width="640" height="400" alt="Photo ${i + 1}"><p>${lorem.repeat(6)}</p></article>`,
        ).join(
          "",
        )}</main><aside><iframe src="${other("ads", "/ad")}" width="300" height="250" title="Ad"></iframe></aside>`,
      ),
    "/ad": () =>
      html(
        "Ad",
        `<style>@keyframes s{from{transform:rotate(0)}to{transform:rotate(360deg)}}img{animation:s 2s linear infinite}</style><img src="/img/12.bmp" width="280" height="175" alt="Ad">`,
      ),
    "/dashboard": () =>
      html(
        "Dashboard",
        `<h1>Orders</h1><table id="t"><thead><tr>${Array.from({ length: 8 }, (_, i) => `<th>Col ${i}</th>`).join("")}</tr></thead><tbody></tbody></table>
<script>
const b = document.querySelector("#t tbody");
for (let r = 0; r < 3000; r++) {
  const tr = document.createElement("tr");
  for (let c = 0; c < 8; c++) { const td = document.createElement("td"); td.textContent = "R" + r + "C" + c + " " + ((r * 31 + c * 7) % 997); tr.append(td); }
  b.append(tr);
}
</script>`,
      ),
    "/mail": () =>
      html(
        "Inbox",
        `<h1>Inbox</h1><ul>${Array.from(
          { length: 200 },
          (_, i) => `<li><b>Sender ${i}</b> Re: the plan for week ${i % 52}. ${lorem.slice(0, 80)}</li>`,
        ).join("")}</ul>${["chat", "calendar", "contacts"]
          .map((h) => `<iframe src="${other(h, "/widget")}" width="320" height="240" title="${h}"></iframe>`)
          .join("")}`,
      ),
    "/widget": () =>
      html(
        "Widget",
        `<ul id="l"></ul><script>const l=document.getElementById("l");for(let i=0;i<300;i++){const li=document.createElement("li");li.textContent="Item "+i;l.append(li);}</script>`,
      ),
    "/canvas": () =>
      html(
        "Canvas",
        `<canvas id="c" width="800" height="600"></canvas><script>
const c = document.getElementById("c").getContext("2d");
let t = 0;
function frame() {
  t++;
  c.fillStyle = "#fff"; c.fillRect(0, 0, 800, 600);
  for (let i = 0; i < 200; i++) { c.fillStyle = "hsl(" + ((i * 7 + t) % 360) + ",70%,50%)"; c.beginPath(); c.arc(400 + Math.cos(i + t / 30) * i * 1.5, 300 + Math.sin(i + t / 40) * i, 6, 0, 7); c.fill(); }
  requestAnimationFrame(frame);
}
frame();
</script>`,
      ),
    "/docs": () =>
      html(
        "Docs",
        `<nav>${Array.from({ length: 60 }, (_, i) => `<a href="#s${i}">Section ${i}</a>`).join(" ")}</nav><main>${Array.from(
          { length: 300 },
          (_, i) =>
            `<section id="s${i}"><h2>Section ${i}</h2><p>${lorem.repeat(2)}</p><pre><code>const value${i} = compute(${i}, { retries: 3 });\nconsole.log(value${i});</code></pre></section>`,
        ).join("")}</main>`,
      ),
  };
}

const PAGES = ["/news", "/dashboard", "/mail", "/canvas", "/docs"];

async function startSite() {
  let handlers;
  const handle = (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const img = /^\/img\/(\d+)\.bmp$/.exec(path);
    if (img && IMAGES[Number(img[1])]) {
      res.setHeader("content-type", "image/bmp");
      res.end(IMAGES[Number(img[1])]);
      return;
    }
    const page = handlers[path];
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    if (!page) res.statusCode = 404;
    res.end(page ? page() : html("Not found", "<p>Not found</p>"));
  };
  // *.localhost resolves to 127.0.0.1 or ::1, so the same port listens on both.
  const v4 = createServer(handle);
  await new Promise((r) => v4.listen(0, "127.0.0.1", r));
  const port = v4.address().port;
  const v6 = createServer(handle);
  await new Promise((r) => v6.once("error", r).listen(port, "::1", r));
  handlers = pages(port);
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => Promise.all([v4, v6].map((s) => new Promise((r) => s.close(r)))),
  };
}

// --- Reading memory --------------------------------------------------------------------------

function ps() {
  return new Promise((resolveOut) => {
    execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,rss=,command="], { maxBuffer: 64 * 1024 * 1024 }, (err, out) =>
      resolveOut(err ? "" : out),
    );
  });
}

const isChrome = (command) => /Chrome|Chromium|chrome-headless-shell/.test(command);

/** Chrome's processes of a run: their count, RSS sum and (macOS) total footprint, in MB. */
async function readMemory(server, scratch) {
  const procs = runProcesses(await ps(), server.pid, server.home).filter((p) => isChrome(p.command));
  const rssMB = Math.round(procs.reduce((n, p) => n + p.rssKiB, 0) / 1024);
  let footprintMB;
  if (process.platform === "darwin" && procs.length) {
    const file = join(scratch, "footprint.json");
    try {
      execFileSync(
        "footprint",
        ["--noCategories", "-f", "bytes", "-j", file, ...procs.flatMap((p) => ["-p", String(p.pid)])],
        { stdio: "ignore", timeout: 60_000 },
      );
      footprintMB = Math.round(JSON.parse(readFileSync(file, "utf8"))["total footprint"] / 1024 ** 2);
    } catch {
      footprintMB = undefined;
    }
  }
  const renderers = procs.filter((p) => /--type=renderer/.test(p.command)).length;
  return { processes: procs.length, renderers, rssMB, footprintMB };
}

/** The run's Chrome browser process (the one without --type=): its executable and command line. */
async function chromeMain(server) {
  const main = runProcesses(await ps(), server.pid, server.home).find(
    (p) => isChrome(p.command) && !/--type=/.test(p.command),
  );
  return { executable: main?.command.split(" --")[0], command: main?.command };
}

// --- One run ---------------------------------------------------------------------------------

const textOf = (res) => (res?.content ?? []).map((c) => c.text ?? "").join("\n");

async function runOnce(setting, site, scratch) {
  const args = [...setting.args];
  if (setting.chrome) {
    const file = join(scratch, `${setting.name}-config.json`);
    // Chrome's idle limit as turno writes it by default (15 minutes), plus the extra switches.
    writeFileSync(
      file,
      JSON.stringify({ timeouts: { idle: 900_000 }, browser: { launchOptions: { args: setting.chrome } } }),
    );
    args.push("--config", file);
  }
  const server = await startServer({ name: setting.name, args }, { headed: values.headed });
  try {
    const { browser } = await warmUp(server.client, `${site.url}/blank`);
    const call = async (tool, a) => {
      const res = await server.client.callTool({ name: tool, arguments: a }, undefined, { timeout: 90_000 });
      if (res.isError) throw new Error(`${setting.name}: ${tool} failed: ${textOf(res).split("\n")[0]}`);
    };
    for (const [i, path] of PAGES.entries()) {
      if (i === 0) await call("browser_navigate", { url: site.url + path });
      else await call("browser_tabs", { action: "new", url: site.url + path });
    }
    const { executable, command } = await chromeMain(server);
    const switchesSeen = (setting.chrome ?? []).every((s) => command?.includes(s));
    await sleep(SETTLE_MS);
    const working = await readMemory(server, scratch);
    let later;
    if (setting.later) {
      await sleep(setting.later);
      later = await readMemory(server, scratch);
    }
    return { browser, executable, switchesSeen, working, ...(later ? { later } : {}) };
  } finally {
    await server.stop();
  }
}

// --- Main ------------------------------------------------------------------------------------

const info = runInfo({ bins: { "this build": DEFAULT_BIN } });
const scratch = mkdtempSync(join(tmpdir(), "turno-memory-"));
onInterrupt(() => rmSync(scratch, { recursive: true, force: true }));
const site = await startSite();
const runs = Object.fromEntries(picked.map((s) => [s.name, []]));
try {
  for (let r = 0; r < RUNS; r++) {
    // Each round starts one setting later, so no setting always runs first.
    const order = picked.map((_, i) => picked[(i + r) % picked.length]);
    for (const setting of order) {
      log(`memory: round ${r + 1}/${RUNS}, ${setting.name}`);
      runs[setting.name].push(await runOnce(setting, site, scratch));
    }
  }
} finally {
  await site.close();
  rmSync(scratch, { recursive: true, force: true });
}

const summarize = (list, key) => {
  const pick = (f) => list.map((x) => x[key]?.[f]).filter((v) => typeof v === "number");
  const stat = (f) => {
    const v = pick(f);
    return v.length ? { median: median(v), min: Math.min(...v), max: Math.max(...v) } : undefined;
  };
  return {
    footprintMB: stat("footprintMB"),
    rssMB: stat("rssMB"),
    processes: stat("processes"),
    renderers: stat("renderers"),
  };
};

const report = {
  version: 1,
  kind: "turno-browser-memory",
  ...info,
  finishedAt: new Date().toISOString(),
  headless: !values.headed,
  runs: RUNS,
  settleSeconds: SETTLE_MS / 1000,
  pages: PAGES,
  browser: Object.values(runs).flat()[0]?.browser,
  executable: Object.values(runs).flat()[0]?.executable,
  settings: picked.map((s) => ({
    name: s.name,
    description: s.description,
    args: s.args,
    ...(s.chrome ? { chrome: s.chrome } : {}),
    ...(s.later ? { laterMs: s.later } : {}),
    working: summarize(runs[s.name], "working"),
    ...(s.later ? { later: summarize(runs[s.name], "later") } : {}),
    switchesSeen: runs[s.name].every((x) => x.switchesSeen),
    raw: runs[s.name].map(({ working, later }) => ({ working, ...(later ? { later } : {}) })),
  })),
};

if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  const fmt = (s) => (s ? `${s.median} (${s.min} to ${s.max})` : "-");
  console.log(
    `\nturno-browser ${info.builds["this build"].turnoBrowser}, ${report.browser}, ${report.headless ? "headless" : "headed"}, ${RUNS} runs, MB (median, min to max):\n`,
  );
  const table = [["SETTING", "READ", "FOOTPRINT", "RSS SUM", "PROCS", "RENDERERS"]];
  for (const s of report.settings)
    for (const [when, m] of [
      ["working", s.working],
      ["later", s.later],
    ])
      if (m) table.push([s.name, when, fmt(m.footprintMB), fmt(m.rssMB), fmt(m.processes), fmt(m.renderers)]);
  const widths = table[0].map((_, i) => Math.max(...table.map((r) => String(r[i]).length)));
  console.log(
    table
      .map((r) =>
        r
          .map((c, i) => String(c).padEnd(widths[i]))
          .join("  ")
          .trimEnd(),
      )
      .join("\n"),
  );
  const missing = report.settings.filter((s) => !s.switchesSeen).map((s) => s.name);
  if (missing.length) console.log(`\nChrome's command line did not show the switches of: ${missing.join(", ")}`);
}
