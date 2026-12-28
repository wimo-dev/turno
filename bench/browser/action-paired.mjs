#!/usr/bin/env node
// Interleaved action measurements on one browser and one form page.
// node bench/browser/action-paired.mjs [--pairs 30]
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { pairedSummary } from "./lib/action-roundtrips.mjs";
import { startSite } from "./lib/fixtures.mjs";
import { parseTabs, refOf } from "./lib/tasks.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const { values } = parseArgs({ options: { pairs: { type: "string", default: "30" } } });
const pairs = Number(values.pairs);
if (!Number.isInteger(pairs) || pairs < 15) throw new Error("At least 15 pairs are required");
const require = createRequire(join(root, "packages/browser/package.json"));
const sdk = (path) => import(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${path}`)).href);
const { Client } = await sdk("client/index.js");
const { StdioClientTransport } = await sdk("client/stdio.js");
const { playwright } = await import(pathToFileURL(join(root, "packages/browser/dist/upstream.js")).href);
const { chromium } = playwright();
const site = await startSite();
const home = mkdtempSync(join(tmpdir(), "turno-paired-actions-"));
const profile = join(home, "profile");
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), DEBUG: "pw:protocol" };
const bin = join(root, "packages/browser/dist/bin/mcp.js");
const servers = [];
let browser;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function start(mode) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--attach", profile, "--fast-actions", mode],
    env,
    cwd: home,
    stderr: "pipe",
  });
  let pending = "";
  const server = { mode, client: new Client({ name: "bench", version: "0.0.0" }), active: undefined, transport };
  transport.stderr.on("data", (chunk) => {
    pending += chunk.toString();
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) if (server.active && line.includes("pw:protocol SEND")) server.active.cdp++;
  });
  servers.push(server);
  await server.client.connect(transport);
  server.call = async (name, args = {}) => {
    const result = await server.client.callTool({ name, arguments: args });
    const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
    if (result.isError) throw new Error(`${mode} ${name}: ${text}`);
    return text;
  };
  return server;
}
try {
  browser = await chromium.launchPersistentContext(profile, {
    channel: "chrome",
    env,
    headless: true,
    args: ["--remote-debugging-port=0"],
  });
  const off = await start("off");
  await off.call("browser_navigate", { url: `${site.url}/form` });
  const on = await start("on");
  const tabs = parseTabs(await on.call("browser_tabs", { action: "list" }));
  const shared = tabs.find((tab) => tab.url === `${site.url}/form`);
  if (!shared) throw new Error("The shared form tab was not found");
  await on.call("browser_tabs", { action: "select", index: shared.index });
  const byMode = { off, on };
  const samples = { click: [], type: [], fill: [] };
  for (let i = 0; i < pairs; i++) {
    for (const name of Object.keys(samples)) {
      const pair = {};
      for (const mode of i % 2 ? ["on", "off"] : ["off", "on"]) {
        const server = byMode[mode];
        const snap = await server.call("browser_snapshot");
        const target =
          name === "click" ? refOf(snap, "checkbox", "I accept the terms") : refOf(snap, "textbox", "Full name");
        const action =
          name === "click"
            ? ["browser_click", { target }]
            : name === "type"
              ? ["browser_type", { target, text: "Alice" }]
              : ["browser_fill_form", { fields: [{ name: "Full name", type: "textbox", target, value: "Alice" }] }];
        await sleep(50);
        server.active = { cdp: 0 };
        const at = performance.now();
        await server.call(...action);
        server.active.ms = performance.now() - at;
        await sleep(50);
        pair[mode] = server.active;
        server.active = undefined;
      }
      samples[name].push(pair);
    }
  }
  process.stdout.write(
    `${JSON.stringify(Object.fromEntries(Object.entries(samples).map(([name, runs]) => [name, pairedSummary(runs)])), null, 2)}\n`,
  );
} finally {
  for (const server of servers) await server.client.close().catch(() => {});
  await browser?.close();
  await site.close();
  rmSync(home, { recursive: true, force: true });
}
