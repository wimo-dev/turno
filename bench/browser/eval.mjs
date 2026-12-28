#!/usr/bin/env node
// Evaluation suite for turno-browser: a fixed set of browser tasks on local fixture pages, run
// through the real MCP server, with paired A/B runs so a change can be judged.
//
//   pnpm build && pnpm bench:browser                       # every task, the default config
//   pnpm bench:browser --b settle-100 --rounds 5           # A/B: default against settle-100
//   pnpm bench:browser --smoke                             # the quick subset CI runs
//   pnpm bench:browser --list                              # tasks and configurations
//
// Options:
//   --a <config>          configuration A (default: default)
//   --b <config>          compare A and B in strict A, B order for every task and round
//   --jsonl <file>        raw runs, one per line. A/B defaults to <out>.jsonl or a new
//                         eval-<pid>.jsonl. The file must be new. Group CPU and memory
//                         cover the task after warmup, with null for unavailable counters.
//   --rounds <n>          runs of each task per configuration (default 15 for A/B, 3 otherwise)
//   --tasks <a,b>         only these tasks
//   --smoke               only the smoke tasks, one round (unless --rounds is given)
//   --config-file <file>  more configurations, a JSON list (see bench/browser/lib/configs.mjs)
//   --headed              visible Chrome windows (default headless; a configuration can override)
//   --json                print the JSON report instead of tables
//   --out <file>          also write the JSON report to a file
//   --seed <n>            seed of the bootstrap intervals (default 1)
//   --driver <module>     drive the tasks with a model instead of their scripts: claude-code
//                         (`claude -p`), codex (`codex exec`), or the path of a module; see
//                         "Model-driven runs" below
//   --model <id>          the model a driver uses (claude-code: claude-haiku-5-5 by default,
//                         codex: gpt-5.6-luna)
//   --trace               measure every call (`_meta.metrics`): where the server spent each
//                         call (guard, pace, action, settle, observe, serialize, the rest), the
//                         CPU of the server process and of its Chrome (Linux), and the tab's
//                         busy main thread; see "Traces" below
//   --think <ms>          a pause before each call, as a model takes to answer; it is left out
//                         of the call times, so what a call does after its result (the recording's
//                         screenshot) leaves the call path, as it does in real use
//
// Every run starts the built turno-browser-mcp on a throwaway identity in a throwaway HOME and
// a fresh fixture site, launches Chrome before measuring (a browser_evaluate that reads the
// user agent), then runs the task and records: success (from what the site received), tool
// calls, tool errors, wall time of the task, result bytes and estimated tokens (bytes / 4), and
// the peak resident memory of the server and its Chrome processes. It also records the bytes of
// the page snapshots the model reads (observation tokens), the wall time of each call by tool,
// and, from the input events the fixture pages record, actions that landed on another element
// than the one named (wrong-element actions per 1,000) and how a click's time splits around its
// input events (before the press, the press, after the click event: the settle wait). Exit code 1
// when any run failed or errored; configurations the server does not support are skipped and
// reported.
//
// Traces: with --trace (or a configuration with "trace": true, like `traced`) each run also
// reports `callMs` (the time spent in calls, pauses left out), `phases` (the sum over its calls
// of each phase the server timed, and `other`: call time no phase covers, the MCP transport and
// measuring itself; `untracedMs` and `coverage`: the calls sent again unmeasured), `cpu`
// (`serverMs`, the server process, and `browserMs`, its Chrome; read from /proc at the edges of
// the wall clock, so Linux only; `missing` says why a reading failed) and `rendererBusyMs` (the
// main thread of the tab's renderer process, every tab in it). The summary
// gives, per task, the server's share: its CPU over the task's wall time, median and range over
// the rounds. `--a default --b traced` measures what measuring costs. In a model-driven run the
// model's share is the wall time minus the call time; that needs a model account. Every run
// also counts its actions by the page's visibility and focus at the action (`visibility`).
//
// Model-driven runs: --driver loads an ES module whose default export is
// `{ name, defaultModel?, available?(), async run({ goal, startUrl, agent, tools, model, report }) }`.
// For every task it gets the request in words (`goal`), the page to start on, the run's Agent
// (lib/server.mjs: `agent.call(tool, args)` calls a tool and records it like the scripted runs
// do), the server's tool list, the --model value and `report(usage)` for what the model spent
// (turns, inputTokens, cachedInputTokens, outputTokens, costUsd), and it returns the answer for
// read-only tasks (`find`). The check is the same as for scripted runs, so success, steps, time,
// tokens and wrong-element actions compare directly. `available()` says whether the driver can
// run here (`{ ok, reason }`); when it cannot, the suite says why and exits 0 without running
// anything. The drivers in bench/browser/drivers run a coding agent CLI on the user's own login,
// so they spend that subscription, and they never run in CI (CI set). Scripted runs are the
// default and need no model.

import { appendFileSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { actionVisibility, auditActions, clickTimings } from "./lib/audit.mjs";
import { isHeaded, knownConfigs, readConfigsFile, resolveConfig, taskConfig } from "./lib/configs.mjs";
import { startSite } from "./lib/fixtures.mjs";
import { cgroupMeter } from "./lib/resources.mjs";
import { runInfo } from "./lib/run-info.mjs";
import {
  DEFAULT_BIN,
  UnsupportedConfig,
  buildVersions,
  cpuSampler,
  memorySampler,
  startServer,
  warmUp,
} from "./lib/server.mjs";
import { defaultRounds, median, paired, schedule } from "./lib/stats.mjs";
import { TASKS, pickTasks } from "./lib/tasks.mjs";

const { values } = parseArgs({
  options: {
    a: { type: "string", default: "default" },
    b: { type: "string" },
    rounds: { type: "string" },
    tasks: { type: "string" },
    smoke: { type: "boolean", default: false },
    "config-file": { type: "string" },
    headed: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    jsonl: { type: "string" },
    out: { type: "string" },
    seed: { type: "string", default: "1" },
    driver: { type: "string" },
    model: { type: "string" },
    trace: { type: "boolean", default: false },
    think: { type: "string", default: "0" },
    list: { type: "boolean", default: false },
  },
});

const log = (msg) => process.stderr.write(`${msg}\n`);

function fail(msg) {
  log(`eval: ${msg}`);
  process.exit(2);
}

let known;
let tasks;
let configs;
try {
  known = knownConfigs(values["config-file"] ? readConfigsFile(values["config-file"]) : []);
  tasks = pickTasks(values.tasks?.split(",").filter(Boolean), { smoke: values.smoke });
  configs = [resolveConfig(values.a, known), ...(values.b ? [resolveConfig(values.b, known)] : [])];
} catch (err) {
  fail(err.message);
}

if (values.list) {
  console.log("Tasks (* runs in --smoke):");
  for (const t of TASKS) console.log(`  ${t.smoke ? "*" : " "} ${t.id.padEnd(8)} ${t.title}`);
  console.log("\nConfigurations:");
  for (const c of known.values())
    console.log(`    ${c.name.padEnd(15)} ${c.description}${c.needs ? ` (needs ${c.needs})` : ""}`);
  process.exit(0);
}

const thinkMs = Number(values.think);
if (!Number.isInteger(thinkMs) || thinkMs < 0 || thinkMs > 60_000)
  fail("--think must be a whole number of ms from 0 to 60000");
const requested = values.rounds === undefined ? (values.smoke ? 1 : undefined) : Number(values.rounds);
if (requested !== undefined && (!Number.isInteger(requested) || requested < 1 || requested > 100))
  fail("--rounds must be a whole number from 1 to 100");
if (configs.length === 2 && configs[0].name === configs[1].name) {
  // An A/A run: the differences show this machine's noise. B gets its own label in the report.
  configs[1] = { ...configs[1], name: `${configs[1].name}-b` };
  log("eval: A and B are the same configuration; the differences show the noise of this machine");
}

/** The drivers this suite ships, by name. */
const DRIVERS = {
  "claude-code": "drivers/claude-code.mjs",
  claude: "drivers/claude-code.mjs",
  codex: "drivers/codex.mjs",
};

let driver;
if (values.model && !values.driver) fail("--model needs --driver");
if (values.driver) {
  const builtin = DRIVERS[values.driver];
  const href = builtin ? new URL(builtin, import.meta.url).href : pathToFileURL(resolve(values.driver)).href;
  try {
    driver = (await import(href)).default;
  } catch (err) {
    fail(`--driver: ${err.message}`);
  }
  if (typeof driver?.run !== "function") fail("--driver: the module's default export has no run function");
  const why = driver.available ? await driver.available() : { ok: true };
  if (!why.ok) {
    log(`eval: skipping the ${driver.name ?? values.driver} driver: ${why.reason}`);
    process.exit(0);
  }
}
const model = values.model ?? driver?.defaultModel;

/**
 * A configuration for a model-driven run: the identity's policy turns off, in the server itself,
 * the tools that reach past the browser (code in the server process, the vault), on top of the
 * bridge showing only the browser tools (lib/bridge.mjs).
 */
function drivenConfig(config) {
  const policy = config.identity?.policy ?? {};
  const disabled = [...new Set([...(policy.disabled ?? []), "run_code", "login"])];
  return { ...config, identity: { ...config.identity, policy: { ...policy, disabled } } };
}

/** The phases the server times for a call (`timing.ts`), in the order it goes through them. */
const PHASES = ["guard", "paceHold", "action", "settle", "observe", "serialize"];

/**
 * Where a traced run's call time went: the sum of each phase over its calls, and `other`, the
 * call time no phase covers. Undefined when no call came back with its timing.
 */
/**
 * Reasons in the steps, counted: why traced calls came back without CPU numbers (`cpuMissing`)
 * and why calls were sent again unmeasured (`untraced`), like `{ cpuMissing: { <why>: n } }`.
 */
function reasonsOf(steps) {
  const out = {};
  for (const key of ["cpuMissing", "untraced"])
    for (const s of steps)
      if (s[key]) {
        out[key] ??= {};
        out[key][s[key]] = (out[key][s[key]] ?? 0) + 1;
      }
  return out;
}

/**
 * Where a traced run's calls spent their time, summed over the calls that came back measured:
 * each phase, `other` (their time outside the phases), how many were measured (`traced`), the
 * time of the calls that were not (`untracedMs`) and the measured share of all call time
 * (`coverage`). Undefined when the run was not traced.
 */
function phasesOf(steps, tracing) {
  if (!tracing) return undefined;
  const traced = steps.filter((s) => s.timing);
  const out = Object.fromEntries(PHASES.map((p) => [p, 0]));
  let covered = 0;
  for (const s of traced) {
    for (const p of PHASES) {
      out[p] += s.timing[p] ?? 0;
      covered += s.timing[p] ?? 0;
    }
  }
  const tracedMs = traced.reduce((n, s) => n + s.ms, 0);
  const allMs = steps.reduce((n, s) => n + s.ms, 0);
  out.other = tracedMs - covered;
  out.untracedMs = allMs - tracedMs;
  for (const k of Object.keys(out)) out[k] = Math.round(out[k] * 10) / 10;
  out.traced = traced.length;
  out.coverage = allMs > 0 ? Math.round((tracedMs / allMs) * 1000) / 1000 : 0;
  return out;
}

/** Calls of a run by tool, like `{ browser_click: 3, browser_snapshot: 1 }`. */
function toolCounts(steps) {
  const out = {};
  for (const s of steps) out[s.tool] = (out[s.tool] ?? 0) + 1;
  return out;
}

async function runOne({ task, config, round }) {
  const base = { task: task.id, config: config.name, round };
  const site = await startSite();
  let server;
  try {
    try {
      const run = taskConfig(config, task);
      server = await startServer(driver ? drivenConfig(run) : run, { headed: isHeaded(config, values.headed) });
    } catch (err) {
      if (err instanceof UnsupportedConfig) return { ...base, status: "unsupported", detail: err.message };
      return { ...base, status: "error", detail: err.message };
    }
    let browser;
    try {
      browser = (await warmUp(server.client, `${site.url}/blank`)).browser;
    } catch (err) {
      return { ...base, status: "error", detail: err.message };
    }
    const sampler = memorySampler(server.pid, server.home);
    const tracing = values.trace || config.trace === true;
    const agent = server.agent({ trace: tracing, thinkMs });
    const ctx = { agent, site };
    const tools = driver ? (await server.client.listTools()).tools : undefined;
    const cpuMeter = await cpuSampler(server.pid, server.home);
    const resources = cgroupMeter();
    const t0 = performance.now();
    let failure;
    let usage;
    try {
      if (driver)
        ctx.answer = await driver.run({
          goal: task.goal,
          startUrl: `${site.url}${task.start}`,
          agent,
          tools,
          model,
          report: (u) => {
            usage = u;
          },
        });
      else await task.run(ctx);
    } catch (err) {
      failure = String(err?.message ?? err);
    }
    const wallMs = Math.round(performance.now() - t0);
    const cgroup = resources();
    const cpu = await cpuMeter.stop();
    const check = failure
      ? { ok: false, detail: failure }
      : await task.check(ctx).catch((err) => ({ ok: false, detail: String(err?.message ?? err) }));
    const peakMiB = await sampler.stop();
    // The pages send their input events in batches; let the last one arrive.
    await new Promise((r) => setTimeout(r, 200));
    const audit = auditActions(agent.steps, site.actions);
    const count = (o) => audit.filter((a) => a.outcome === o).length;
    const phases = phasesOf(agent.steps, tracing);
    // The renderer's busy time is a total only when every measured call brought its number.
    const measuredSteps = agent.steps.filter((s) => s.timing);
    const busy = measuredSteps.filter((s) => Number.isFinite(s.cpu?.busyMs));
    const busyMs = busy.reduce((n, s) => n + s.cpu.busyMs, 0);
    return {
      ...base,
      status: check.ok ? "ok" : "failed",
      ...(check.detail ? { detail: check.detail } : {}),
      wallMs,
      cgroup,
      callMs: Math.round(agent.steps.reduce((n, s) => n + s.ms, 0) * 10) / 10,
      ...(phases ? { phases } : {}),
      ...(cpu ? { cpu } : {}),
      // The tab's renderer process's busy main thread: every tab in that process (cpu-metrics.ts).
      ...(busy.length && busy.length === measuredSteps.length ? { rendererBusyMs: busyMs } : {}),
      ...(busy.length && busy.length < measuredSteps.length
        ? { rendererBusyPartial: { ms: busyMs, calls: busy.length, of: measuredSteps.length } }
        : {}),
      ...reasonsOf(agent.steps),
      ...agent.summary(),
      peakMiB,
      browser,
      actions: audit.length - count("refused") - count("unnamed"),
      wrongElement: count("wrong"),
      noEffect: count("none"),
      ...(count("wrong") ? { wrong: audit.filter((a) => a.outcome === "wrong") } : {}),
      toolsCalled: toolCounts(agent.steps),
      ...(usage ? { model: usage } : {}),
      clicks: clickTimings(agent.steps, site.actions, site.requests),
      visibility: actionVisibility(agent.steps, site.actions),
      steps: agent.steps,
    };
  } finally {
    await server?.stop();
    await site.close();
  }
}

const startedAt = new Date();
const run = runInfo({ bins: Object.fromEntries(configs.map((c) => [c.name, c.bin ?? DEFAULT_BIN])) });
const rounds = requested ?? defaultRounds(configs);
const plan = schedule(tasks, configs, rounds);
const raw = values.jsonl ?? (configs.length === 2 ? `${values.out ?? `eval-${process.pid}`}.jsonl` : undefined);
if (raw !== undefined) {
  if (values.out && resolve(raw) === resolve(values.out)) fail("--jsonl and --out need separate paths");
  writeFileSync(raw, "", { flag: "wx", mode: 0o600 });
  log(`eval: raw runs in ${raw}`);
}
const unsupported = new Map();
const results = [];
log(
  `eval: ${tasks.length} task(s) x ${configs.length} configuration(s) x ${rounds} round(s), ${values.headed ? "headed" : "headless"}`,
);
function record(row) {
  const result = { cgroup: null, ...row };
  if (raw !== undefined) appendFileSync(raw, `${JSON.stringify(result)}\n`);
  results.push(result);
}
for (const [i, item] of plan.entries()) {
  if (unsupported.has(item.config.name)) {
    record({ task: item.task.id, config: item.config.name, round: item.round, status: "unsupported" });
    continue;
  }
  const r = await runOne(item);
  if (r.status === "unsupported") unsupported.set(item.config.name, r.detail);
  record(r);
  const what =
    r.status === "ok" || r.status === "failed"
      ? `${r.status === "ok" ? "ok" : `FAILED (${r.detail})`} ${r.wallMs} ms, ${r.calls} calls, ~${r.tokens} tokens, ${r.peakMiB} MiB${Number.isFinite(r.model?.costUsd) ? `, $${r.model.costUsd.toFixed(4)}` : ""}`
      : `${r.status.toUpperCase()} (${r.detail})`;
  log(`[${i + 1}/${plan.length}] round ${item.round + 1} ${item.task.id} ${item.config.name}: ${what}`);
}

const measured = (r) => r.status === "ok" || r.status === "failed";
const METRICS = ["wallMs", "calls", "errors", "tokens", "observationTokens", "peakMiB"];
/** What a driver reports the model spent, per run (medians in the summary). */
const MODEL_METRICS = ["turns", "inputTokens", "cachedInputTokens", "outputTokens", "costUsd"];

/** Wrong-element actions per 1,000 actions that reached the page, over a set of runs. */
function wrongPer1000(runs) {
  const actions = runs.reduce((n, r) => n + (r.actions ?? 0), 0);
  return actions ? Math.round((runs.reduce((n, r) => n + (r.wrongElement ?? 0), 0) / actions) * 1000 * 10) / 10 : NaN;
}

function cell(task, config) {
  const runs = results.filter((r) => r.task === task && r.config === config && measured(r));
  const out = { runs: runs.length, ok: runs.filter((r) => r.status === "ok").length };
  out.successRate = runs.length ? out.ok / runs.length : NaN;
  for (const m of METRICS) out[m] = median(runs.map((r) => r[m]));
  out.actions = runs.reduce((n, r) => n + (r.actions ?? 0), 0);
  out.wrongPer1000 = wrongPer1000(runs);
  out.wrongElement = runs.reduce((n, r) => n + (r.wrongElement ?? 0), 0);
  out.noEffect = runs.reduce((n, r) => n + (r.noEffect ?? 0), 0);
  if (driver) out.model = Object.fromEntries(MODEL_METRICS.map((m) => [m, median(runs.map((r) => r.model?.[m]))]));
  return out;
}

/** Over every run of a configuration: success, wrong elements, and the median wall time of a call, by tool. */
function configTotals(config) {
  const runs = results.filter((r) => r.config === config && measured(r));
  const byTool = {};
  for (const s of runs.flatMap((r) => r.steps ?? [])) {
    byTool[s.tool] ??= [];
    byTool[s.tool].push(s.ms);
  }
  const clicks = runs.flatMap((r) => r.clicks ?? []);
  const split = (list) => ({
    n: list.length,
    beforeMs: median(list.map((c) => c.beforeMs)),
    inputMs: median(list.map((c) => c.inputMs)),
    afterMs: median(list.map((c) => c.afterMs)),
    totalMs: median(list.map((c) => c.beforeMs + c.inputMs + c.afterMs)),
  });
  return {
    runs: runs.length,
    successRate: runs.length ? runs.filter((r) => r.status === "ok").length / runs.length : NaN,
    actions: runs.reduce((n, r) => n + (r.actions ?? 0), 0),
    wrongPer1000: wrongPer1000(runs),
    noEffect: runs.reduce((n, r) => n + (r.noEffect ?? 0), 0),
    perTool: Object.fromEntries(
      Object.entries(byTool).map(([tool, ms]) => [tool, { calls: ms.length, medianMs: median(ms) }]),
    ),
    clicks: {
      all: split(clicks),
      withoutRequests: split(clicks.filter((c) => !c.requests)),
      withRequests: split(clicks.filter((c) => c.requests)),
    },
  };
}

function pairsOf(task, metric) {
  const out = [];
  for (let round = 0; round < rounds; round++) {
    const find = (c) => results.find((r) => r.task === task && r.config === c && r.round === round && measured(r));
    const a = find(configs[0].name);
    const b = find(configs[1].name);
    if (a && b) out.push({ a: a[metric], b: b[metric] });
  }
  return out;
}

function totalsPairs(metric) {
  const out = [];
  for (let round = 0; round < rounds; round++) {
    const sum = (c) => {
      const rs = tasks.map((t) =>
        results.find((r) => r.task === t.id && r.config === c && r.round === round && measured(r)),
      );
      if (rs.some((r) => !r)) return undefined;
      return metric === "peakMiB" ? Math.max(...rs.map((r) => r[metric])) : rs.reduce((n, r) => n + r[metric], 0);
    };
    const a = sum(configs[0].name);
    const b = sum(configs[1].name);
    if (a !== undefined && b !== undefined) out.push({ a, b });
  }
  return out;
}

/**
 * A configuration's traced runs of one task (or of every task): medians of the call time, each
 * phase, the CPU of the server and of its Chrome and the tab's busy main thread, and the server's
 * share (its CPU over the task's wall time, and over the time spent in calls) as a median with the
 * lowest and highest run. Undefined when no run was traced.
 */
function traceCell(config, task) {
  const runs = results.filter(
    (r) => r.config === config && (task === undefined || r.task === task) && measured(r) && r.phases,
  );
  if (!runs.length) return undefined;
  const spread = (list) => {
    const v = list.filter(Number.isFinite);
    return v.length ? { median: median(v), min: Math.min(...v), max: Math.max(...v), n: v.length } : undefined;
  };
  const share = (r, over) => (Number.isFinite(r.cpu?.serverMs) && r[over] > 0 ? r.cpu.serverMs / r[over] : Number.NaN);
  // Phases only from runs with a measured call: a run with none has no phases, not zero ones.
  const timed = runs.filter((r) => r.phases.traced > 0);
  return {
    runs: runs.length,
    wallMs: median(runs.map((r) => r.wallMs)),
    callMs: median(runs.map((r) => r.callMs)),
    phaseRuns: timed.length,
    phases: Object.fromEntries([...PHASES, "other"].map((p) => [p, median(timed.map((r) => r.phases[p]))])),
    serverCpuMs: median(runs.map((r) => r.cpu?.serverMs)),
    browserCpuMs: median(runs.map((r) => r.cpu?.browserMs)),
    // From the runs whose every measured call brought the renderer's number.
    rendererBusyMs: median(runs.map((r) => r.rendererBusyMs)),
    rendererRuns: runs.filter((r) => Number.isFinite(r.rendererBusyMs)).length,
    untracedMs: median(runs.map((r) => r.phases.untracedMs)),
    coverage: spread(runs.map((r) => r.phases.coverage)),
    serverShareOfWall: spread(runs.map((r) => share(r, "wallMs"))),
    serverShareOfCalls: spread(runs.map((r) => share(r, "callMs"))),
  };
}

/** Actions of a configuration's runs by the page's visibility and focus at the action. */
function visibilityTotals(config) {
  const out = {};
  for (const r of results.filter((x) => x.config === config && measured(x)))
    for (const [k, n] of Object.entries(r.visibility ?? {})) out[k] = (out[k] ?? 0) + n;
  return out;
}

const seed = Number(values.seed);
const summary = {
  cells: Object.fromEntries(
    tasks.map((t) => [t.id, Object.fromEntries(configs.map((c) => [c.name, cell(t.id, c.name)]))]),
  ),
  configs: Object.fromEntries(configs.map((c) => [c.name, configTotals(c.name)])),
  visibility: Object.fromEntries(configs.map((c) => [c.name, visibilityTotals(c.name)])),
};
if (results.some((r) => r.phases)) {
  summary.trace = Object.fromEntries(
    [...tasks.map((t) => t.id), "all"].map((id) => [
      id,
      Object.fromEntries(configs.map((c) => [c.name, traceCell(c.name, id === "all" ? undefined : id) ?? null])),
    ]),
  );
}
if (configs.length === 2) {
  summary.paired = {};
  for (const t of tasks) {
    summary.paired[t.id] = Object.fromEntries(METRICS.map((m) => [m, paired(pairsOf(t.id, m), { seed })]));
  }
  summary.paired.all = Object.fromEntries(METRICS.map((m) => [m, paired(totalsPairs(m), { seed })]));
}

const firstBrowser = results.find((r) => r.browser)?.browser;
const report = {
  version: 1,
  kind: "turno-browser-eval",
  // The command, commits, OS, load and start time (UTC) of the run.
  run,
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  machine: {
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
  },
  node: process.version,
  browser: firstBrowser,
  headed: values.headed,
  rounds,
  thinkMs,
  traced: values.trace || configs.some((c) => c.trace === true),
  driver: driver?.name ?? "scripted",
  ...(driver ? { model } : {}),
  tasks: tasks.map((t) => ({ id: t.id, title: t.title })),
  configs: configs.map((c) => ({
    ...c,
    bin: c.bin ? "(another build)" : undefined,
    versions: buildVersions(c.bin ?? DEFAULT_BIN),
  })),
  unsupported: Object.fromEntries(unsupported),
  results,
  summary,
};

if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);

