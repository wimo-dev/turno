#!/usr/bin/env node
// What the redactor and the challenge reader cost per MB of document: time, extra memory at the
// peak, and how many times each walks the whole text. Every result and error of the server
// leaves through `Redactor.text` (redact.ts); the network tools' output also goes through
// `redactNetworkText` (network-redact.ts); a page's HTML goes through `readChallenge`
// (detectors.ts, with the phrases of challenge-markers.ts) when turno looks for a challenge.
//
//   pnpm build && node bench/browser/redactor.mjs                    # every case, 1, 4 and 16 MB
//   node bench/browser/redactor.mjs --sizes 1,4 --masked 0,4096 --runs 7
//   node bench/browser/redactor.mjs --files page1.html,page2.html     # pages saved locally
//
// Options:
//   --sizes <MB,..>       sizes of the synthetic documents (default 1,4,16)
//   --masked <n,..>       cookie-like values the redactor masks, besides 3 vault values and a
//                         user name (default 0,256,4096; 4096 is the redactor's own cap)
//   --runs <n>            timed runs per case after one warm-up (default 5); fewer when one run
//                         takes longer than --budget
//   --budget <s>          seconds of timed runs per case at most (default 60)
//   --limit <s>           seconds a case may take in all, warm-up and pass count included
//                         (default 600): a case over it is stopped and reported as over the limit
//   --files <a,b>         also local files (saved public pages, recorded documents): each runs
//                         through every function its extension fits (.html: all; others: the
//                         redactor and the network redactor)
//   --only <a,b>          only these functions: redactor, network, challenge, detect
//   --json                print the JSON report instead of tables
//   --out <file>          also write the JSON report to a file
//
// Each case runs in a child process of its own, so one case's garbage and peak do not weigh on
// the next. The child builds the document (seeded, lib/redact-docs.mjs). A redactor learns values
// from the URLs it reads, so every run (warm-up, timed, pass count) gets a new one, built outside
// the timing. A worker thread samples the process's resident memory every 2 ms: the extra memory
// is the peak during the timed runs minus the resident memory once the worker runs. Passes are
// counted in one more run, not timed (lib/passes.mjs): the calls on a string at least half the
// document's length that start a walk of it from one end (a search from either end with no start
// position, split, replace, lower case, JSON.parse, a regular expression's exec or test from the
// start), a nested one inside a counted call left out. A search from a position inside the string
// is local and not counted, nor is building a string (JSON.stringify, joins).

import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { countPasses } from "./lib/passes.mjs";
import { median } from "./lib/stats.mjs";
import { SHAPES, makeDoc, secrets } from "./lib/redact-docs.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = join(HERE, "..", "..", "packages", "browser", "dist");
const MB = 1024 * 1024;

/** The functions measured, and the shapes each one reads. */
const FUNCTIONS = {
  redactor: { shapes: ["snapshot", "html", "network"], masked: true, note: "Redactor.text (redact.ts, url-mask.ts)" },
  network: { shapes: ["network"], masked: false, note: "redactNetworkText (network-redact.ts)" },
  challenge: { shapes: ["html"], masked: false, note: "readChallenge (detectors.ts, challenge-markers.ts)" },
  detect: { shapes: ["html"], masked: false, note: "detectChallenge (detectors.ts, challenge-markers.ts)" },
};

// ---------------------------------------------------------------------------------------------
// The child: one case.

// The sampler posts its first reading once it runs, starts its peak again when asked (after the
// main thread has collected garbage), then posts the peak once the main thread says the work is
// done (a 1 in the shared word).
const SAMPLER = `
const { parentPort, workerData } = require('node:worker_threads');
const view = new Int32Array(workerData);
let peak = process.memoryUsage.rss();
parentPort.on('message', (m) => {
  if (m !== 'reset') return;
  peak = process.memoryUsage.rss();
  parentPort.postMessage({ reset: peak });
});
parentPort.postMessage({ ready: peak });
const tick = () => {
  const rss = process.memoryUsage.rss();
  if (rss > peak) peak = rss;
  if (Atomics.load(view, 0) === 1) parentPort.postMessage({ peak });
  else setTimeout(tick, 2);
};
tick();
`;

