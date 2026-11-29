// Tests for the model-driven eval runs that need no model: the bridge a CLI talks to, reading
// what each CLI reports, and the guarantee that the drivers never run in CI. Run by `pnpm check`.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import claudeCode, { parseClaudeResult } from "./drivers/claude-code.mjs";
import codex, { parseCodexEvents } from "./drivers/codex.mjs";
import { startBridge } from "./lib/bridge.mjs";
import { answerOf } from "./lib/cli-driver.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(join(ROOT, "packages/browser/package.json"));
const sdk = (p) => import(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${p}`)).href);

test("the bridge shows a CLI only the browser tools, refuses the rest and records calls through the run's agent", async () => {
  const calls = [];
  const agent = {
    async call(name, args) {
      calls.push({ name, args });
      return { error: false, content: [{ type: "text", text: `clicked ${args.target}` }] };
    },
  };
  const schema = (props) => ({ type: "object", properties: props });
  const tools = [
    { name: "browser_click", description: "Click", inputSchema: schema({ target: { type: "string" } }) },
    { name: "browser_batch", description: "Batch", inputSchema: schema({ actions: { type: "array" } }) },
    { name: "browser_snapshot", description: "Snapshot", inputSchema: schema({ filename: { type: "string" } }) },
    { name: "browser_run_code_unsafe", description: "Code", inputSchema: schema({ code: { type: "string" } }) },
  ];
  const bridge = await startBridge({ agent, tools });
  const { Client } = await sdk("client/index.js");
  const { StdioClientTransport } = await sdk("client/stdio.js");
  const entry = bridge.mcpServer();
  const client = new Client({ name: "test", version: "0.0.0" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: entry.command,
        args: entry.args,
        env: { PATH: process.env.PATH, ...entry.env },
      }),
    );
    const listed = (await client.listTools()).tools;
    assert.deepEqual(
      listed.map((t) => t.name),
      ["browser_click", "browser_batch", "browser_snapshot"],
    );
    assert.equal(listed[2].inputSchema.properties.filename, undefined);
    const res = await client.callTool({ name: "browser_click", arguments: { target: "e3" } });
    assert.equal(res.content[0].text, "clicked e3");
    assert.deepEqual(calls, [{ name: "browser_click", args: { target: "e3" } }]);
    for (const [name, args] of [
      ["browser_run_code_unsafe", { code: "async (page) => 1" }],
      ["browser_batch", { actions: [{ tool: "browser_run_code_unsafe", arguments: { code: "async () => 1" } }] }],
      ["browser_snapshot", { filename: "/tmp/out.md" }],
    ]) {
      const refused = await client.callTool({ name, arguments: args });
      assert.equal(refused.isError, true, name);
    }
    assert.equal(calls.length, 1);
    const anonymous = await fetch(`${bridge.url}/tools`);
    assert.equal(anonymous.status, 401);
  } finally {
    await client.close();
    await bridge.close();
  }
});

test("a Claude Code result gives the answer, turns, tokens in (with the cache) and out, and the cost", () => {
  const r = parseClaudeResult(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "12.34",
      num_turns: 6,
      total_cost_usd: 0.0056,
      usage: { input_tokens: 10, cache_read_input_tokens: 400, cache_creation_input_tokens: 90, output_tokens: 30 },
      modelUsage: { "claude-haiku-5-5": {} },
    }),
  );
  assert.deepEqual(r, {
    text: "12.34",
    isError: false,
    subtype: "success",
    turns: 6,
    inputTokens: 500,
    cachedInputTokens: 400,
    outputTokens: 30,
    costUsd: 0.0056,
    models: ["claude-haiku-5-5"],
  });
  assert.equal(parseClaudeResult("not json"), undefined);
});

test("Codex events give the last message and the tokens, flag any tool that is not the browser, and fail only on a failed turn", () => {
  const events = [
    { type: "thread.started" },
    { type: "item.completed", item: { type: "error", message: "a warning" } },
    { type: "item.completed", item: { type: "mcp_tool_call", server: "turno-browser", tool: "browser_click" } },
    { type: "item.completed", item: { type: "command_execution", command: "ls" } },
    { type: "error", message: "Reconnecting... 1/5" },
    { type: "item.completed", item: { type: "agent_message", text: "Done." } },
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } },
  ];
  const r = parseCodexEvents(`${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  assert.equal(r.text, "Done.");
  assert.equal(r.inputTokens, 1000);
  assert.equal(r.cachedInputTokens, 800);
  assert.equal(r.outputTokens, 50);
  assert.deepEqual(r.otherTools, ["command_execution"]);
  assert.deepEqual(r.failures, []);
  assert.equal(parseCodexEvents("").empty, true);
});

test("a read-only task's answer is the one number in the model's reply", () => {
  assert.equal(answerOf("12.34"), "12.34");
  assert.equal(answerOf("The price is $12.34."), "12.34");
  assert.equal(answerOf("Between 1.00 and 2.00"), "Between 1.00 and 2.00");
});

test("the drivers never run in CI", async () => {
  const saved = process.env.CI;
  process.env.CI = "true";
  try {
    for (const driver of [claudeCode, codex]) {
      const r = await driver.available();
      assert.equal(r.ok, false);
      assert.match(r.reason, /CI/);
    }
  } finally {
    if (saved === undefined) delete process.env.CI;
    else process.env.CI = saved;
  }
});
