#!/usr/bin/env node
// What one step costs on the server side: how long each tool call takes and how much the model
// reads back, separate from the time a model spends deciding.
//
//   pnpm build && pnpm bench:steps              # the local fixture pages
//   pnpm bench:steps --public                   # also example.com, a Wikipedia article, a GitHub
//                                               # repository, BBC News, Hacker News, and typing into
//                                               # Wikipedia's search box
//   pnpm bench:steps --rounds 9 --levels off,light
//   pnpm bench:steps --json --out results.json
//
// Every part starts the built turno-browser-mcp on a throwaway identity in a throwaway HOME
// (headless), and Chrome starts before anything is timed. It measures:
//
//   tools      tools/list of the default configuration: how many tools, and the bytes and
//              estimated tokens of their definitions, which a client sends the model every turn
//   pages      per page: browser_navigate; browser_snapshot (median of 3), what the model gets
//              (compact, or a table of contents for a long page); browser_read with full: true,
//              the snapshot as upstream Playwright writes it; and browser_take_screenshot
//              (median of 2) with the image size
//   input      per humanize level, on the local fixture pages: browser_click on a button that only
//              changes the page (two buttons in turn, so the pointer travels between them; the
//              distance is in the report), browser_click on a button about 1,500 px below the
//              view, after a click at the top of a freshly loaded page, and browser_type of 14 and
//              of 60 characters into a text field (medians of --rounds calls). Explicit levels
//              apply on 127.0.0.1 too; `auto`, the default, resolves to no human-like input there
//   public type  with --public: browser_type of "browser automation" into Wikipedia's search
//              box under the default level, never submitted (median of 3)
//
// Tokens are bytes / 4, like the evaluation suite counts them. Public pages are third-party sites
// that see the visit, so they run only with --public; their content changes, so their numbers are
// a snapshot of a day. With --out the report starts with the command, the commit, the machine
// and its load average, and the start time.

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { startSite } from "./lib/fixtures.mjs";
import { runInfo } from "./lib/run-info.mjs";
import { DEFAULT_BIN, startServer, warmUp } from "./lib/server.mjs";
import { estimateTokens, median } from "./lib/stats.mjs";

const LEVELS = ["off", "light", "full", "auto"];

const { values } = parseArgs({
  options: {
    public: { type: "boolean", default: false },
    rounds: { type: "string", default: "5" },
    levels: { type: "string", default: LEVELS.join(",") },
    json: { type: "boolean", default: false },
    out: { type: "string" },
    bin: { type: "string" },
  },
});

const rounds = Number(values.rounds);
const levels = values.levels.split(",").filter(Boolean);
if (!Number.isInteger(rounds) || rounds < 1 || levels.some((l) => !LEVELS.includes(l))) {
  process.stderr.write(`steps: --rounds takes a whole number from 1 and --levels a list of ${LEVELS.join(", ")}\n`);
  process.exit(2);
}

const bin = values.bin ?? DEFAULT_BIN;
const withBin = (config) => (values.bin ? { ...config, bin: values.bin } : config);
const log = (msg) => process.stderr.write(`${msg}\n`);
const textOf = (res) => (res?.content ?? []).map((c) => c.text ?? "").join("\n");

/** Bytes of a result as the model reads them: text parts, and the base64 data of image parts. */
function resultBytes(res) {
  let n = 0;
  for (const c of res?.content ?? []) {
    if (typeof c.text === "string") n += Buffer.byteLength(c.text);
    else if (typeof c.data === "string") n += c.data.length;
  }
  return n;
}

/** Calls a tool and times it; a tool error throws, since every step here must work. */
async function timed(client, name, args = {}) {
  const t0 = performance.now();
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
  const ms = Math.round(performance.now() - t0);
  if (res.isError) throw new Error(`${name} failed: ${textOf(res).split("\n").slice(0, 3).join(" ")}`);
  return { ms, res, bytes: resultBytes(res), text: textOf(res) };
}

async function repeat(n, fn) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await fn(i));
  return out;
}

/** The ref of the first snapshot line this matches. */
function refOf(text, re) {
  for (const line of text.split("\n")) if (re.test(line)) return /\[ref=([a-z0-9]+)\]/.exec(line)?.[1];
  throw new Error(`no element matches ${re} in the snapshot`);
}

/** The refs of every snapshot line this matches, in page order. */
function refsOf(text, re) {
  const out = [];
  for (const line of text.split("\n")) {
    const ref = re.test(line) ? /\[ref=([a-z0-9]+)\]/.exec(line)?.[1] : undefined;
    if (ref) out.push(ref);
  }
  return out;
}

/** Runs a function in the page with browser_evaluate and returns the JSON value it returned. */
async function evaluate(client, fn) {
  const { text } = await timed(client, "browser_evaluate", { function: fn });
  const value = /### Result\n([\s\S]*?)(?:\n### |\n*$)/.exec(text)?.[1];
  if (value === undefined) throw new Error(`no result in: ${text.slice(0, 200)}`);
  return JSON.parse(value);
}

