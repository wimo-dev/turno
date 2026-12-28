#!/usr/bin/env node
// Pointer cadence bench for turno-browser: how pointer moves sent over the DevTools protocol
// reach a page, for the stock tools under each configuration and for raw
// `Input.dispatchMouseEvent` moves sent at set intervals. The local probe page (lib/probe.mjs)
// records every pointer event with its timestamp and the samples `getCoalescedEvents()` gives;
// this script reads the spacing of the moves, how many per second, how many samples each carries,
// and how many `pointerrawupdate` events came with them.
//
//   pnpm build && node bench/browser/cadence.mjs                         # default and humanize-full, headless
//   node bench/browser/cadence.mjs --configs default,humanize-light --rounds 5 --headed
//
// Options:
//   --configs <a,b>       configurations for the stock steps (default: default,humanize-full)
//   --config-file <file>  more configurations, a JSON list (see bench/browser/lib/configs.mjs)
//   --rounds <n>          runs of each configuration (default 3)
//   --gaps <list>         the sweep's intervals between raw moves, in ms, from -1 to 50; -1 sends
//                         them all without waiting for an answer, 0 sends each once the last one
//                         was answered (default: -1,0,1,4,8,16)
//   --moves <n>           raw moves per sweep step (default 120)
//   --no-sweep            only the stock steps
//   --headed              visible Chrome windows (default headless; a configuration can override)
//   --json                print the JSON report instead of tables
//   --out <file>          also write the JSON report to a file
//
// The sweep runs once per round in the first configuration, through browser_run_code_unsafe:
// a DevTools session on the probe page sends `--moves` mouseMoved events per step. Before each
// step, and after the last, it sends one marker move to the page's top-left corner (x 2, y 2 plus
// the step's number), with quiet time around it, so the page's events are split at the markers
// and not guessed from pauses. A positive gap is waited after each answer. For each step it
// reports what the sender achieved (moves per second sent, and answered) and what the page
// received between its markers. Everything runs on 127.0.0.1 against a throwaway identity.

import { writeFileSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { parseArgs } from "node:util";
import { cadenceOf, sweepSteps } from "./lib/cadence.mjs";
import { isHeaded, knownConfigs, readConfigsFile, resolveConfig } from "./lib/configs.mjs";
import { probeSteps, startProbeSite } from "./lib/probe.mjs";
import { runInfo } from "./lib/run-info.mjs";
import { median } from "./lib/stats.mjs";
import { DEFAULT_BIN, UnsupportedConfig, buildVersions, startServer, warmUp } from "./lib/server.mjs";

const { values } = parseArgs({
  options: {
    configs: { type: "string", default: "default,humanize-full" },
    "config-file": { type: "string" },
    rounds: { type: "string", default: "3" },
    gaps: { type: "string", default: "-1,0,1,4,8,16" },
    moves: { type: "string", default: "120" },
    "no-sweep": { type: "boolean", default: false },
    headed: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    out: { type: "string" },
  },
});

const log = (msg) => process.stderr.write(`${msg}\n`);
function fail(msg) {
  log(`cadence: ${msg}`);
  process.exit(2);
}

let configs;
try {
  const known = knownConfigs(values["config-file"] ? readConfigsFile(values["config-file"]) : []);
  configs = values.configs
    .split(",")
    .filter(Boolean)
    .map((n) => resolveConfig(n, known));
} catch (err) {
  fail(err.message);
}
const rounds = Number(values.rounds);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50) fail("--rounds must be a whole number from 1 to 50");
const gaps = values.gaps.split(",").map(Number);
// Short gaps only: every step of the sweep runs inside one call.
if (gaps.some((g) => !Number.isInteger(g) || g < -1 || g > 50)) fail("--gaps must be whole numbers from -1 to 50");
const moveCount = Number(values.moves);
if (!Number.isInteger(moveCount) || moveCount < 10 || moveCount > 1000) fail("--moves must be from 10 to 1000");
const QUIET_MS = 400;
// An awaited move takes at least a frame (about 17 ms at 60 frames a second): the whole sweep
// has to end inside the server's 90 s for one call.
// A positive gap comes after the answer, so a move takes a frame plus the gap; each step adds
// its marker and the quiet time around it.
const MARK_QUIET_MS = 100;
const sweepMs = gaps.reduce((n, g) => n + moveCount * (17 + Math.max(g, 0)) + 17 + MARK_QUIET_MS + QUIET_MS, 17);
if (!values["no-sweep"] && sweepMs > 80_000)
  fail(
    `the sweep would take about ${Math.round(sweepMs / 1000)} s, over the 80 s one call may take: fewer --moves or --gaps`,
  );

