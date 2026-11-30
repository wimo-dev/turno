#!/usr/bin/env node
// A comparative benchmark of browser MCP servers driven by the same real model: the same tasks,
// the same prompt, the same model and the same Chrome for every server; the only difference is
// the MCP server. It finds where turno-browser loses and gives the numbers the docs publish.
//
//   pnpm build && pnpm bench:compare --install          # once: the pinned servers, outside the repo
//   pnpm bench:compare                                  # every subject, every task, 3 rounds
//   pnpm bench:compare --subjects turno-browser,playwright-mcp --tasks form,wikipedia --rounds 1
//   pnpm bench:compare --model claude-sonnet-5-5 --tasks form,tabs,github --name sonnet
//   pnpm bench:compare --list                            # subjects and tasks
//
// Options:
//   --install             install the pinned servers (bench/browser/compare) and exit
//   --subjects-dir <dir>  where they are installed (default: <system temp>/turno-bench-compare-subjects)
//   --subjects <a,b>      only these subjects (default: all)
//   --tasks <a,b>         only these tasks (default: the eval's fixture tasks and the public ones)
//   --rounds <n>          runs of each task per subject (default 3)
//   --driver <name>       claude-code (default) or codex
//   --model <id>          the model (default: the driver's, claude-haiku-5-5 for Claude Code)
//   --skip-context        do not measure what each server's tool definitions weigh in the model's context
//   --out-dir <dir>       where the report goes (default bench/results)
//   --name <suffix>       added to the report's file name
//   --render <file.json>  rewrite that report's markdown from its JSON and exit
//
// Every run starts the subject on a throwaway HOME and browser profile (lib/subjects.mjs), opens
// its browser on a blank fixture page before the clock starts, gives the model the task through
// the bridge (only the subject's policy tools, the same prompt for all), then checks what the
// fixture site received, or for a public task the answer and the page the browser ended on. It
// records success, model turns, tool calls and errors, wall seconds (the CLI included), tokens in
// (cache included) and out, dollars, result bytes, wrong-element actions on the fixture pages and
// peak memory. With the context measurement, each server's tool list (and instructions) is also
// given to the model once with a fixed prompt and no task, and the input tokens are compared with
// the same call on an empty server: that is what the definitions weigh in every turn.
//
// It spends the driver's subscription or API credit: a full run on claude-haiku-5-5 costs a few
// dollars (the report says how much). It never runs in CI.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { auditActions } from "./lib/audit.mjs";
import { startSite } from "./lib/fixtures.mjs";
import { PAGE_PROBE, PUBLIC_TASKS, parseProbe } from "./lib/public-tasks.mjs";
import { memorySampler } from "./lib/server.mjs";
import { median } from "./lib/stats.mjs";
import {
  ALL_SUBJECTS,
  actionCallsOf,
  DEFAULT_SUBJECTS_DIR,
  SUBJECTS,
  evaluateIn,
  installSubjects,
  installedVersion,
  pinnedVersion,
  startSubject,
  subjectById,
  warmUpSubject,
} from "./lib/subjects.mjs";
import { TASKS } from "./lib/tasks.mjs";

const { values } = parseArgs({
  options: {
    install: { type: "boolean", default: false },
    "subjects-dir": { type: "string", default: DEFAULT_SUBJECTS_DIR },
    subjects: { type: "string" },
    tasks: { type: "string" },
    rounds: { type: "string", default: "3" },
    driver: { type: "string", default: "claude-code" },
    model: { type: "string" },
    "skip-context": { type: "boolean", default: false },
    "out-dir": { type: "string", default: join(import.meta.dirname, "..", "results") },
    name: { type: "string" },
    list: { type: "boolean", default: false },
    render: { type: "string" },
  },
});

const log = (msg) => process.stderr.write(`${msg}\n`);
function fail(msg) {
  log(`compare: ${msg}`);
  process.exit(2);
}

const ALL_TASKS = [...TASKS, ...PUBLIC_TASKS];
const dir = values["subjects-dir"];

if (values.list) {
  console.log("Subjects:");
  for (const s of ALL_SUBJECTS)
    console.log(
      `  ${s.id.padEnd(30)} ${s.package === "turno-browser" ? "this repository's build" : `${s.package}@${pinnedVersion(s)}`}${s.variant ? " (only with --subjects)" : ""}`,
    );
  console.log("\nTasks (public ones visit the site named):");
  for (const t of ALL_TASKS)
    console.log(`  ${t.id.padEnd(10)} ${t.public ? `${new URL(t.start).host}: ` : ""}${t.title}`);
  process.exit(0);
}

