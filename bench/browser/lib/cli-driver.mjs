// What the coding agent CLI drivers (bench/browser/drivers) share: the prompt, the answer of a
// read-only task, a clean environment for the child CLI, and running it with a time limit.

import { spawn, spawnSync } from "node:child_process";

/**
 * The request a model-driven run gets: the same words for every CLI. `tools` names the tools;
 * bench:compare gives every server the same neutral words.
 */
export function promptFor(goal, startUrl, tools = "the turno-browser tools (browser_*)") {
  return [
    `You control a web browser through ${tools}. The browser is already running.`,
    `Start at this page: ${startUrl}`,
    `Task: ${goal}`,
    "Use only the browser tools, and do not ask questions: act until the task is done.",
    "When it is done, reply with one short line. If the task asks a question, reply with the answer only.",
  ].join("\n");
}

/**
 * The answer of a read-only task from the model's last message: the message itself, or the one
 * number in it when it is wrapped in words or a currency sign ("$12.34.", "The price is 12.34").
 */
export function answerOf(text) {
  const t = String(text ?? "").trim();
  const numbers = t.match(/-?\d+(?:\.\d+)?/g) ?? [];
  return numbers.length === 1 ? numbers[0] : t;
}

/**
 * The environment of the child CLI: this one, without the variables a parent coding agent
 * session sets (so a run from inside Claude Code or Codex starts as a fresh top-level session).
 * The account settings (HOME, CLAUDE_CONFIG_DIR, CODEX_HOME) stay, because the login lives there.
 */
export function childEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|CLAUDE_EFFORT|CODEX_SESSION_ID|CODEX_THREAD_ID|CODEX_SANDBOX.*)$/.test(k)
    )
      continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/** Why a model-driven run cannot happen here, or undefined: CI never runs one. */
export function ciReason() {
  return process.env.CI
    ? "CI is set: model-driven runs need a local CLI and its login, so they never run in CI"
    : undefined;
}

/** True when `cmd` runs (`cmd --version` exits 0). */
export function hasCommand(cmd) {
  const r = spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 15_000 });
  return r.status === 0;
}

/**
 * Runs a CLI to the end or until `timeoutMs`, in its own process group so a time-out also stops
 * the MCP servers it started. Resolves with the exit code, stdout and the tail of stderr.
 */
export function runCli(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    const kill = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onSignal = () => kill();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      kill();
      resolveRun({ code, stdout, stderr, timedOut });
    });
  });
}