/** The sweep, as Playwright code the server runs: a DevTools session sends raw moves at each gap. */
function sweepCode() {
  return `async (page) => {
  const s = await page.context().newCDPSession(page);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mark = (n) => s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 + n });
  const out = [];
  try {
    const gaps = ${JSON.stringify(gaps)};
    for (const [step, gap] of gaps.entries()) {
      await mark(step);
      await sleep(${MARK_QUIET_MS});
      const sends = [];
      const t0 = Date.now();
      let lastSend = t0;
      for (let i = 0; i < ${moveCount}; i++) {
        const p = s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 80 + (i % 240), y: 640 + (i % 9) });
        lastSend = Date.now();
        if (gap < 0) sends.push(p);
        else {
          await p;
          if (gap > 0 && i < ${moveCount} - 1) await sleep(gap);
        }
      }
      // From the first send to the last, before the last answer: this code runs where only the
      // ms clock (Date) exists, so a step sent at once (gap -1) has no send rate of its own.
      const issuedMs = lastSend - t0;
      await Promise.all(sends);
      out.push({ gap, sent: ${moveCount}, issuedMs, ms: Date.now() - t0 });
      await sleep(${QUIET_MS});
    }
    await mark(gaps.length);
  } finally {
    await s.detach().catch(() => {});
  }
  return out;
}`;
}

/** The value a browser_run_code_unsafe call returned (its `### Result` line). */
function resultOf(text) {
  const line = /### Result\n(.*)\n/.exec(`${text}\n`)?.[1];
  if (line === undefined) throw new Error(`no result in: ${text.slice(0, 200)}`);
  return JSON.parse(line);
}

const site = await startProbeSite();

/**
 * A run's events once the page has sent them all: `until(report)` holds and the report has not
 * changed for 600 ms (the page sends 150 ms after its last event). Throws when the report never
 * gets there, or when the page's record filled up and left events out.
 */
async function settled(run, until = () => true) {
  const first = await site.waitFor(run, until);
  if (!first?.static || !until(first)) throw new Error(`the page's report for ${run} did not arrive`);
  let count = -1;
  let still = 0;
  for (let i = 0; i < 100 && still < 2; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const now = site.reports.get(run).events.length;
    still = now === count ? still + 1 : 0;
    count = now;
  }
  if (still < 2) throw new Error(`the page's report for ${run} kept changing`);
  const report = site.reports.get(run);
  if (report.dropped) throw new Error(`the page's record for ${run} filled up: ${report.dropped} events left out`);
  return report.events;
}
const startedAt = new Date();
const run = runInfo({ bins: Object.fromEntries(configs.map((c) => [c.name, c.bin ?? DEFAULT_BIN])) });
const results = [];

try {
  for (let round = 0; round < rounds; round++) {
    // The order turns from one round to the next, so a machine that warms up weighs on all.
    const order = configs.map((_, i) => configs[(i + round) % configs.length]);
    for (const config of order) {
      const headed = isHeaded(config, values.headed);
      const base = { config: config.name, round, headed };
      let server;
      try {
        server = await startServer(config, { headed });
      } catch (err) {
        results.push({
          ...base,
          status: err instanceof UnsupportedConfig ? "unsupported" : "error",
          detail: err.message,
        });
        continue;
      }
      try {
        const { browser } = await warmUp(server.client, `${site.url}/blank`);
        const name = `${config.name}-${round}`;
        const agent = server.agent();
        await probeSteps(agent, site.probeUrl(name));
        const events = await settled(name, (r) =>
          r.events.some((e) => e.type === "pointerdown" && e.target === "far-button"),
        );
        const out = {
          ...base,
          status: "ran",
          browser,
          load1: Math.round(loadavg()[0] * 100) / 100,
          steps: cadenceOf(events),
        };
        if (!values["no-sweep"] && config === configs[0]) {
          const sweepName = `${name}-sweep`;
          // A failed sweep is the sweep's error: the round's stock steps above still count.
          try {
            await agent.must("browser_navigate", { url: site.probeUrl(sweepName) });
            await site.waitFor(sweepName);
            const sent = resultOf(await agent.must("browser_run_code_unsafe", { code: sweepCode() }));
            // The closing marker is the last thing sent: a report that holds it is the final one.
            const pageEvents = await settled(sweepName, (r) => sweepSteps(r.events, gaps.length).closed);
            const { steps: parts } = sweepSteps(pageEvents, gaps.length);
            out.sweep = sent.map((s, i) => ({
              ...s,
              // Sends per second: the intervals between the first send and the last.
              sentPerSecond: s.gap >= 0 && s.issuedMs > 0 ? Math.round(((s.sent - 1) / s.issuedMs) * 1000) : Number.NaN,
              answeredPerSecond: s.ms > 0 ? Math.round((s.sent / s.ms) * 1000) : Number.NaN,
              page: parts[i] ? cadenceOf(parts[i]) : undefined,
            }));
            const lost = parts.filter((p) => !p).length;
            if (lost)
              out.sweepNote = `${lost} of ${sent.length} steps had a marker missing on the page; their page numbers are left out`;
          } catch (err) {
            out.sweepError = String(err?.message ?? err);
            log(`round ${round + 1} ${config.name}: sweep ERROR ${out.sweepError}`);
          }
        }
        results.push(out);
        log(
          `round ${round + 1} ${config.name}: ${out.steps.moves} moves, ${Number.isFinite(out.steps.perSecond) ? `${out.steps.perSecond}/s` : "- per s"}, coalesced mean ${out.steps.coalesced.mean}`,
        );
      } catch (err) {
        results.push({ ...base, status: "error", detail: String(err?.message ?? err) });
        log(`round ${round + 1} ${config.name}: ERROR ${err?.message ?? err}`);
      } finally {
        await server.stop();
      }
    }
  }
} finally {
  await site.close();
}

