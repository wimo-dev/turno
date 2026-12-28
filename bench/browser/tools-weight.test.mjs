import assert from "node:assert/strict";
import test from "node:test";
import { profileOptions, measureTools, measureResponses } from "./tools-weight.mjs";

test("counts UTF-8 bytes for each definition and the whole array, largest first", () => {
  const small = { name: "a" };
  const large = { name: "b", description: "café", inputSchema: { type: "object", properties: {} } };
  const tools = [small, large];
  const report = measureTools(tools);
  const a = Buffer.byteLength(JSON.stringify(small));
  const b = Buffer.byteLength(JSON.stringify(large));
  assert.equal(b, JSON.stringify(large).length + 1);
  assert.deepEqual(report, {
    count: 2,
    bytes: a + b + 3,
    tokens: Math.ceil((a + b + 3) / 4),
    tools: [
      { name: "b", bytes: b, tokens: Math.ceil(b / 4) },
      { name: "a", bytes: a, tokens: Math.ceil(a / 4) },
    ],
  });
  assert.deepEqual(tools, [small, large]);
});

test("the two local profiles differ only in the client's sampling capability", () => {
  const off = profileOptions("default");
  const on = profileOptions("sampling");
  assert.deepEqual(off.capabilities, {});
  assert.equal(off.env.TURNO_BROWSER_ACT_CLI, "off");
  assert.deepEqual(on, { ...off, capabilities: { sampling: {} } });
  assert.throws(() => profileOptions("unknown"), /profile/);
});

test("counts the full response separately from the definitions", () => {
  const tools = [{ name: "a" }];
  const reply = { jsonrpc: "2.0", id: 1, result: { tools } };
  const bytes = Buffer.byteLength(JSON.stringify(reply));
  assert.deepEqual(measureResponses([reply]), {
    ...measureTools(tools),
    response: { bytes, tokens: Math.ceil(bytes / 4) },
  });
});