/**
 * Runs `work` while a worker samples the process's resident memory every 2 ms. The baseline is
 * read with the worker already running, so its own memory is not counted as the work's.
 * Returns `{ out, base, peak }` in bytes.
 */
async function withPeak(work) {
  const shared = new SharedArrayBuffer(4);
  const view = new Int32Array(shared);
  const worker = new Worker(SAMPLER, { eval: true, workerData: shared });
  try {
    const messages = [];
    let wake;
    worker.on("message", (m) => {
      messages.push(m);
      wake?.();
    });
    const next = async (key) => {
      for (;;) {
        const i = messages.findIndex((m) => key in m);
        if (i >= 0) return messages.splice(i, 1)[0][key];
        await new Promise((r) => {
          wake = r;
        });
      }
    };
    await next("ready");
    globalThis.gc?.();
    worker.postMessage("reset");
    await next("reset");
    const base = process.memoryUsage.rss();
    const out = work();
    Atomics.store(view, 0, 1);
    const peak = Math.max(base, await next("peak"));
    return { out, base, peak };
  } finally {
    await worker.terminate();
  }
}

async function child(spec) {
  const redact = await import(pathToFileURL(join(DIST, "redact.js")).href);
  const network = await import(pathToFileURL(join(DIST, "network-redact.js")).href);
  const detectors = await import(pathToFileURL(join(DIST, "detectors.js")).href);
  const { redactorImplementation } = await import(pathToFileURL(join(DIST, "native.js")).href);
  if (process.env.TURNO_BROWSER_NATIVE === "on" && redactorImplementation() !== "native")
    throw new Error("requested native redactor is unavailable");
  const s = secrets(spec.masked ?? 0);
  const doc = spec.file ? readFileSync(spec.file, "utf8") : makeDoc(spec.shape, spec.bytes, s);
  const bytes = Buffer.byteLength(doc);
  if (!bytes) throw new Error(`${spec.file ?? spec.shape} is empty`);
  // `prepare()` builds what one run needs, outside the timing; the run is `fn(prepared)`. The
  // redactor learns values from the URLs it reads, so each run gets a new one: every run then
  // starts from the same 3 vault values, the user name and the masked values asked for.
  let prepare = () => undefined;
  let fn;
  if (spec.fn === "redactor") {
    prepare = () => {
      // Fixed ids keep runs comparable; each must be new, since the URL mask draws again until it
      // gets an id it has not used.
      let marks = 0;
      const r = new redact.Redactor({ onePass: redact.onePassByEnv(), markId: () => `m${++marks}` });
      r.add(s.vault[0], "password");
      r.add(s.vault[1], "password");
      r.add(s.vault[2], "one-time code", 60 * 60 * 1000);
      r.addName(s.name, "username");
      for (const v of s.masked) r.addMasked(v, "[masked]");
      return r;
    };
    fn = (r) => r.text(doc);
  } else if (spec.fn === "network") fn = () => network.redactNetworkText(doc);
  else if (spec.fn === "challenge") fn = () => detectors.readChallenge(doc);
  else if (spec.fn === "detect") fn = () => detectors.detectChallenge(doc);
  else throw new Error(`unknown function ${spec.fn}`);

  globalThis.gc?.();
  let prepared = prepare();
  const warm0 = performance.now();
  const warmOut = fn(prepared);
  const warmMs = performance.now() - warm0;
  // Up to --runs timed runs, and none started once the budget is spent.
  const times = [];
  const { base, peak } = await withPeak(() => {
    let spent = 0;
    while (times.length < spec.runs && (times.length === 0 || spent + times.at(-1) <= spec.budget * 1000)) {
      prepared = prepare();
      const t0 = performance.now();
      fn(prepared);
      const t = performance.now() - t0;
      times.push(t);
      spent += t;
    }
  });
  prepared = prepare();
  const counter = countPasses(Math.floor(doc.length / 2));
  let passes;
  try {
    fn(prepared);
  } finally {
    passes = counter.stop();
  }
  if (process.env.TURNO_BROWSER_NATIVE === "on" && redactorImplementation() !== "native")
    throw new Error("native redactor fell back during measurement");
  const changed = typeof warmOut === "string" ? warmOut !== doc : undefined;
  return {
    bytes,
    runs: times.length,
    warmMs,
    times,
    extraPeakMiB: (peak - base) / MB,
    passes,
    ...(changed !== undefined ? { changed } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// The parent: every case, each in its own child.

if (process.argv[2] === "--child") {
  try {
    const out = await child(JSON.parse(process.argv[3]));
    // Exits once the result is written, so a slow pipe still gets all of it; nothing after this
    // block runs in a child.
    await new Promise((written) => process.stdout.write(JSON.stringify(out), written));
    process.exit(0);
  } catch (err) {
    // The message first: the parent shows the first line of what a case wrote.
    process.stderr.write(`${err?.message ?? err}\n${err?.stack ?? ""}`);
    process.exit(1);
  }
}

const { values } = parseArgs({
  options: {
    sizes: { type: "string", default: "1,4,16" },
    masked: { type: "string", default: "0,256,4096" },
    runs: { type: "string", default: "5" },
    budget: { type: "string", default: "60" },
    limit: { type: "string", default: "600" },
    files: { type: "string" },
    only: { type: "string" },
    json: { type: "boolean", default: false },
    out: { type: "string" },
  },
});
const log = (msg) => process.stderr.write(`${msg}\n`);
const fail = (msg) => {
  log(`redactor: ${msg}`);
  process.exit(2);
};
const sizes = values.sizes.split(",").map(Number);
if (sizes.some((n) => !(n > 0 && n <= 256))) fail("--sizes must be MB from more than 0 to 256");
const maskedCounts = values.masked.split(",").map(Number);
if (maskedCounts.some((n) => !Number.isInteger(n) || n < 0 || n > 4096))
  fail("--masked must be whole numbers from 0 to 4096");
const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 1 || runs > 100) fail("--runs must be from 1 to 100");
const budget = Number(values.budget);
if (!(budget > 0)) fail("--budget must be a positive number of seconds");
const limitS = Number(values.limit);
if (!(limitS > 0)) fail("--limit must be a positive number of seconds");
const only = values.only ? values.only.split(",") : Object.keys(FUNCTIONS);
for (const f of only) if (!FUNCTIONS[f]) fail(`unknown function ${f} (known: ${Object.keys(FUNCTIONS).join(", ")})`);
try {
  readFileSync(join(DIST, "redact.js"));
} catch {
  fail(`${DIST}/redact.js does not exist; run pnpm build first`);
}

const cases = [];
for (const fn of only) {
  const def = FUNCTIONS[fn];
  for (const shape of def.shapes)
    for (const mb of sizes)
      for (const masked of def.masked ? maskedCounts : [0])
        cases.push({ fn, shape, bytes: Math.round(mb * MB), masked });
}
for (const file of values.files?.split(",").filter(Boolean) ?? []) {
  const html = /\.html?$/i.test(extname(file));
  for (const fn of only.filter((f) => html || FUNCTIONS[f].shapes.includes("network") || f === "redactor"))
    for (const masked of FUNCTIONS[fn].masked ? maskedCounts : [0]) cases.push({ fn, file, masked });
}

// The case running now: stopped with the parent, so no case outlives the run.
let running;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(sig, () => {
    running?.kill("SIGKILL");
    process.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGTERM" ? 15 : 1));
  });
process.on("exit", () => running?.kill("SIGKILL"));

function runChild(spec) {
  return new Promise((resolveChild, reject) => {
    const p = spawn(
      process.execPath,
      ["--expose-gc", "--max-old-space-size=8192", fileURLToPath(import.meta.url), "--child", JSON.stringify(spec)],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    running = p;
    // The timed runs stop at the budget, but the warm-up and the pass count are one run each,
    // however long: a case past the limit is stopped, so a slow one cannot hold the machine.
    const limitMs = limitS * 1000;
    const timer = setTimeout(() => {
      err = `over the limit: stopped after ${limitS} s`;
      p.kill("SIGKILL");
    }, limitMs);
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => {
      out += d;
    });
    p.stderr.on("data", (d) => {
      err = (err + d).slice(-2000);
    });
    // A child that cannot start, or that ends without a whole result, fails its case only.
    p.on("error", (e) => {
      err = `could not run the case: ${e.message}`;
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      running = undefined;
      if (code !== 0) return reject(new Error(err.trim() || `exit ${code}`));
      try {
        resolveChild(JSON.parse(out));
      } catch {
        reject(new Error(`the case wrote no whole result (${out.length} bytes)`));
      }
    });
  });
}

const round = (n, places = 1) => Math.round(n * 10 ** places) / 10 ** places;
const startedAt = new Date();
let commit;
try {
  commit = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: HERE, encoding: "utf8" }).trim();
} catch {
  commit = undefined;
}
const results = [];
for (const [i, spec] of cases.entries()) {
  const label = `${spec.fn} ${spec.file ?? spec.shape} ${spec.file ? "" : `${+(spec.bytes / MB).toFixed(2)} MB `}masked ${spec.masked}`;
  try {
    const load1 = Math.round(loadavg()[0] * 100) / 100;
    const r = await runChild({ ...spec, runs, budget });
    const mb = r.bytes / MB;
    // Divided by the size first, rounded last: a small file's time per MB keeps its digits.
    const perMb = r.times.map((t) => t / mb);
    const row = {
      ...spec,
      ...r,
      warmMs: round(r.warmMs),
      times: r.times.map((t) => round(t, 2)),
      extraPeakMiB: round(r.extraPeakMiB),
      load1,
      msPerMb: { median: round(median(perMb)), min: round(Math.min(...perMb)), max: round(Math.max(...perMb)) },
      extraPeakMiBPerMb: round(r.extraPeakMiB / mb, 2),
    };
    results.push(row);
    log(
      `[${i + 1}/${cases.length}] ${label}: ${row.msPerMb.median} ms/MB (${row.msPerMb.min} to ${row.msPerMb.max}, ${r.runs} runs), +${row.extraPeakMiB} MiB, ${r.passes.total} passes`,
    );
  } catch (err) {
    results.push({ ...spec, error: String(err?.message ?? err) });
    log(`[${i + 1}/${cases.length}] ${label}: ERROR ${err?.message ?? err}`);
  }
}

