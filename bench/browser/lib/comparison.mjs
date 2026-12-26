import { exposedTools } from "./bridge.mjs";
import { pickTasks } from "./tasks.mjs";

export const comparisonTasks = pickTasks([
  "form",
  "popup",
  "overlay",
  "slow",
  "tabs",
  "shadow",
  "frames",
  "dialog",
  "find",
  "clicks",
]);
/** bench:compare's options. The default driver spends nothing, and no default writes into the repository. */
export function compareOptions(subjectsDir) {
  return {
    install: { type: "boolean", default: false },
    "subjects-dir": { type: "string", default: subjectsDir },
    subjects: { type: "string" },
    tasks: { type: "string" },
    rounds: { type: "string", default: "3" },
    driver: { type: "string", default: "fake" },
    model: { type: "string" },
    "skip-context": { type: "boolean", default: false },
    "out-dir": { type: "string" },
    name: { type: "string" },
    list: { type: "boolean", default: false },
    render: { type: "string" },
  };
}

/** The line a paid driver prints before its first call: how many model sessions it starts, and what limits them. */
export function spendNotice({ driver, subjects, tasks, rounds, context }) {
  const runs = subjects * tasks * rounds;
  const calls = context ? subjects * 2 : 0;
  return `compare: ${driver} spends model credit: ${runs} task run(s)${calls ? ` and ${calls} context call(s)` : ""}; --subjects, --tasks and --rounds limit it`;
}

/** Bytes of the tool list as the bridge shows it, and of the instructions. */
export function definitionWeight(subject, tools, instructions, empty, full) {
  const shown = exposedTools(tools, subject.policy);
  const extra = Buffer.byteLength(instructions ?? "");
  const bytes = Buffer.byteLength(JSON.stringify(shown)) + extra;
  const allBytes = Buffer.byteLength(JSON.stringify(tools)) + extra;
  return {
    estimatedTokens: Math.ceil(bytes / 4),
    allEstimatedTokens: Math.ceil(allBytes / 4),
    measuredTokens:
      Number.isFinite(full?.inputTokens) && Number.isFinite(empty?.inputTokens)
        ? full.inputTokens - empty.inputTokens
        : undefined,
    tools: shown.length,
    excludedTools: tools.filter((t) => !subject.policy.tools.has(t.name)).map((t) => t.name),
    bytes,
    // The whole list as the server ships it, the excluded tools included: what a client without the bridge gets.
    allTools: tools.length,
    allBytes,
  };
}