// Rewrites a report's markdown from its JSON, with the current exclusion notes (no new runs).
if (values.render) {
  const rep = JSON.parse(readFileSync(values.render, "utf8"));
  for (const x of rep.subjects) x.excluded = subjectById(x.id).excluded;
  // Reports written before every action call was counted get the count from their recorded steps.
  const fixture = new Set(rep.tasks.filter((t) => !t.start).map((t) => t.id));
  for (const r of rep.results)
    if (r.actionCalls === undefined && fixture.has(r.task))
      r.actionCalls = actionCallsOf(subjectById(r.subject), r.steps);
  for (const x of rep.subjects) {
    let calls = 0;
    for (const t of rep.tasks) {
      const runs = rep.results.filter((r) => r.task === t.id && r.subject === x.id && r.status !== "error");
      rep.cells[t.id][x.id].actionCalls = runs.reduce((n, r) => n + (r.actionCalls ?? 0), 0);
      calls += rep.cells[t.id][x.id].actionCalls;
    }
    rep.totals[x.id].actionCalls = calls;
  }
  writeFileSync(values.render, `${JSON.stringify(rep, null, 2)}\n`);
  writeFileSync(values.render.replace(/\.json$/, ".md"), markdown(rep));
  log(`compare: rewrote ${values.render} and its .md`);
  process.exit(0);
}

if (values.install) {
  installSubjects(dir);
  log(`compare: installed into ${dir}`);
  process.exit(0);
}

let subjects;
let tasks;
try {
  subjects = values.subjects ? values.subjects.split(",").map(subjectById) : SUBJECTS;
  const ids = values.tasks?.split(",").filter(Boolean);
  for (const id of ids ?? []) if (!ALL_TASKS.some((t) => t.id === id)) throw new Error(`unknown task "${id}"`);
  tasks = ids ? ALL_TASKS.filter((t) => ids.includes(t.id)) : ALL_TASKS;
} catch (err) {
  fail(err.message);
}
const rounds = Number(values.rounds);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) fail("--rounds must be a whole number from 1 to 20");

for (const s of subjects) {
  if (s.package === "turno-browser") continue;
  const have = installedVersion(s, dir);
  if (have !== pinnedVersion(s))
    fail(
      `${s.package}@${pinnedVersion(s)} is not installed in ${dir} (found ${have ?? "nothing"}); run pnpm bench:compare --install`,
    );
}

const DRIVERS = { "claude-code": "./drivers/claude-code.mjs", codex: "./drivers/codex.mjs" };
if (!DRIVERS[values.driver]) fail(`--driver must be one of ${Object.keys(DRIVERS).join(", ")}`);
const driver = (await import(DRIVERS[values.driver])).default;
const why = await driver.available();
if (!why.ok) {
  log(`compare: skipping: ${why.reason}`);
  process.exit(0);
}
const model = values.model ?? driver.defaultModel;

/** What every subject is called in the CLI, and the words the prompt uses for its tools. */
const SERVER = "browser";
const TOOL_WORDS = "the tools of the browser MCP server";
const CONTEXT_PROMPT = "Reply with the single word OK. Do not call any tool.";

/** The tools and instructions the model gets from a running subject (through the bridge). */
async function listed(server) {
  return { tools: (await server.client.listTools()).tools, instructions: server.client.getInstructions?.() };
}

/** Bytes of the tool list as the bridge shows it, and of the instructions. */
function definitionBytes(subject, tools, instructions) {
  const shown = tools.filter((t) => subject.policy.tools.has(t.name));
  const extra = Buffer.byteLength(instructions ?? "");
  return {
    tools: shown.length,
    excludedTools: tools.filter((t) => !subject.policy.tools.has(t.name)).map((t) => t.name),
    bytes: Buffer.byteLength(JSON.stringify(shown)) + extra,
    // The whole list as the server ships it, the excluded tools included: what a client without the bridge gets.
    allTools: tools.length,
    allBytes: Buffer.byteLength(JSON.stringify(tools)) + extra,
  };
}