let version;
try {
  version = JSON.parse(readFileSync(join(DIST, "..", "package.json"), "utf8")).version;
} catch {
  version = undefined;
}
const report = {
  version: 1,
  kind: "turno-browser-redactor-cost",
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  commit,
  turnoBrowser: version,
  machine: {
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
  },
  node: process.version,
  runs,
  budgetS: budget,
  limitS,
  functions: Object.fromEntries(only.map((f) => [f, FUNCTIONS[f].note])),
  shapes: Object.fromEntries(Object.entries(SHAPES).map(([k, v]) => [k, v.note])),
  results,
};
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  const rows = [["FUNCTION", "DOCUMENT", "MB", "MASKED", "RUNS", "MS/MB (MIN TO MAX)", "EXTRA PEAK MiB", "PASSES"]];
  for (const r of results)
    rows.push(
      r.error
        ? [
            r.fn,
            r.file ?? r.shape,
            r.bytes ? (r.bytes / MB).toFixed(2) : "",
            String(r.masked),
            "",
            `error: ${r.error.split("\n")[0]}`,
            "",
            "",
          ]
        : [
            r.fn,
            r.file ?? r.shape,
            (r.bytes / MB).toFixed(2),
            String(r.masked),
            String(r.runs),
            `${r.msPerMb.median} (${r.msPerMb.min} to ${r.msPerMb.max})`,
            String(r.extraPeakMiB),
            String(r.passes.total),
          ],
    );
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  console.log(`\nturno-browser ${version ?? "?"}, ${report.machine.cpu}, Node ${process.version}\n`);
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
process.exit(results.some((r) => r.error) ? 1 : 0);
