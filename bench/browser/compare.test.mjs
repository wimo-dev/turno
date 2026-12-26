// Tests for bench:compare that need no model and no server: the bridge enforces another server's
// policy, and the suite reads each server's refs (the wrong-element count depends on it). Run by
// `pnpm check`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { auditActions } from "./lib/audit.mjs";
import { compareOptions, spendNotice } from "./lib/comparison.mjs";
import { startBridge } from "./lib/bridge.mjs";
import { Agent } from "./lib/server.mjs";
import { subjectById } from "./lib/subjects.mjs";

const schema = (props) => ({ type: "object", properties: props });

/** Calls the bridge the way its stdio server does. */
async function callBridge(bridge, token, name, args) {
  const res = await fetch(`${bridge.url}/call`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ name, arguments: args }),
  });
  return res.json();
}

test("another server's policy: its file arguments are gone and every step of its batch tool is checked", async () => {
  const calls = [];
  const agent = {
    async call(name) {
      calls.push(name);
      return { error: false, content: [{ type: "text", text: "done" }] };
    },
  };
  const tools = [
    { name: "click", inputSchema: schema({ ref: { type: "string" } }) },
    { name: "run_plan", inputSchema: schema({ steps: { type: "array" } }) },
    { name: "file_upload", inputSchema: schema({ path: { type: "string" } }) },
    { name: "configure_session", inputSchema: schema({ profile: { type: "string" } }) },
  ];
  const pb = await startBridge({ agent, tools, policy: subjectById("public-browser").policy });
  const ab = await startBridge({
    agent,
    tools: [
      { name: "agent_browser_open", inputSchema: schema({ url: { type: "string" }, extraArgs: { type: "array" } }) },
    ],
    policy: subjectById("agent-browser").policy,
  });
  try {
    const token = (b) => b.mcpServer().env.TURNO_EVAL_BRIDGE_TOKEN;
    const shown = await (await fetch(`${pb.url}/tools`, { headers: { authorization: `Bearer ${token(pb)}` } })).json();
    assert.deepEqual(
      shown.tools.map((t) => t.name),
      ["click", "run_plan"],
    );
    const openTool = (
      await (await fetch(`${ab.url}/tools`, { headers: { authorization: `Bearer ${token(ab)}` } })).json()
    ).tools[0];
    assert.deepEqual(Object.keys(openTool.inputSchema.properties), ["url"]);
    for (const [bridge, name, args] of [
      [pb, "file_upload", { path: "/etc/hosts" }],
      [
        pb,
        "run_plan",
        {
          steps: [
            { tool: "click", params: { ref: "e1" } },
            { tool: "file_upload", params: { path: "/x" } },
          ],
        },
      ],
      [pb, "run_plan", { steps: [{ tool: "run_plan", params: { steps: [] } }] }],
      [ab, "agent_browser_open", { url: "http://localhost", extraArgs: ["--profile", "Default"] }],
      [ab, "agent_browser_open", { url: "file:///etc/hosts" }],
      [pb, "run_plan", { steps: [{ tool: "navigate", params: { url: " FILE:///Users" } }] }],
    ]) {
      const r = await callBridge(bridge, token(bridge), name, args);
      assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
    }
    assert.deepEqual(calls, []);
    const ok = await callBridge(pb, token(pb), "run_plan", { steps: [{ tool: "click", params: { ref: "e1" } }] });
    assert.equal(ok.isError, false);
    assert.deepEqual(calls, ["run_plan"]);
  } finally {
    await pb.close();
    await ab.close();
  }
});

test("each server's snapshot refs give the element an action names", async () => {
  const cases = [
    ["chrome-devtools-mcp", 'uid=1_0 RootWebArea "Shop"\n  uid=1_4 button "Apply code"', "click", { uid: "1_4" }],
    [
      "agent-browser",
      '- checkbox "Bacon" [checked=false, ref=e8]\n- button "Submit order" [ref=e1]',
      "agent_browser_click",
      { selector: "@e8" },
    ],
    ["public-browser", '[e1] RootWebArea "Shop"\n  [e7] button#apply "Apply code"', "click", { ref: "e7" }],
  ];
  for (const [id, snapshot, tool, args] of cases) {
    const replies = [snapshot, "clicked"];
    const client = { callTool: async () => ({ content: [{ type: "text", text: replies.shift() }] }) };
    const agent = new Agent(client, subjectById(id).adapter);
    await agent.call("snapshot");
    await agent.call(tool, args);
    const step = agent.steps[1];
    assert.equal(step.kind, "browser_click", id);
    assert.deepEqual(
      step.intents.map((i) => i.name),
      [id === "agent-browser" ? "Bacon" : "Apply code"],
      id,
    );
  }
});

