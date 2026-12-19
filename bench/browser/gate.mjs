#!/usr/bin/env node
// The release gate of the short bench (.github/workflows/short-bench.yml). Reads a paired report
// of eval.mjs (A: the version on npm, B: this build) and a report of secrets.mjs, prints a
// Markdown summary and exits 1 when B regresses:
//   - a run of either side errors, or a task passes 2 or more runs fewer in B than in A;
//   - a task passes exactly 1 run fewer, and its re-run alone (5 paired rounds, --rerun) passes
//     fewer runs in B again, or there is no re-run of it (--rerun-tasks lists the tasks to re-run,
//     none when a run of the first pass errored, since that fails already);
//   - the secrets scan of B finds a vault value in a tool result or a file, or B's sign-in did
//     not happen, a call errored, a file was too big to scan (>= 64 MiB), or B has no result;
//   - the median paired difference of the 11-task totals per round, relative to A, is above
//     LIMITS (peak memory: the highest task of the round);
//   - the median call of a tool that both sides called at least 5 times is slower in B than in A
//     by more than 15% and 20 ms (TOOL_LIMITS).
//
//   node bench/browser/gate.mjs --rerun-tasks eval.json                   (prints form,tabs)
//   node bench/browser/gate.mjs eval.json secrets.json [--rerun rerun.json] >> "$GITHUB_STEP_SUMMARY"

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/**
 * From the paired 6-round runs of the 0.17.0 and 0.18.0 release benches. Calls never changed
 * between rounds of one build, and tokens by at most 31 of 14,450 (0.2%). Over every 3 of those
 * rounds, the paired difference in wall time stayed within -1.5% and +2.3%, and in peak memory
 * within -0.4% and +0.6%.
 */
export const LIMITS = { wallMs: 0.1, calls: 0, tokens: 0.01, observationTokens: 0.01, peakMiB: 0.03 };

/**
 * A tool's median call in B fails when it is slower than A's by more than `relative` and by more
 * than `ms` (a tool that jumps from 27 to 239 ms is caught, noise on a 5 ms call is not), and
 * only when both sides have `minCalls` calls of it, which is too few to tell a median otherwise.
 */
const TOOL_LIMITS = { relative: 0.15, ms: 20, minCalls: 5 };

const n = (x) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "-");
// In hundredths of a percent, so the printed value and the comparison are the same number.
const bp = (x) => Math.round(x * 10000);
const pct = (x) => `${x > 0 ? "+" : ""}${(bp(x) / 100).toFixed(2)}%`;
const sides = (report) => report.configs.map((c) => c.name);
const okOf = (c, [A, B]) => `${c[A].ok}/${c[A].runs} · ${c[B].ok}/${c[B].runs}`;
const errored = (results) => results.some((r) => r.status === "error" || r.status === "unsupported");

/** Tasks whose first pass dropped exactly one run in B: the workflow re-runs them alone. */
export function rerunTasks(evalReport) {
  const [A, B] = sides(evalReport);
  if (errored(evalReport.results)) return [];
  return Object.entries(evalReport.summary.cells)
    .filter(([, c]) => c[A].ok - c[B].ok === 1)
    .map(([task]) => task);
}