/** One fixed-prompt call to the model with the subject's tools (or none) in its context. */
async function contextCall(subject, server, withTools) {
  const { tools, instructions } = withTools ? await listed(server) : { tools: [], instructions: undefined };
  let usage;
  try {
    await driver.run({
      prompt: CONTEXT_PROMPT,
      agent: server.agent(),
      tools,
      model,
      policy: subject.policy,
      instructions,
      server: SERVER,
      report: (u) => {
        usage = u;
      },
    });
  } catch (err) {
    log(`compare: context call for ${subject.id}: ${err.message}`);
  }
  return usage;
}

async function measureContext() {
  const out = {};
  for (const s of subjects) {
    let server;
    try {
      server = await startSubject(s, { dir });
      const { tools, instructions } = await listed(server);
      const defs = definitionBytes(s, tools, instructions);
      const empty = await contextCall(s, server, false);
      const full = await contextCall(s, server, true);
      out[s.id] = {
        ...defs,
        estimatedTokens: Math.ceil(defs.bytes / 4),
        allEstimatedTokens: Math.ceil(defs.allBytes / 4),
        measuredTokens:
          Number.isFinite(full?.inputTokens) && Number.isFinite(empty?.inputTokens)
            ? full.inputTokens - empty.inputTokens
            : undefined,
        costUsd: (full?.costUsd ?? 0) + (empty?.costUsd ?? 0),
      };
      log(
        `context ${s.id}: ${defs.tools} tools, ~${out[s.id].estimatedTokens} tokens by bytes, ${out[s.id].measuredTokens ?? "?"} measured`,
      );
    } catch (err) {
      out[s.id] = { error: String(err?.message ?? err) };
      log(`context ${s.id}: ERROR ${err.message}`);
    } finally {
      await server?.stop();
    }
  }
  return out;
}

async function runOne({ subject, task, round }) {
  const base = { task: task.id, subject: subject.id, round };
  const site = await startSite();
  let server;
  try {
    let warm;
    try {
      server = await startSubject(subject, { dir });
      warm = await warmUpSubject(subject, server.call, `${site.url}/blank`);
    } catch (err) {
      return { ...base, status: "error", detail: `start: ${String(err?.message ?? err)}` };
    }
    const sampler = memorySampler(server.pid, server.home);
    const agent = server.agent();
    const ctx = { agent, site };
    const { tools, instructions } = await listed(server);
    let usage;
    let failure;
    const t0 = performance.now();
    try {
      ctx.answer = await driver.run({
        goal: task.goal,
        startUrl: task.public ? task.start : `${site.url}${task.start}`,
        agent,
        tools,
        model,
        policy: subject.policy,
        instructions,
        server: SERVER,
        toolWords: TOOL_WORDS,
        report: (u) => {
          usage = u;
        },
      });
    } catch (err) {
      failure = String(err?.message ?? err);
    }
    const wallMs = Math.round(performance.now() - t0);
    if (task.public && !failure) {
      ctx.page = await evaluateIn(subject, server.call, PAGE_PROBE)
        .then(parseProbe)
        .catch(() => undefined);
    }
    const check = failure
      ? { ok: false, detail: failure }
      : await Promise.resolve(task.check(ctx)).catch((err) => ({ ok: false, detail: String(err?.message ?? err) }));
    const peakMiB = await sampler.stop();
    await new Promise((r) => setTimeout(r, 200));
    const summary = agent.summary();
    const audit = task.public ? [] : auditActions(agent.steps, site.actions);
    const count = (o) => audit.filter((a) => a.outcome === o).length;
    const actionsOf = (...o) => audit.filter((a) => o.includes(a.outcome)).reduce((n, a) => n + a.n, 0);
    const toolsCalled = {};
    for (const s of agent.steps) toolsCalled[s.tool] = (toolsCalled[s.tool] ?? 0) + 1;
    return {
      ...base,
      status: check.ok ? "ok" : "failed",
      ...(check.detail ? { detail: check.detail } : {}),
      // The repository keeps no em dashes, so the model's answer is stored with a hyphen instead.
      ...(ctx.answer !== undefined ? { answer: String(ctx.answer).replaceAll("\u2014", "-").slice(0, 200) } : {}),
      wallMs,
      calls: summary.calls,
      errors: summary.errors,
      resultTokens: summary.tokens,
      peakMiB,
      viewport: warm.viewport,
      browser: warm.browser,
      // Checked actions (a batch counts its action steps), and every action call the run made.
      actions: actionsOf("ok", "wrong", "none"),
      ...(task.public ? {} : { actionCalls: actionsOf("ok", "wrong", "none", "refused", "unnamed") }),
      wrongElement: count("wrong"),
      ...(count("wrong") ? { wrong: audit.filter((a) => a.outcome === "wrong") } : {}),
      toolsCalled,
      model: usage,
      steps: agent.steps.map(({ tool, kind, ms, bytes, error, errorText, args }) => ({
        tool,
        ...(kind ? { kind } : {}),
        ms,
        bytes,
        error,
        ...(errorText ? { errorText } : {}),
        args,
      })),
    };
  } finally {
    await server?.stop();
    await site.close();
  }
}

