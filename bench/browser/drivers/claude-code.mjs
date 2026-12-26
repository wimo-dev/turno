// Drives eval tasks with Claude Code in print mode (`claude -p`), on the user's own login.
//
//   pnpm bench:browser --driver claude-code --tasks form,overlay,shadow --rounds 1
//   pnpm bench:browser --driver claude-code --model claude-sonnet-5-5 ...   # a quality run
//
// Each task is one `claude -p` with only the run's turno-browser tools (through the bridge, see
// lib/bridge.mjs): the MCP server is given for this invocation only (--mcp-config with
// --strict-mcp-config, nothing is added to the user's configuration), the built-in tools are
// off (--tools ""), only the bridge's tools are allowed and every other permission is refused
// (dontAsk), no settings files or slash commands load, and the session is not saved. Claude Code
// reports turns, tokens and the cost of the run at list prices, and those go in the report.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge } from "../lib/bridge.mjs";
import { answerOf, childEnv, ciReason, hasCommand, promptFor, runCli } from "../lib/cli-driver.mjs";

const SERVER = "turno-browser";
const TIMEOUT_MS = 300_000;
const MAX_USD_PER_TASK = "1";

/** What a `claude -p --output-format json` run reports. */
export function parseClaudeResult(stdout) {
  let r;
  try {
    r = JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
  if (Array.isArray(r)) r = r.findLast((m) => m.type === "result");
  if (!r || r.type !== "result") return undefined;
  const u = r.usage ?? {};
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  return {
    text: r.result ?? "",
    isError: Boolean(r.is_error),
    subtype: r.subtype,
    turns: r.num_turns,
    inputTokens: (u.input_tokens ?? 0) + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    outputTokens: u.output_tokens ?? 0,
    costUsd: r.total_cost_usd,
    models: Object.keys(r.modelUsage ?? {}),
  };
}

export default {
  name: "claude-code",
  defaultModel: "claude-haiku-5-5",

  async available() {
    const ci = ciReason();
    if (ci) return { ok: false, reason: ci };
    if (!hasCommand("claude")) return { ok: false, reason: "the claude CLI is not installed" };
    const r = await runCli("claude", ["auth", "status", "--json"], {
      cwd: tmpdir(),
      env: childEnv(),
      timeoutMs: 30_000,
    });
    let loggedIn = false;
    try {
      loggedIn = JSON.parse(r.stdout).loggedIn === true;
    } catch {
      /* not JSON: an older CLI or an error */
    }
    return loggedIn ? { ok: true } : { ok: false, reason: "claude is not logged in (claude auth login)" };
  },

  /**
   * One task. bench:compare also passes the server's bridge `policy`, its `instructions`, the
   * name the CLI knows it by (`server`) and the words that name its tools (`toolWords`), and
   * measures what the tool definitions weigh with a fixed `prompt` instead of a task.
   */
  async run({ goal, startUrl, agent, tools, model, report, policy, instructions, server = SERVER, toolWords, prompt }) {
    const dir = mkdtempSync(join(tmpdir(), "turno-eval-claude-"));
    // The MCP config holds the bridge's token: gone even when the suite is stopped with Ctrl-C.
    const cleanup = () => rmSync(dir, { recursive: true, force: true });
    process.once("exit", cleanup);
    const bridge = await startBridge({ agent, tools, policy, instructions, serverName: server });
    try {
      const config = join(dir, "mcp.json");
      writeFileSync(config, JSON.stringify({ mcpServers: { [server]: bridge.mcpServer() } }), { mode: 0o600 });
      const args = [
        "-p",
        prompt ?? promptFor(goal, startUrl, toolWords),
        "--model",
        model ?? this.defaultModel,
        "--output-format",
        "json",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--mcp-config",
        config,
        "--tools",
        "",
        "--allowedTools",
        `mcp__${server}`,
        "--permission-mode",
        "dontAsk",
        "--setting-sources",
        "",
        "--disable-slash-commands",
        "--max-budget-usd",
        MAX_USD_PER_TASK,
      ];
      const t0 = performance.now();
      const run = await runCli("claude", args, { cwd: dir, env: childEnv(), timeoutMs: TIMEOUT_MS });
      const cliMs = Math.round(performance.now() - t0);
      const r = parseClaudeResult(run.stdout);
      report({
        cli: "claude-code",
        model: r?.models?.join(", ") || (model ?? this.defaultModel),
        cliMs,
        ...(r ? { turns: r.turns, inputTokens: r.inputTokens, cachedInputTokens: r.cachedInputTokens } : {}),
        ...(r ? { outputTokens: r.outputTokens, costUsd: r.costUsd } : {}),
      });
      if (run.timedOut) throw new Error(`claude did not finish in ${TIMEOUT_MS / 1000} s`);
      if (!r) throw new Error(`claude exited ${run.code}: ${run.stderr.trim().split("\n").slice(-2).join(" ")}`);
      if (r.isError) throw new Error(`claude: ${r.subtype ?? "error"}: ${r.text.slice(0, 200)}`);
      return answerOf(r.text);
    } finally {
      await bridge.close();
      process.off("exit", cleanup);
      cleanup();
    }
  },
};
