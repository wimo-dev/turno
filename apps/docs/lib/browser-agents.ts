/**
 * The agents turno-browser registers itself with, as the site names them. The source of truth is
 * MCP_AGENTS and AGENTS in packages/browser/src/agent-mcp.ts (claude-code, codex, cursor,
 * copilot, gemini, antigravity); the site writes the shorter "Copilot CLI" for "GitHub Copilot
 * CLI".
 */
export const BROWSER_AGENTS = [
  "Claude Code",
  "Codex",
  "Cursor",
  "Copilot CLI",
  "Gemini CLI",
  "Antigravity CLI",
] as const;

/** The same agents as `--agent` takes them (MCP_AGENTS in packages/browser/src/agent-mcp.ts). */
export const BROWSER_AGENT_IDS = ["claude-code", "codex", "cursor", "copilot", "gemini", "antigravity"] as const;

/** A list as a sentence: "a, b and c", with the language's word for "and". */
export function joinList(items: readonly string[], and: string): string {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} ${and} ${items[items.length - 1]}`;
}
