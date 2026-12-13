#!/usr/bin/env node
// The release gate of the short bench (.github/workflows/short-bench.yml). Reads a paired report
// of eval.mjs (A: the version on npm, B: this build), prints a Markdown summary and exits 1
// when B regresses:
//   - a task passes fewer runs in B than in A, or a run of either side errors;
//   - the median paired difference of the 11-task totals per round, relative to A, is above
//     LIMITS (peak memory: the highest task of the round).
//
//   node bench/browser/gate.mjs eval.json >> "$GITHUB_STEP_SUMMARY"

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * From the paired 6-round runs of the 0.17.0 and 0.18.0 release benches. Calls never changed
 * between rounds of one build, and tokens by at most 31 of 14,450 (0.2%). Over every 3 of those
 * rounds, the paired difference in wall time stayed within -1.5% and +2.3%, and in peak memory
 * within -0.4% and +0.6%.
 */
export const LIMITS = { wallMs: 0.1, calls: 0, tokens: 0.01, observationTokens: 0.01, peakMiB: 0.03 };

const n = (x) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "-");
const pct = (x) => `${x > 0 ? "+" : ""}${Math.round(x * 1000) / 10}%`;

export function gate(evalReport) {
  const [A, B] = evalReport.configs.map((c) => c.name);
  const { cells, paired } = evalReport.summary;
  const failures = [];
  for (const r of evalReport.results)
    if (r.status === "error" || r.status === "unsupported") failures.push(`${r.task} on ${r.config}: ${r.status}`);
  const rows = Object.entries(cells).map(([task, c]) => {
    if (c[B].ok < c[A].ok)
      failures.push(`${task}: ${c[B].ok}/${c[B].runs} runs passed, ${c[A].ok}/${c[A].runs} on npm`);
    const ab = (m) => `${n(c[A][m])} / ${n(c[B][m])}`;
    return `| ${task} | ${c[A].ok}/${c[A].runs} · ${c[B].ok}/${c[B].runs} | ${ab("wallMs")} | ${ab("calls")} | ${ab("tokens")} | ${ab("observationTokens")} | ${ab("peakMiB")} |`;
  });
  const total = Object.entries(LIMITS).map(([m, limit]) => {
    const p = paired.all[m];
    if (!p.n) failures.push(`${m}: no round ran every task on both sides`);
    else if (p.delta / p.a > limit) failures.push(`${m}: ${pct(p.delta / p.a)}, limit ${pct(limit)}`);
    return p.n ? `${n(p.a)} / ${n(p.b)} (${pct(p.delta / p.a)}, limit ${pct(limit)})` : "-";
  });
  const ok = (side) => Object.values(cells).reduce((s, c) => s + c[side].ok, 0);
  const runs = (side) => Object.values(cells).reduce((s, c) => s + c[side].runs, 0);
  const version = (i) => evalReport.configs[i].versions?.turnoBrowser ?? "?";
  const markdown = [
    `### Short bench: turno-browser ${version(0)} (${A}) against ${version(1)} (${B})`,
    "",
    `${evalReport.rounds} paired rounds, ${evalReport.browser ?? "browser unknown"}, ${evalReport.machine?.platform}. Medians per task; the last row is the median paired difference of the totals per round.`,
    "",
    failures.length ? `**Failed:**\n\n${failures.map((f) => `- ${f}`).join("\n")}` : "**Passed.**",
    "",
    `| Task | OK ${A} · ${B} | Wall ms | Calls | Tokens | Observation tokens | Peak MiB |`,
    "|---|---|---|---|---|---|---|",
    ...rows,
    `| **All** | ${ok(A)}/${runs(A)} · ${ok(B)}/${runs(B)} | ${total.join(" | ")} |`,
    "",
  ].join("\n");
  return { ok: failures.length === 0, failures, markdown };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [evalFile] = process.argv.slice(2);
  if (!evalFile) {
    console.error("usage: gate.mjs <eval.json>");
    process.exit(2);
  }
  const result = gate(JSON.parse(readFileSync(evalFile, "utf8")));
  console.log(result.markdown);
  process.exit(result.ok ? 0 : 1);
}
