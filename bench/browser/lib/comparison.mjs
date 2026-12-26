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