const startedAt = new Date();
const commit = gitCommit();
const cliVersion = driverVersion(driver.name);
log(
  `compare: ${subjects.length} subject(s) x ${tasks.length} task(s) x ${rounds} round(s), ${driver.name} on ${model}, headless`,
);
const context = values["skip-context"] ? undefined : await measureContext();

// Every round runs every task on every subject; the subject that goes first rotates with the round
// and the task, so a warm cache, a slow site minute or a machine that heats up weighs on all.
const plan = [];
for (let round = 0; round < rounds; round++)
  for (const [i, task] of tasks.entries())
    for (let j = 0; j < subjects.length; j++)
      plan.push({ round, task, subject: subjects[(j + round + i) % subjects.length] });

const day = startedAt.toISOString().slice(0, 10);
const file = `${day}-compare${values.name ? `-${values.name}` : ""}`;
// Each finished run also goes to a scratch file, so a long run that stops halfway keeps its data.
const partial = join(tmpdir(), `${file}.partial.json`);
log(`compare: runs so far go to ${partial}`);

const results = [];
for (const [i, item] of plan.entries()) {
  const r = await runOne(item);
  results.push(r);
  writeFileSync(partial, `${JSON.stringify({ context, results }, null, 2)}\n`);
  const usd = Number.isFinite(r.model?.costUsd) ? `, $${r.model.costUsd.toFixed(4)}` : "";
  const what =
    r.status === "error"
      ? `ERROR (${r.detail})`
      : `${r.status === "ok" ? "ok" : `FAILED (${r.detail})`} ${(r.wallMs / 1000).toFixed(1)} s, ${r.calls} calls, ${r.model?.turns ?? "?"} turns${usd}`;
  log(`[${i + 1}/${plan.length}] round ${item.round + 1} ${item.task.id} ${item.subject.id}: ${what}`);
}

const finishedAt = new Date();
const spread = (list) => {
  const v = list.filter(Number.isFinite);
  return v.length ? { median: median(v), min: Math.min(...v), max: Math.max(...v) } : undefined;
};

function cell(task, subject) {
  const runs = results.filter((r) => r.task === task && r.subject === subject);
  const measured = runs.filter((r) => r.status !== "error");
  const m = (k) => spread(measured.map((r) => r.model?.[k]));
  return {
    runs: runs.length,
    ok: runs.filter((r) => r.status === "ok").length,
    wallMs: spread(measured.map((r) => r.wallMs)),
    calls: spread(measured.map((r) => r.calls)),
    errors: spread(measured.map((r) => r.errors)),
    turns: m("turns"),
    inputTokens: m("inputTokens"),
    cachedInputTokens: m("cachedInputTokens"),
    outputTokens: m("outputTokens"),
    costUsd: m("costUsd"),
    resultTokens: spread(measured.map((r) => r.resultTokens)),
    peakMiB: spread(measured.map((r) => r.peakMiB)),
    actions: measured.reduce((n, r) => n + (r.actions ?? 0), 0),
    actionCalls: measured.reduce((n, r) => n + (r.actionCalls ?? 0), 0),
    wrongElement: measured.reduce((n, r) => n + (r.wrongElement ?? 0), 0),
    failures: runs.filter((r) => r.status !== "ok").map((r) => `round ${r.round + 1}: ${r.detail}`),
  };
}

const cells = Object.fromEntries(
  tasks.map((t) => [t.id, Object.fromEntries(subjects.map((s) => [s.id, cell(t.id, s.id)]))]),
);