const fmt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "-");

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows
    .map((r) =>
      r
        .map((c, i) => String(c).padEnd(widths[i]))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function deltaCell(p) {
  if (!p || !p.n) return "-";
  const rel = p.relative === undefined ? "" : ` (${p.relative > 0 ? "+" : ""}${Math.round(p.relative * 100)}%)`;
  const ci = p.interval ? ` [${fmt(p.interval[0])}, ${fmt(p.interval[1])}]` : "";
  return `${p.delta > 0 ? "+" : ""}${fmt(p.delta)}${rel} ${p.lower}/${p.higher}${ci}`;
}

if (values.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const v = report.configs[0].versions;
  console.log(
    `\nturno-browser ${v.turnoBrowser ?? "?"} (patchright-core ${v.patchrightCore ?? "?"}), ${firstBrowser ?? "browser unknown"}, ${values.headed ? "headed" : "headless"}, ${rounds} round(s), medians:\n`,
  );
  const rows = [["TASK", "CONFIG", "OK", "STEPS", "ERRORS", "WALL ms", "TOKENS", "OBS TOKENS", "WRONG/1k", "PEAK MiB"]];
  for (const t of tasks) {
    for (const [j, c] of configs.entries()) {
      const s = summary.cells[t.id][c.name];
      if (unsupported.has(c.name)) {
        rows.push([j ? "" : t.id, c.name, "unsupported", "", "", "", "", "", "", ""]);
        continue;
      }
      rows.push([
        j ? "" : t.id,
        c.name,
        `${s.ok}/${s.runs}`,
        fmt(s.calls),
        fmt(s.errors),
        fmt(s.wallMs),
        fmt(s.tokens),
        fmt(s.observationTokens),
        Number.isFinite(s.wrongPer1000) ? String(s.wrongPer1000) : "-",
        fmt(s.peakMiB),
      ]);
    }
  }
  console.log(table(rows));
  const measuredConfigs = configs.filter((c) => !unsupported.has(c.name));
  if (measuredConfigs.length) {
    console.log("\nEvery run of each configuration:\n");
    const trow = [["CONFIG", "SUCCESS", "ACTIONS", "WRONG/1k", "NO EFFECT"]];
    for (const c of measuredConfigs) {
      const t = summary.configs[c.name];
      trow.push([
        c.name,
        `${Math.round(t.successRate * 100)}%`,
        fmt(t.actions),
        Number.isFinite(t.wrongPer1000) ? String(t.wrongPer1000) : "-",
        fmt(t.noEffect),
      ]);
    }
    console.log(table(trow));
    const tools = [...new Set(measuredConfigs.flatMap((c) => Object.keys(summary.configs[c.name].perTool)))].sort();
    console.log("\nMedian wall time of one call, ms (calls):\n");
    const prow = [["TOOL", ...measuredConfigs.map((c) => c.name)]];
    for (const tool of tools)
      prow.push([
        tool,
        ...measuredConfigs.map((c) => {
          const x = summary.configs[c.name].perTool[tool];
          return x ? `${fmt(x.medianMs)} (${x.calls})` : "-";
        }),
      ]);
    console.log(table(prow));
    console.log(
      "\nA click, from the page's clock, medians in ms: before the press (find, wait, scroll, move), the press, after the click event (settle wait, requests, result):\n",
    );
    const crow = [["CONFIG", "CLICKS", "BEFORE", "PRESS", "AFTER", "TOTAL"]];
    for (const c of measuredConfigs) {
      const k = summary.configs[c.name].clicks;
      for (const [label, x] of [
        ["all", k.all],
        ["no request", k.withoutRequests],
        ["with requests", k.withRequests],
      ]) {
        if (!x.n) continue;
        crow.push([
          `${c.name}, ${label}`,
          fmt(x.n),
          fmt(x.beforeMs),
          Number.isFinite(x.inputMs) ? x.inputMs.toFixed(1) : "-",
          fmt(x.afterMs),
          fmt(x.totalMs),
        ]);
      }
    }
    console.log(table(crow));
  }
  if (summary.trace) {
    console.log(
      `\nWhere the calls spent their time, medians in ms over the traced runs${thinkMs ? ` (a ${thinkMs} ms pause before each call, left out)` : ""}; SERVER and CHROME are CPU; SHARE is the server's CPU over the task's wall time, median (lowest to highest run):\n`,
    );
    const pct = (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "-");
    const trow = [
      [
        "TASK",
        "CONFIG",
        "WALL",
        "CALLS",
        "GUARD",
        "PACE",
        "ACTION",
        "SETTLE",
        "OBSERVE",
        "SERIALIZE",
        "OTHER",
        "SERVER",
        "CHROME",
        "RENDERER",
        "TRACED",
        "SHARE",
      ],
    ];
    const short = [];
    for (const id of [...tasks.map((t) => t.id), "all"]) {
      let first = true;
      for (const c of configs) {
        const x = summary.trace[id][c.name];
        if (!x) continue;
        const s = x.serverShareOfWall;
        trow.push([
          first ? id : "",
          c.name,
          fmt(x.wallMs),
          fmt(x.callMs),
          ...[...PHASES, "other"].map((p) => fmt(x.phases[p])),
          fmt(x.serverCpuMs),
          fmt(x.browserCpuMs),
          fmt(x.rendererBusyMs),
          x.coverage ? pct(x.coverage.median) : "-",
          s ? `${pct(s.median)} (${pct(s.min)} to ${pct(s.max)})` : "-",
        ]);
        first = false;
        if (x.phaseRuns < x.runs)
          short.push(`  ${id} ${c.name}: phases from ${x.phaseRuns} of ${x.runs} runs, the rest had no measured call`);
        if (x.rendererRuns < x.runs)
          short.push(
            `  ${id} ${c.name}: RENDERER from ${x.rendererRuns} of ${x.runs} runs, the rest had calls without the renderer's number`,
          );
      }
    }
    console.log(table(trow));
    for (const line of short) console.log(line);
    console.log(
      "  RENDERER: the busy main thread of the tab's renderer process, every tab in it. TRACED: the share of call time in calls that came back measured.",
    );
    const counted = {};
    const note = (what, why, n) => {
      counted[what] ??= {};
      counted[what][why] = (counted[what][why] ?? 0) + n;
    };
    for (const r of results) {
      for (const [why, n] of Object.entries(r.cpuMissing ?? {})) note("calls with no CPU numbers", why, n);
      for (const [why, n] of Object.entries(r.untraced ?? {})) note("calls sent again unmeasured", why, n);
      if (r.cpu?.missing) note("runs with no process CPU", r.cpu.missing, 1);
    }
    for (const [what, reasons] of Object.entries(counted))
      for (const [why, n] of Object.entries(reasons)) console.log(`  ${what}: ${n}, ${why}`);
  }
  const vis = Object.entries(summary.visibility).filter(([, v]) => Object.keys(v).length);
  if (vis.length) {
    console.log("\nActions by the page's visibility and focus when they reached it:\n");
    for (const [name, v] of vis)
      console.log(
        `  ${name}: ${Object.entries(v)
          .map(([k, n]) => `${k} ${n}`)
          .join(", ")}`,
      );
  }
  if (driver) {
    console.log(`\n${driver.name} on ${model}, per task (medians): success, seconds, dollars, steps\n`);
    for (const t of tasks) {
      for (const c of measuredConfigs) {
        const s = summary.cells[t.id][c.name];
        const usd = s.model?.costUsd;
        const dollars = Number.isFinite(usd) ? `$${usd.toFixed(4)}` : "$ n/a";
        const seconds = Number.isFinite(s.wallMs) ? `${(s.wallMs / 1000).toFixed(1)} s` : "- s";
        const tok = s.model
          ? `; model turns ${fmt(s.model.turns)}, tokens in ${fmt(s.model.inputTokens)} (cached ${fmt(s.model.cachedInputTokens)}), out ${fmt(s.model.outputTokens)}`
          : "";
        const label = configs.length > 1 ? `${t.id} ${c.name}` : t.id;
        console.log(
          `${label}: ${s.ok}/${s.runs}, ${seconds}, ${dollars}, ${fmt(s.calls)} steps, ${s.wrongElement} wrong-element${tok}`,
        );
      }
    }
    const runsCalled = results.filter((r) => r.toolsCalled);
    const called = {};
    for (const r of runsCalled)
      for (const [tool, n] of Object.entries(r.toolsCalled)) called[tool] = (called[tool] ?? 0) + n;
    console.log(
      `\nTools called over ${runsCalled.length} run(s): ${Object.entries(called)
        .sort((a, b) => b[1] - a[1])
        .map(([tool, n]) => `${tool} ${n}`)
        .join(", ")}`,
    );
  }
  if (summary.paired && !unsupported.size) {
    console.log(
      `\n${configs[1].name} minus ${configs[0].name}, median of paired differences (relative to A), then pairs where B was lower/higher${rounds >= 5 ? ", then a 95% bootstrap interval" : ""}:\n`,
    );
    const prow = [["TASK", "WALL ms", "CALLS", "TOKENS", "OBS TOKENS", "PEAK MiB"]];
    for (const id of [...tasks.map((t) => t.id), "all"]) {
      const p = summary.paired[id];
      prow.push([
        id,
        deltaCell(p.wallMs),
        deltaCell(p.calls),
        deltaCell(p.tokens),
        deltaCell(p.observationTokens),
        deltaCell(p.peakMiB),
      ]);
    }
    console.log(table(prow));
    if (rounds < 5) console.log("\nUse --rounds 5 or more before trusting a difference.");
  }
  for (const [name, why] of unsupported) console.log(`\n${name}: not supported by this server (${why})`);
  const failed = results.filter((r) => r.status === "failed" || r.status === "error");
  if (failed.length) {
    console.log("\nFailed runs:");
    for (const r of failed) console.log(`  round ${r.round + 1} ${r.task} ${r.config}: ${r.detail}`);
  }
}

process.exit(results.some((r) => r.status === "failed" || r.status === "error") ? 1 : 0);
