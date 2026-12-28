#!/usr/bin/env node
// Measure each action on the evaluation form. Run after building the browser package.
// node bench/browser/action-roundtrips.mjs [--runs 30] [--bin path]
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { summarize } from "./lib/action-roundtrips.mjs";
import { startSite } from "./lib/fixtures.mjs";
import { refOf } from "./lib/tasks.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const { values } = parseArgs({ options: { runs: { type: "string", default: "30" }, bin: { type: "string" } } });
const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 1) throw new Error("runs must be a positive integer");
const require = createRequire(join(root, "packages/browser/package.json"));
const sdk = (p) => import(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${p}`)).href);
const { Client } = await sdk("client/index.js");
const { StdioClientTransport } = await sdk("client/stdio.js");
const site = await startSite();
const home = mkdtempSync(join(tmpdir(), "turno-bench-actions-"));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [values.bin ?? join(root, "packages/browser/dist/bin/mcp.js"), "--identity", "bench", "--headless"],
  env: {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    DEBUG: "pw:protocol",
    ...(process.env.TURNO_BROWSER_FAST_ACTIONS
      ? { TURNO_BROWSER_FAST_ACTIONS: process.env.TURNO_BROWSER_FAST_ACTIONS }
      : {}),
  },
  cwd: home,
  stderr: "pipe",
});
let active;
let pending = "";
transport.stderr.on("data", (chunk) => {
  pending += chunk.toString();
  const lines = pending.split("\n");
  pending = lines.pop();
  for (const line of lines) {
    if (!active || !line.includes("pw:protocol SEND")) continue;
    const method = /"method":"([^"]+)"/.exec(line)?.[1];
    if (!method) throw new Error("Could not parse a CDP command");
    active.cdp++;
    active.methods[method] = (active.methods[method] ?? 0) + 1;
  }
});
const client = new Client({ name: "bench", version: "0.0.0" });
const textOf = (res) => (res.content ?? []).map((c) => c.text ?? "").join("\n");
async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) throw new Error(`${name}: ${textOf(res)}`);
  return textOf(res);
}
const samples = { click: [], type: [], fill: [] };
try {
  await client.connect(transport);
  await call("browser_navigate", { url: `${site.url}/form` });
  for (let i = 0; i < runs; i++) {
    for (const name of Object.keys(samples)) {
      const snap = await call("browser_snapshot");
      const target =
        name === "click" ? refOf(snap, "checkbox", "I accept the terms") : refOf(snap, "textbox", "Full name");
      const action =
        name === "click"
          ? ["browser_click", { target }]
          : name === "type"
            ? ["browser_type", { target, text: "Alice" }]
            : ["browser_fill_form", { fields: [{ name: "Full name", type: "textbox", target, value: "Alice" }] }];
      await new Promise((resolve) => setTimeout(resolve, 50));
      active = { cdp: 0, methods: {} };
      const start = performance.now();
      await call(...action);
      active.ms = Math.round((performance.now() - start) * 100) / 100;
      await new Promise((resolve) => setTimeout(resolve, 50));
      samples[name].push(active);
      active = undefined;
    }
  }
  const result = Object.fromEntries(
    Object.entries(samples).map(([name, items]) => [name, { ...summarize(items), methods: items.at(-1).methods }]),
  );
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  await client.close().catch(() => {});
  await site.close();
  rmSync(home, { recursive: true, force: true });
}