/** Per subject over all tasks: successes, the sums of the per-task medians, what every run cost. */
function totals(subject) {
  const cs = tasks.map((t) => cells[t.id][subject]);
  const sum = (k) => cs.reduce((n, c) => n + (c[k]?.median ?? Number.NaN), 0);
  const runs = results.filter((r) => r.subject === subject);
  const actions = cs.reduce((n, c) => n + c.actions, 0);
  const wrong = cs.reduce((n, c) => n + c.wrongElement, 0);
  return {
    runs: runs.length,
    ok: runs.filter((r) => r.status === "ok").length,
    tasksAllOk: cs.filter((c) => c.ok === c.runs).length,
    wallMs: sum("wallMs"),
    calls: sum("calls"),
    turns: sum("turns"),
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    costUsd: sum("costUsd"),
    spentUsd: runs.reduce((n, r) => n + (r.model?.costUsd ?? 0), 0),
    actions,
    actionCalls: cs.reduce((n, c) => n + c.actionCalls, 0),
    wrongPer1000: actions ? Math.round((wrong / actions) * 10000) / 10 : Number.NaN,
  };
}

const byTotals = Object.fromEntries(subjects.map((s) => [s.id, totals(s.id)]));
const spentUsd =
  Object.values(byTotals).reduce((n, t) => n + t.spentUsd, 0) +
  Object.values(context ?? {}).reduce((n, c) => n + (c.costUsd ?? 0), 0);
const firstOf = (id, k) => results.find((r) => r.subject === id && r[k])?.[k];

const report = {
  version: 1,
  kind: "turno-browser-compare",
  // The commit turno-browser and this harness ran from, read when the run starts (uncommitted
  // changes to either say so).
  commit,
  cliVersion,
  startedAt: startedAt.toISOString(),
  finishedAt: finishedAt.toISOString(),
  machine: {
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
  },
  node: process.version,
  headed: false,
  rounds,
  driver: driver.name,
  model,
  prompt: 'lib/cli-driver.mjs promptFor, with the tools named as "the tools of the browser MCP server"',
  subjects: subjects.map((s) => ({
    id: s.id,
    package: s.package,
    version: installedVersion(s, dir),
    browser: firstOf(s.id, "browser"),
    viewport: firstOf(s.id, "viewport"),
    excluded: s.excluded,
  })),
  tasks: tasks.map((t) => ({ id: t.id, title: t.title, ...(t.public ? { start: t.start } : {}) })),
  context,
  spentUsd,
  totals: byTotals,
  cells,
  results,
};

mkdirSync(values["out-dir"], { recursive: true });
writeFileSync(join(values["out-dir"], `${file}.json`), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(join(values["out-dir"], `${file}.md`), markdown(report));
log(`compare: wrote ${join(values["out-dir"], `${file}.json`)} and .md; spent $${spentUsd.toFixed(2)}`);
console.log(markdown(report));

/** The driver CLI's version, from `claude --version` or `codex --version`. */
function driverVersion(name) {
  try {
    const bin = name === "codex" ? "codex" : "claude";
    return execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 15_000 }).trim().split("\n")[0];
  } catch {
    return undefined;
  }
}

function gitCommit() {
  try {
    const git = (...args) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
    return `${git("rev-parse", "--short", "HEAD")}${git("status", "--porcelain", "--", "../../packages/browser", ".") ? " with local changes" : ""}`;
  } catch {
    return undefined;
  }
}

