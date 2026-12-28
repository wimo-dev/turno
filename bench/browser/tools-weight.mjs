#!/usr/bin/env node
// pnpm build
// npm install --prefix "$HOME/.cache/turno-bench/playwright-mcp-0.0.88" --ignore-scripts --save-exact @playwright/mcp@0.0.88
// node bench/browser/tools-weight.mjs --json report.json --md report.md
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { estimateTokens, jsonWeight } from "./lib/stats.mjs";

const version = "0.0.88";
const browser = fileURLToPath(new URL("../../packages/browser/", import.meta.url));
const external = join(
  homedir(),
  ".cache",
  "turno-bench",
  `playwright-mcp-${version}`,
  "node_modules",
  "@playwright",
  "mcp",
);

export function profileOptions(profile) {
  if (profile !== "default" && profile !== "sampling") throw new Error(`Unknown profile: ${profile}`);
  return { env: { TURNO_BROWSER_ACT_CLI: "off" }, capabilities: profile === "sampling" ? { sampling: {} } : {} };
}

export function measureTools(tools) {
  const rows = tools.map((tool) => ({ name: tool.name, ...jsonWeight(tool) }));
  rows.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  return { count: tools.length, ...jsonWeight(tools), tools: rows };
}

export function measureResponses(replies) {
  const bytes = replies.reduce((sum, reply) => sum + jsonWeight(reply).bytes, 0);
  return {
    ...measureTools(replies.flatMap((reply) => reply.result.tools)),
    response: { bytes, tokens: estimateTokens(bytes) },
  };
}

async function list(dir, profile) {
  const require = createRequire(join(browser, "package.json"));
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const local = dir === browser;
  if (!local && (pkg.name !== "@playwright/mcp" || pkg.version !== version))
    throw new Error(`Expected @playwright/mcp@${version}`);
  const { env, capabilities } = profileOptions(profile);
  const args = local
    ? [join(browser, "dist/bin/mcp.js"), "--identity", "eval", "--headless"]
    : [join(dir, pkg.bin["playwright-mcp"])];
  const client = new Client({ name: "bench", version: "1" }, { capabilities });
  const home = mkdtempSync(join(tmpdir(), "turno-list-"));
  try {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      cwd: home,
      env: { HOME: home, PATH: home, TMPDIR: home, ...(local ? env : {}) },
    });
    await client.connect(transport);
    // Capture the JSON-RPC envelope before the SDK normalizes tool schemas.
    const replies = [];
    const receive = transport.onmessage;
    transport.onmessage = (message, extra) => {
      if (Array.isArray(message.result?.tools)) replies.push(message);
      receive(message, extra);
    };
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      if (!page.tools.length && !cursor) throw new Error(`Empty tools/list from ${pkg.name}`);
      cursor = page.nextCursor;
    } while (cursor);
    if (!replies.length) throw new Error("Missing tools/list response");
    return { server: pkg.name, version: pkg.version, profile, ...measureResponses(replies) };
  } finally {
    try {
      await client.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
}

function markdown(reports) {
  const label = (r) => `${r.server}@${r.version} (${r.profile})`;
  const lines = [
    "# tools/list",
    "",
    "Response includes the JSON-RPC envelope. Array counts only result.tools, including delimiters.",
    "Each token count is compact JSON UTF-8 bytes divided by four, rounded up. Stdio newlines are excluded.",
    "Sampling enables optional tools through client capabilities. Local agent discovery is disabled.",
    "",
    "| Server (profile) | Tools | Response bytes | Response tokens | Array bytes | Array tokens |",
    "|---|---:|---:|---:|---:|---:|",
  ];
  for (const r of reports)
    lines.push(`| ${label(r)} | ${r.count} | ${r.response.bytes} | ${r.response.tokens} | ${r.bytes} | ${r.tokens} |`);
  for (const r of reports) {
    lines.push("", `## ${label(r)}`, "", "| Tool | Bytes | Tokens |", "|---|---:|---:|");
    for (const t of r.tools) lines.push(`| ${t.name} | ${t.bytes} | ${t.tokens} |`);
  }
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {
    values: { json, md },
  } = parseArgs({ options: { json: { type: "string" }, md: { type: "string" } } });
  if (!json || !md || resolve(json) === resolve(md)) throw new Error("Pass separate --json and --md output files");
  const reports = [
    await list(browser, "default"),
    await list(browser, "sampling"),
    await list(external, "default"),
    await list(external, "sampling"),
  ];
  writeFileSync(json, `${JSON.stringify(reports, null, 2)}\n`);
  writeFileSync(md, markdown(reports));
}