test("a batch's action steps are checked together and count one action each", async () => {
  const replies = ['- button "Save" [ref=e1]\n- textbox "Note" [ref=e2]', "done"];
  const client = { callTool: async () => ({ content: [{ type: "text", text: replies.shift() }] }) };
  const agent = new Agent(client, {
    ...subjectById("turno-browser").adapter,
    batch: subjectById("turno-browser").policy.batch,
  });
  await agent.call("browser_snapshot");
  await agent.call("browser_batch", {
    actions: [
      { tool: "browser_type", arguments: { target: "e2", text: "hi" } },
      { tool: "browser_click", arguments: { target: "e1" } },
    ],
  });
  const step = agent.steps[1];
  const ev = (type, name) => ({ type, t: step.start + 1, names: [name] });
  assert.deepEqual(auditActions(agent.steps, [ev("input", "Note"), ev("click", "Save")]), [
    { step: 1, tool: "browser_batch", outcome: "ok", n: 2 },
  ]);
  assert.equal(auditActions(agent.steps, [ev("click", "Delete")])[0].outcome, "wrong");
});

import fake from "./drivers/fake.mjs";
import { comparisonTasks, definitionWeight } from "./lib/comparison.mjs";

test("every comparison starts on a local fixture", () => {
  assert.equal(comparisonTasks.length, 10);
  for (const task of comparisonTasks) {
    assert.equal(typeof task.run, "function");
    const url = new URL(task.start, "http://127.0.0.1:8000");
    assert.equal(url.protocol, "http:");
    assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
  }
});

test("definition weight counts visible UTF-8 bytes and subtracts the empty turn", () => {
  const shown = { name: "browser_snapshot", inputSchema: schema({}) };
  const tools = [{ ...shown, inputSchema: schema({ filename: { type: "string" } }) }, { name: "hidden" }];
  const size = Buffer.byteLength(`${JSON.stringify([shown])}é`);
  const weight = definitionWeight(subjectById("turno-browser"), tools, "é", { inputTokens: 11 }, { inputTokens: 30 });
  assert.deepEqual(weight, {
    tools: 1,
    excludedTools: ["hidden"],
    bytes: size,
    allTools: 2,
    allBytes: Buffer.byteLength(JSON.stringify(tools)) + 2,
    estimatedTokens: Math.ceil(size / 4),
    allEstimatedTokens: Math.ceil((Buffer.byteLength(JSON.stringify(tools)) + 2) / 4),
    measuredTokens: 19,
  });
  assert.equal(definitionWeight(subjectById("turno-browser"), tools).measuredTokens, undefined);
});

test("scripted calls pass through the bridge and batch policy before reaching the agent", async () => {
  const calls = [];
  const answer = await fake.run({
    tools: ["browser_batch", "browser_snapshot", "browser_navigate"].map((name) => ({ name })),
    policy: subjectById("turno-browser").policy,
    agent: {
      async call(name) {
        calls.push(name);
        return { error: false, content: [{ type: "text", text: "ok" }] };
      },
    },
    task: {
      async run(ctx) {
        for (const step of [
          { tool: "browser_login" },
          { tool: "browser_snapshot", arguments: { filename: "sample" } },
          { tool: "browser_navigate", arguments: { url: "view-source:file:///sample" } },
          { tool: "browser_batch" },
        ]) {
          await assert.rejects(ctx.agent.must("browser_batch", { actions: [step] }), /failed/);
        }
        ctx.answer = await ctx.agent.must("browser_snapshot");
      },
    },
    report: (usage) => assert.equal(usage.costUsd, 0),
  });
  assert.equal(answer, "ok");
  assert.deepEqual(calls, ["browser_snapshot"]);
});

test("a bare bench:compare spends nothing and writes nothing into the repository", () => {
  const options = compareOptions("/tmp/subjects");
  assert.equal(options.driver.default, "fake");
  assert.equal(options["out-dir"].default, undefined);
});

test("a paid driver says how many sessions it starts and what limits them", () => {
  assert.equal(
    spendNotice({ driver: "claude-code", subjects: 2, tasks: 10, rounds: 3, context: true }),
    "compare: claude-code spends model credit: 60 task run(s) and 4 context call(s); --subjects, --tasks and --rounds limit it",
  );
  assert.match(
    spendNotice({ driver: "codex", subjects: 1, tasks: 1, rounds: 1, context: false }),
    /: 1 task run\(s\);/,
  );
});