function markdown(rep) {
  const n = (x, d = 0) =>
    Number.isFinite(x) ? x.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }) : "-";
  const s = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "-");
  const range = (x, f) => (x ? (x.min === x.max ? f(x.median) : `${f(x.median)} (${f(x.min)} to ${f(x.max)})`) : "-");
  const ids = rep.subjects.map((x) => x.id);
  const lines = [];
  lines.push(`# Browser MCP servers, same model and tasks (${rep.startedAt.slice(0, 10)})`, "");
  lines.push(
    `${rep.machine.cpu}, ${rep.machine.memoryGiB} GB, ${rep.machine.platform}, Node ${rep.node.replace(/^v/, "")}, headless, ${rep.driver} on \`${rep.model}\`, ${rep.rounds} round(s) per task and server, ${rep.startedAt} to ${rep.finishedAt}${rep.cliVersion ? `, ${rep.cliVersion}` : ""}${rep.commit ? `, turno-browser built from ${rep.commit}` : ""}. Spent $${rep.spentUsd.toFixed(2)} at list prices.`,
    "",
  );
  lines.push("| Server | Version | Browser | Viewport |", "|---|---|---|---|");
  for (const x of rep.subjects)
    lines.push(`| ${x.id} | ${x.version ?? "?"} | ${x.browser ?? "?"} | ${x.viewport ?? "?"} |`);
  lines.push("", "## Totals", "");
  lines.push(
    "Successes over every run; then, over the tasks, the sum of each task's median: wall time (the CLI included), tool calls, model turns, tokens in (cache included) and out, dollars. Wrong-element actions per 1,000 checked actions on the fixture pages, then how many actions were checked of all the action calls (each action step of a batch counted): an action that names its element by selector or text, or a batch holding one, is not checked, and neither is a refused one.",
    "",
  );
  lines.push(
    "| Server | Success | Tasks always passed | Wall | Calls | Turns | Tokens in | Tokens out | Dollars | Wrong/1k | Checked |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const id of ids) {
    const t = rep.totals[id];
    lines.push(
      `| ${id} | ${t.ok}/${t.runs} | ${t.tasksAllOk}/${rep.tasks.length} | ${s(t.wallMs)} | ${n(t.calls)} | ${n(t.turns)} | ${n(t.inputTokens)} | ${n(t.outputTokens)} | $${n(t.costUsd, 3)} | ${Number.isFinite(t.wrongPer1000) ? t.wrongPer1000 : "-"} | ${n(t.actions)} of ${n(t.actionCalls)} |`,
    );
  }
  if (rep.context) {
    lines.push("", "## Tool definitions", "");
    lines.push(
      "What the model gets before any task: the tools the bridge shows (the excluded ones are left out) and the server's instructions. Measured: the input tokens of one fixed-prompt turn with the server, minus the same turn with an empty server. By bytes: the JSON of the tools and the instructions, divided by four.",
      "",
    );
    lines.push(
      "| Server | Tools shown | Measured tokens | By bytes | Whole list as shipped, by bytes | Excluded |",
      "|---|---|---|---|---|---|",
    );
    for (const id of ids) {
      const c = rep.context[id] ?? {};
      lines.push(
        `| ${id} | ${c.tools ?? "-"} | ${n(c.measuredTokens)} | ${n(c.estimatedTokens)} | ${c.allTools ?? "-"} tools, ${n(c.allEstimatedTokens)} | ${(c.excludedTools ?? []).join(", ") || "none"} |`,
      );
    }
  }
  lines.push("", "## Per task", "");
  lines.push("Successes, then medians (range over the rounds): wall time, tool calls, model turns, dollars.", "");
  lines.push(`| Task | ${ids.join(" | ")} |`, `|---|${ids.map(() => "---").join("|")}|`);
  for (const t of rep.tasks) {
    const row = ids.map((id) => {
      const c = rep.cells[t.id][id];
      return `${c.ok}/${c.runs}, ${range(c.wallMs, s)}, ${range(c.calls, (x) => n(x))} calls, ${range(c.turns, (x) => n(x))} turns, $${n(c.costUsd?.median, 4)}`;
    });
    lines.push(`| \`${t.id}\` | ${row.join(" | ")} |`);
  }
  // Why each run failed: the check, the first call that returned an error, and the model's answer.
  const line = (text, max) => {
    const one = String(text).replace(/\s+/g, " ").trim();
    return one.length > max ? `${one.slice(0, max)}...` : one;
  };
  const failed = rep.results
    .filter((r) => r.status !== "ok")
    .map((r) => {
      const err = r.steps?.find((x) => x.errorText);
      const call = err ? ` First call with an error, ${err.tool}: "${line(err.errorText, 160)}".` : "";
      const said = r.answer ? ` The model's answer: "${line(r.answer, 220)}"` : "";
      return `- \`${r.task}\` on ${r.subject}, round ${r.round + 1}: ${line(r.detail, 160)}.${call}${said}`;
    });
  lines.push("", "## Failed runs", "", ...(failed.length ? failed : ["None."]), "");
  // Runs whose numbers were changed by hand after the run, and why (the record's `note`).
  const noted = rep.results
    .filter((r) => r.note)
    .map((r) => `- \`${r.task}\` on ${r.subject}, round ${r.round + 1}: ${r.note}.`);
  if (noted.length) lines.push("## Corrected after the run", "", ...noted, "");
  lines.push("## Excluded tools", "");
  for (const x of rep.subjects) lines.push(`- ${x.id}: ${x.excluded}`);
  lines.push("");
  return lines.join("\n");
}
