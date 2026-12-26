// Drives eval tasks with Codex (`codex exec`), on the user's own login.
//
//   pnpm bench:browser --driver codex --tasks form,overlay,shadow --rounds 1
//   pnpm bench:browser --driver codex --model gpt-5.6-terra ...
//
// Each task is one `codex exec` with the run's turno-browser tools (through the bridge, see
// lib/bridge.mjs) given by `-c mcp_servers...` overrides for this invocation only (its token
// through the environment, not the command line). The user's
// config.toml and rules are not loaded (--ignore-user-config, --ignore-rules), the session is not
// saved (--ephemeral), Codex's databases and logs go to a throwaway directory, the shell, apps,
// plugins, hooks, subagents, image tools and web search are off, the sandbox is read-only on a
// throwaway working directory and nothing is approved. Codex still reads its login from its own
// home (CODEX_HOME or ~/.codex) and may refresh its model list there; nothing else is written.
// Codex reports tokens but not a cost, so the report has no dollars for it. A run where Codex
// used any tool other than the browser fails, so a task cannot pass by another route.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge } from "../lib/bridge.mjs";
import { answerOf, childEnv, ciReason, hasCommand, promptFor, runCli } from "../lib/cli-driver.mjs";

const SERVER = "turno-browser";
const TIMEOUT_MS = 300_000;
const DISABLED = [
  "shell_tool",
  "unified_exec",
  "shell_snapshot",
  "apps",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "image_generation",
  "in_app_browser",
  "plugins",
  "multi_agent",
  "hooks",
  "goals",
  "view_image",
  "sleep_tool",
  "skill_search",
  "tool_suggest",
  "skill_mcp_dependency_install",
];

/** A TOML string. */
const toml = (s) => JSON.stringify(String(s));

/** What a `codex exec --json` run reports: its last message, tokens, and the tools it used that are not the browser. */
export function parseCodexEvents(stdout, server = SERVER) {
  const out = {
    text: "",
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    failures: [],
    warnings: [],
    otherTools: [],
  };
  let turns = 0;
  for (const line of stdout.split("\n")) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "turn.completed") {
      turns++;
      out.inputTokens += e.usage?.input_tokens ?? 0;
      out.cachedInputTokens += e.usage?.cached_input_tokens ?? 0;
      out.outputTokens += e.usage?.output_tokens ?? 0;
    } else if (e.type === "turn.failed") {
      out.failures.push(e.error?.message ?? "the turn failed");
    } else if (e.type === "error") {
      // A stream error Codex retries (a reconnect, say): fatal only when the turn then fails.
      out.warnings.push(e.message ?? "error");
    } else if (e.type === "item.completed" && e.item) {
      const { type } = e.item;
      if (type === "agent_message") out.text = e.item.text ?? "";
      else if (type === "mcp_tool_call") {
        if (e.item.server !== server) out.otherTools.push(`${e.item.server}.${e.item.tool}`);
      } else if (!["reasoning", "error", "todo_list"].includes(type)) out.otherTools.push(type);
    }
  }
  return turns ? out : { ...out, empty: true };
}

export default {
  name: "codex",
  defaultModel: "gpt-5.6-luna",

  async available() {
    const ci = ciReason();
    if (ci) return { ok: false, reason: ci };
    if (!hasCommand("codex")) return { ok: false, reason: "the codex CLI is not installed" };
    const r = await runCli("codex", ["login", "status"], { cwd: tmpdir(), env: childEnv(), timeoutMs: 30_000 });
    return r.code === 0 && /logged in/i.test(r.stdout + r.stderr)
      ? { ok: true }
      : { ok: false, reason: "codex is not logged in (codex login)" };
  },

  /** One task; bench:compare passes the same extra fields as to the Claude Code driver. */
  async run({ goal, startUrl, agent, tools, model, report, policy, instructions, server = SERVER, toolWords, prompt }) {
    const dir = mkdtempSync(join(tmpdir(), "turno-eval-codex-"));
    const cleanup = () => rmSync(dir, { recursive: true, force: true });
    process.once("exit", cleanup);
    const bridge = await startBridge({ agent, tools, policy, instructions, serverName: server });
    try {
      const mcp = bridge.mcpServer();
      const args = [
        "exec",
        "--json",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--skip-git-repo-check",
        "-C",
        dir,
        "-s",
        "read-only",
        "-m",
        model ?? this.defaultModel,
        "-c",
        'model_reasoning_effort="low"',
        "-c",
        'approval_policy="never"',
        "-c",
        'web_search="disabled"',
        "-c",
        `log_dir=${toml(dir)}`,
        "-c",
        `mcp_servers.${server}.command=${toml(mcp.command)}`,
        "-c",
        `mcp_servers.${server}.args=[${mcp.args.map(toml).join(", ")}]`,
        // The bridge's address and token reach its server through Codex's environment, not argv.
        "-c",
        `mcp_servers.${server}.env_vars=[${Object.keys(mcp.env).map(toml).join(", ")}]`,
        "-c",
        `mcp_servers.${server}.tool_timeout_sec=120`,
        "-c",
        `mcp_servers.${server}.default_tools_approval_mode="approve"`,
        ...DISABLED.flatMap((f) => ["--disable", f]),
        prompt ?? promptFor(goal, startUrl, toolWords),
      ];
      const t0 = performance.now();
      const run = await runCli("codex", args, {
        cwd: dir,
        env: childEnv({ ...mcp.env, CODEX_SQLITE_HOME: dir }),
        timeoutMs: TIMEOUT_MS,
      });
      const cliMs = Math.round(performance.now() - t0);
      const r = parseCodexEvents(run.stdout, server);
      report({
        cli: "codex",
        model: model ?? this.defaultModel,
        cliMs,
        inputTokens: r.inputTokens,
        cachedInputTokens: r.cachedInputTokens,
        outputTokens: r.outputTokens,
        ...(r.otherTools.length ? { otherTools: r.otherTools } : {}),
        ...(r.warnings.length ? { warnings: r.warnings.slice(0, 5) } : {}),
      });
      if (run.timedOut) throw new Error(`codex did not finish in ${TIMEOUT_MS / 1000} s`);
      if (r.failures.length) throw new Error(`codex: ${r.failures.join("; ").slice(0, 300)}`);
      if (r.empty) throw new Error(`codex exited ${run.code}: ${run.stderr.trim().split("\n").slice(-2).join(" ")}`);
      if (r.otherTools.length) throw new Error(`codex used tools other than the browser: ${r.otherTools.join(", ")}`);
      return answerOf(r.text);
    } finally {
      await bridge.close();
      process.off("exit", cleanup);
      cleanup();
    }
  },
};
