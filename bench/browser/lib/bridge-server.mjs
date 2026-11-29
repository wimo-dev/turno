#!/usr/bin/env node
// The stdio MCP server a coding agent CLI starts during a model-driven eval run (see bridge.mjs):
// it lists the run's tools and forwards each call to the eval process. It reads nothing and
// writes nothing on disk.

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const require = createRequire(join(ROOT, "packages/browser/package.json"));
const sdk = (p) => import(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${p}`)).href);

const url = process.env.TURNO_EVAL_BRIDGE_URL;
const token = process.env.TURNO_EVAL_BRIDGE_TOKEN;
if (!url || !token) {
  process.stderr.write("bridge-server: TURNO_EVAL_BRIDGE_URL and TURNO_EVAL_BRIDGE_TOKEN are required\n");
  process.exit(2);
}
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

const { Server } = await sdk("server/index.js");
const { StdioServerTransport } = await sdk("server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = await sdk("types.js");

const { tools, instructions } = await (await fetch(`${url}/tools`, { headers })).json();
const server = new Server(
  { name: process.env.TURNO_EVAL_BRIDGE_NAME || "turno-browser", version: "0.0.0-eval" },
  { capabilities: { tools: {} }, ...(instructions ? { instructions } : {}) },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const res = await fetch(`${url}/call`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: req.params.name, arguments: req.params.arguments ?? {} }),
  });
  if (!res.ok) return { isError: true, content: [{ type: "text", text: `eval bridge: HTTP ${res.status}` }] };
  return await res.json();
});
await server.connect(new StdioServerTransport());