export function gate(evalReport, secretsReport, rerunReport) {
  const [A, B] = sides(evalReport);
  const { cells, paired } = evalReport.summary;
  const failures = [];
  const reruns = [];
  for (const r of [...evalReport.results, ...(rerunReport?.results ?? [])])
    if (r.status === "error" || r.status === "unsupported") failures.push(`${r.task} on ${r.config}: ${r.status}`);
  const rows = Object.entries(cells).map(([task, c]) => {
    const first = `${task}: ${c[B].ok}/${c[B].runs} runs passed, ${c[A].ok}/${c[A].runs} on npm`;
    const again = rerunReport?.summary.cells[task];
    if (c[A].ok - c[B].ok >= 2) failures.push(first);
    else if (c[A].ok - c[B].ok === 1 && !again)
      failures.push(`${first}, and no re-run${errored(evalReport.results) ? " (a run errored)" : ""}`);
    else if (c[A].ok - c[B].ok === 1) {
      const reproduced = again[B].ok < again[A].ok;
      reruns.push(`${first}; re-run alone ${okOf(again, [A, B])}: ${reproduced ? "reproduced" : "did not reproduce"}`);
      if (reproduced) failures.push(reruns.at(-1));
    }
    const ab = (m) => `${n(c[A][m])} / ${n(c[B][m])}`;
    return `| ${task} | ${okOf(c, [A, B])} | ${ab("wallMs")} | ${ab("calls")} | ${ab("tokens")} | ${ab("observationTokens")} | ${ab("peakMiB")} |`;
  });
  const total = Object.entries(LIMITS).map(([m, limit]) => {
    const p = paired.all[m];
    if (!p.n) failures.push(`${m}: no round ran every task on both sides`);
    else if (bp(p.delta / p.a) > bp(limit)) failures.push(`${m}: ${pct(p.delta / p.a)}, limit ${pct(limit)}`);
    return p.n ? `${n(p.a)} / ${n(p.b)} (${pct(p.delta / p.a)}, limit ${pct(limit)})` : "-";
  });
  // A total can stay within its limit while one tool got much slower: each tool's median call too.
  const perTool = (side) => evalReport.summary.configs?.[side]?.perTool;
  const callsOf = (side) => Object.values(cells).reduce((s, c) => s + (c[side].calls ?? 0), 0);
  for (const side of [A, B]) {
    const tools = perTool(side);
    if (!tools) failures.push(`per-tool medians: the report has none for ${side}`);
    else if (!Object.keys(tools).length && callsOf(side) > 0)
      failures.push(`per-tool medians: none for ${side}, which made ${n(callsOf(side))} calls`);
    for (const [tool, t] of Object.entries(tools ?? {}))
      if (!Number.isFinite(t?.calls) || !Number.isFinite(t?.medianMs))
        failures.push(`per-tool medians: ${tool} of ${side} is not a number of calls and a median`);
  }
  for (const [tool, a] of Object.entries(perTool(A) ?? {})) {
    const b = perTool(B)?.[tool];
    if (!b || Math.min(a.calls, b.calls) < TOOL_LIMITS.minCalls) continue;
    const slower = b.medianMs - a.medianMs;
    if (bp(slower / a.medianMs) > bp(TOOL_LIMITS.relative) && slower > TOOL_LIMITS.ms)
      failures.push(
        `${tool}: median call ${n(b.medianMs)} ms against ${n(a.medianMs)} ms (${pct(slower / a.medianMs)}, +${n(slower)} ms), limit ${pct(TOOL_LIMITS.relative)} and +${TOOL_LIMITS.ms} ms`,
      );
  }
  const ok = (side) => Object.values(cells).reduce((s, c) => s + c[side].ok, 0);
  const runs = (side) => Object.values(cells).reduce((s, c) => s + c[side].runs, 0);
  const scanned = secretsReport.results.find((r) => r.config === B) ?? { error: "no result" };
  const { signedIn, errors, toolOutput, files, tooBigToScan = [] } = scanned;
  if (scanned.error || !signedIn || errors || toolOutput || files || tooBigToScan.length) {
    const what = `signed in ${signedIn}, errored calls ${errors}, copies in tool results ${toolOutput}, in files ${files}`;
    failures.push(`secrets of ${B}: ${scanned.error ?? `${what}, files too big to scan ${tooBigToScan.length}`}`);
  }
  const secrets = secretsReport.results.map((r) =>
    r.error
      ? `| ${r.config} | did not run: ${r.error} | - | - | - | - | - |`
      : `| ${r.config} | ${r.signedIn ? "yes" : "no"} | ${r.calls} | ${r.errors} | ${r.toolOutput} | ${r.files} | ${r.tooBigToScan.length} |`,
  );
  const version = (i) => evalReport.configs[i].versions?.turnoBrowser ?? "?";
  const markdown = [
    `### Short bench: turno-browser ${version(0)} (${A}) against ${version(1)} (${B})`,
    "",
    `${evalReport.rounds} paired rounds, ${evalReport.browser ?? "browser unknown"}, ${evalReport.machine?.platform ?? "platform unknown"}. Medians per task; the last row is the median paired difference of the totals per round.`,
    "",
    failures.length ? `**Failed:**\n\n${failures.map((f) => `- ${f}`).join("\n")}` : "**Passed.**",
    "",
    ...(reruns.length ? ["Re-runs of a task that dropped one run:", "", ...reruns.map((r) => `- ${r}`), ""] : []),
    `| Task | OK ${A} · ${B} | Wall ms | Calls | Tokens | Observation tokens | Peak MiB |`,
    "|---|---|---|---|---|---|---|",
    ...rows,
    `| **All** | ${ok(A)}/${runs(A)} · ${ok(B)}/${runs(B)} | ${total.join(" | ")} |`,
    "",
    "| Secrets scan | Signed in | Calls | Errored calls | Vault values in tool results | In files | Files >= 64 MiB, not scanned |",
    "|---|---|---|---|---|---|---|",
    ...secrets,
    "",
  ].join("\n");
  return { ok: failures.length === 0, failures, markdown };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = { rerun: { type: "string" }, "rerun-tasks": { type: "boolean" } };
  const { values, positionals } = parseArgs({ options, allowPositionals: true });
  if (positionals.length !== (values["rerun-tasks"] ? 1 : 2)) {
    console.error(
      "usage: gate.mjs --rerun-tasks <eval.json>\n       gate.mjs <eval.json> <secrets.json> [--rerun <rerun.json>]",
    );
    process.exit(2);
  }
  const read = (f) => JSON.parse(readFileSync(f, "utf8"));
  if (values["rerun-tasks"]) console.log(rerunTasks(read(positionals[0])).join(","));
  else {
    const result = gate(read(positionals[0]), read(positionals[1]), values.rerun && read(values.rerun));
    console.log(result.markdown);
    process.exit(result.ok ? 0 : 1);
  }
}