/** Median, lowest and highest of a number over runs. */
function spread(list) {
  const v = list.filter(Number.isFinite);
  return v.length ? { median: median(v), min: Math.min(...v), max: Math.max(...v), n: v.length } : undefined;
}

const ran = results.filter((r) => r.status === "ran");
const summary = {
  steps: Object.fromEntries(
    configs.map((c) => {
      const rs = ran.filter((r) => r.config === c.name);
      return [
        c.name,
        {
          runs: rs.length,
          moves: spread(rs.map((r) => r.steps.moves)),
          perSecond: spread(rs.map((r) => r.steps.perSecond)),
          intervalMedianMs: spread(rs.map((r) => r.steps.interval.median)),
          coalescedMean: spread(rs.map((r) => r.steps.coalesced.mean)),
          coalescedMany: spread(rs.map((r) => r.steps.coalesced.many)),
          rawUpdates: spread(rs.map((r) => r.steps.rawUpdates)),
        },
      ];
    }),
  ),
  sweep: Object.fromEntries(
    gaps.map((g) => {
      const steps = ran.flatMap((r) => (r.sweep ?? []).filter((s) => s.gap === g));
      return [
        String(g),
        {
          runs: steps.length,
          sentPerSecond: spread(steps.map((s) => s.sentPerSecond)),
          answeredPerSecond: spread(steps.map((s) => s.answeredPerSecond)),
          pageMoves: spread(steps.map((s) => s.page?.moves)),
          pagePerSecond: spread(steps.map((s) => s.page?.perSecond)),
          pageIntervalMedianMs: spread(steps.map((s) => s.page?.interval.median)),
          coalescedMean: spread(steps.map((s) => s.page?.coalesced.mean)),
          coalescedMany: spread(steps.map((s) => s.page?.coalesced.many)),
          rawUpdates: spread(steps.map((s) => s.page?.rawUpdates)),
        },
      ];
    }),
  ),
};

const report = {
  version: 1,
  kind: "turno-browser-cadence",
  run,
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  machine: {
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
  },
  node: process.version,
  browser: ran[0]?.browser,
  rounds,
  gaps,
  moves: moveCount,
  configs: configs.map((c) => ({
    name: c.name,
    headed: isHeaded(c, values.headed),
    versions: buildVersions(c.bin ?? DEFAULT_BIN),
  })),
  results,
  summary,
};
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);

const f = (s, unit = "") => (s ? `${s.median}${unit} (${s.min} to ${s.max})` : "-");
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`\n${report.browser ?? "browser unknown"}, ${rounds} round(s); median (lowest to highest run)\n`);
  console.log("Stock steps (click, hover, type, type slowly, click below the fold):");
  for (const [name, s] of Object.entries(summary.steps))
    console.log(
      `  ${name}: ${f(s.moves)} moves, ${f(s.perSecond, "/s")}, spacing ${f(s.intervalMedianMs, " ms")}, coalesced mean ${f(s.coalescedMean)}, moves with 2+ samples ${f(s.coalescedMany)}, pointerrawupdate ${f(s.rawUpdates)}`,
    );
  if (!values["no-sweep"]) {
    console.log(
      `\nRaw moves over a DevTools session, ${moveCount} per step (gap -1: sent without waiting; 0: each after the last answer):`,
    );
    for (const [g, s] of Object.entries(summary.sweep))
      console.log(
        `  gap ${g} ms: sent ${g === "-1" ? "at once" : f(s.sentPerSecond, "/s")}, answered ${f(s.answeredPerSecond, "/s")}; page got ${f(s.pageMoves)} moves, ${f(s.pagePerSecond, "/s")}, spacing ${f(s.pageIntervalMedianMs, " ms")}, coalesced mean ${f(s.coalescedMean)}, 2+ samples ${f(s.coalescedMany)}, pointerrawupdate ${f(s.rawUpdates)}`,
      );
  }
  // Page numbers a sweep step lost (a marker missing on the page) leave its metrics fewer runs.
  const sweepRuns = ran.filter((r) => r.sweep).length;
  for (const [g, s] of Object.entries(summary.sweep))
    if (s.pageMoves && s.pageMoves.n < sweepRuns)
      console.log(`  gap ${g} ms: page numbers from ${s.pageMoves.n} of ${sweepRuns} sweeps`);
  for (const r of ran.filter((x) => x.sweepNote)) console.log(`  round ${r.round + 1} ${r.config}: ${r.sweepNote}`);
  const bad = results.filter((r) => r.status !== "ran");
  for (const r of bad) console.log(`\nround ${r.round + 1} ${r.config}: ${r.status} (${r.detail})`);
  for (const r of results.filter((x) => x.sweepError))
    console.log(`\nround ${r.round + 1} ${r.config}: sweep error (${r.sweepError})`);
}
process.exit(results.some((r) => r.status === "error" || r.sweepError) ? 1 : 0);