/** How far below the view the button of the below-the-view click is, at least. */
const BELOW_VIEW_PX = 1500;

/** Navigates, then returns the page's snapshot, for the refs of the elements to act on. */
async function open(client, url) {
  await timed(client, "browser_navigate", { url });
  return (await timed(client, "browser_snapshot")).text;
}

/** Width and height of a base64 PNG, from its header. */
function pngSize(b64) {
  const buf = Buffer.from(b64.slice(0, 64), "base64");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function pageList(site) {
  const local = [
    { id: "form", url: `${site.url}/form` },
    { id: "catalog", url: `${site.url}/catalog` },
    { id: "clicks", url: `${site.url}/clicks` },
  ];
  const pub = [
    { id: "example.com", url: "https://example.com/" },
    { id: "wikipedia-article", url: "https://en.wikipedia.org/wiki/Web_browser" },
    { id: "github-repo", url: "https://github.com/microsoft/playwright-mcp" },
    { id: "bbc-news", url: "https://www.bbc.com/news" },
    { id: "hacker-news", url: "https://news.ycombinator.com/" },
  ];
  return values.public ? [...local, ...pub] : local;
}

async function measureTools(client) {
  const t0 = performance.now();
  const { tools } = await client.listTools();
  const ms = Math.round(performance.now() - t0);
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  return { ms, count: tools.length, bytes, tokens: estimateTokens(bytes) };
}

async function measurePage(client, page) {
  const nav = await timed(client, "browser_navigate", { url: page.url });
  const snaps = await repeat(3, () => timed(client, "browser_snapshot"));
  const full = await timed(client, "browser_read", { full: true });
  const shots = await repeat(2, () => timed(client, "browser_take_screenshot"));
  const img = shots[0].res.content?.find((c) => c.type === "image");
  return {
    page: page.id,
    url: page.url,
    navigateMs: nav.ms,
    snapshotMs: median(snaps.map((s) => s.ms)),
    snapshotTokens: estimateTokens(snaps[0].bytes),
    tableOfContents: snaps[0].text.includes("# This page is long"),
    originalMs: full.ms,
    originalTokens: estimateTokens(full.bytes),
    screenshotMs: median(shots.map((s) => s.ms)),
    screenshot: img ? { ...pngSize(img.data), base64Bytes: img.data.length } : undefined,
  };
}

async function measureInput(level, site) {
  const identity = level === "auto" ? {} : { humanize: { level, seed: 1 } };
  const server = await startServer(withBin({ name: `humanize-${level}`, identity }));
  try {
    await warmUp(server.client, `${site.url}/blank`);
    const clicks = await open(server.client, `${site.url}/clicks`);
    const toggles = [refOf(clicks, /button "Toggle 1"/), refOf(clicks, /button "Toggle 8"/)];
    const togglePx = await evaluate(
      server.client,
      "() => { const [a, b] = [...document.querySelectorAll('.toggle')].filter((_, i, all) => i === 0 || i === all.length - 1).map((e) => e.getBoundingClientRect()); return Math.round(Math.hypot(b.x + b.width / 2 - a.x - a.width / 2, b.y + b.height / 2 - a.y - a.height / 2)); }",
    );
    const click = await repeat(rounds, (i) =>
      timed(server.client, "browser_click", { target: toggles[i % 2], element: "Toggle button" }),
    );
    // Each run loads the catalog afresh (scrolled to the top), clicks the first row's button
    // (untimed: it puts the pointer at the top and takes the pause a level makes before the first
    // action on a page), then times the click on the first button at least BELOW_VIEW_PX below
    // the view, which the click has to scroll to.
    const below = await repeat(rounds, async () => {
      const snap = await open(server.client, `${site.url}/catalog`);
      const carts = refsOf(snap, /button "Add to cart"/);
      const at = await evaluate(
        server.client,
        `() => { const all = [...document.querySelectorAll('tbody button')]; const i = all.findIndex((b) => b.getBoundingClientRect().top >= innerHeight + ${BELOW_VIEW_PX}); return { index: i, px: i < 0 ? 0 : Math.round(all[i].getBoundingClientRect().top - innerHeight) }; }`,
      );
      if (at.index < 0 || !carts[at.index]) throw new Error("the catalog has no button that far below the view");
      await timed(server.client, "browser_click", { target: carts[0], element: "Add to cart" });
      return {
        ...(await timed(server.client, "browser_click", { target: carts[at.index], element: "Add to cart" })),
        px: at.px,
      };
    });
    const form = await open(server.client, `${site.url}/form`);
    const field = refOf(form, /textbox "Full name"/);
    const type = (text) => () => timed(server.client, "browser_type", { target: field, text, element: "Full name" });
    const type14 = await repeat(rounds, type("hello world 12"));
    const type60 = await repeat(rounds, type("x".repeat(60)));
    const ms = (rs) => rs.map((r) => r.ms);
    return {
      level,
      clickMs: median(ms(click)),
      clickPx: togglePx,
      clickTokens: estimateTokens(median(click.map((r) => r.bytes))),
      belowViewMs: median(ms(below)),
      belowViewPx: Math.min(...below.map((r) => r.px)),
      type14Ms: median(ms(type14)),
      type60Ms: median(ms(type60)),
      samples: { click: ms(click), belowView: ms(below), type14: ms(type14), type60: ms(type60) },
    };
  } finally {
    await server.stop();
  }
}

async function measurePublicType(site) {
  const server = await startServer(withBin({ name: "default" }));
  try {
    await warmUp(server.client, `${site.url}/blank`);
    // Wikipedia swaps its plain search box for its own widget when the box is first clicked or
    // shortly after load, and a ref read before the swap points at a box that is gone. So each
    // run loads the page afresh, clicks the box once (untimed) and reads the ref after that;
    // only the browser_type call is timed.
    const runs = await repeat(3, async () => {
      const first = await open(server.client, "https://en.wikipedia.org/wiki/Main_Page");
      await timed(server.client, "browser_click", {
        target: refOf(first, /(searchbox|combobox) "Search Wikipedia"/),
        element: "Search Wikipedia",
      });
      await timed(server.client, "browser_wait_for", { time: 1 });
      const snap = (await timed(server.client, "browser_snapshot")).text;
      const box = refOf(snap, /(searchbox|combobox) "Search Wikipedia"/);
      return timed(server.client, "browser_type", {
        target: box,
        text: "browser automation",
        element: "Search Wikipedia",
      });
    });
    return {
      page: "wikipedia-search",
      chars: 18,
      typeMs: median(runs.map((r) => r.ms)),
      samples: runs.map((r) => r.ms),
    };
  } finally {
    await server.stop();
  }
}

const info = runInfo({ bins: { "this build": bin } });
const site = await startSite();
let browser;
let tools;
const pages = [];
const input = [];
let publicType;
try {
  log("steps: tool list and pages");
  const server = await startServer(withBin({ name: "default" }));
  try {
    tools = await measureTools(server.client);
    browser = (await warmUp(server.client, `${site.url}/blank`)).browser;
    for (const page of pageList(site)) {
      log(`steps: ${page.id}`);
      // A third-party page that does not load (a timeout, a challenge) is reported, not fatal.
      try {
        pages.push(await measurePage(server.client, page));
      } catch (err) {
        log(`steps: ${page.id} failed: ${err?.message ?? err}`);
        pages.push({ page: page.id, url: page.url, error: String(err?.message ?? err).slice(0, 300) });
      }
    }
  } finally {
    await server.stop();
  }
  for (const level of levels) {
    log(`steps: input, humanize ${level}`);
    input.push(await measureInput(level, site));
  }
  if (values.public) {
    log("steps: typing into a public search box");
    publicType = await measurePublicType(site);
  }
} finally {
  await site.close();
}

const report = {
  version: 1,
  kind: "turno-browser-steps",
  ...info,
  finishedAt: new Date().toISOString(),
  browser,
  headless: true,
  public: values.public,
  rounds,
  tools,
  pages,
  input,
  ...(publicType ? { publicType } : {}),
};
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
if (values.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const fmt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "-");
  const print = (table) => {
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
  };
  console.log(
    `\nturno-browser ${report.builds["this build"].turnoBrowser ?? "?"}, ${browser ?? "unknown browser"}, headless\n`,
  );
  console.log(
    `Tool list: ${tools.count} tools, ${fmt(tools.bytes)} bytes, about ${fmt(tools.tokens)} tokens of definitions\n`,
  );
  const pageTable = [["PAGE", "NAVIGATE ms", "SNAPSHOT ms", "SNAPSHOT tokens", "ORIGINAL tokens", "SCREENSHOT ms"]];
  for (const p of pages.filter((x) => !x.error))
    pageTable.push([
      p.page,
      fmt(p.navigateMs),
      fmt(p.snapshotMs),
      `${fmt(p.snapshotTokens)}${p.tableOfContents ? " (contents)" : ""}`,
      fmt(p.originalTokens),
      `${fmt(p.screenshotMs)}${p.screenshot ? ` (${p.screenshot.width}x${p.screenshot.height})` : ""}`,
    ]);
  print(pageTable);
  for (const p of pages.filter((x) => x.error)) console.log(`${p.page}: ${p.error}`);
  console.log(`\nInput on the local pages, medians of ${rounds} calls, ms:\n`);
  const inputTable = [["HUMANIZE", "CLICK", "CLICK BELOW VIEW", "TYPE 14 chars", "TYPE 60 chars"]];
  for (const r of input)
    inputTable.push([r.level, fmt(r.clickMs), fmt(r.belowViewMs), fmt(r.type14Ms), fmt(r.type60Ms)]);
  print(inputTable);
  if (publicType)
    console.log(
      `\nTyping "browser automation" into Wikipedia's search box, default humanize: ${fmt(publicType.typeMs)} ms (median of 3)`,
    );
  console.log(
    "\nSNAPSHOT: browser_snapshot, what the model gets. ORIGINAL: browser_read with full: true, the snapshot as upstream Playwright writes it. Tokens are bytes / 4.",
  );
}
process.exit(pages.some((p) => p.error) ? 1 : 0);
