#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { buildArgv } from "../packages/browser/dist/argv.js";
import { extractBackground } from "../packages/browser/dist/background.js";
import { extractConnect } from "../packages/browser/dist/connect.js";
import { capsEngineClash } from "../packages/browser/dist/defaults.js";
import { createHost, mcpOptionWarnings } from "../packages/browser/dist/host.js";
import { PAGE_SCRIPTS_VAR } from "../packages/browser/dist/page-script-tool.js";
import { allOptInTools } from "../packages/browser/dist/tools.js";
import { toMcpTool, upstream } from "../packages/browser/dist/upstream.js";

const page = new URL("../apps/docs/content/docs/browser/reference/mcp-compatibility.mdx", import.meta.url);
const requirePlaywright = createRequire(import.meta.resolve("@playwright/mcp"));
const version = requirePlaywright("./package.json").version;
const stock = requirePlaywright("playwright-core/lib/coreBundle").tools;
const stockUtils = requirePlaywright("playwright-core/lib/utilsBundle");
const turno = upstream();
const argvOptions = { env: { HOME: "/mcp-reference" }, makeTempDir: () => "/mcp-reference" };

const code = (value) => `\`${value.replaceAll("|", "\\|")}\``;
const names = (values) => values.map(code).join(", ");
const table = (head, rows) =>
  rows.length ? [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n") : "None.";

function capabilities(tools) {
  return [
    ...new Set(tools.browserTools.map((tool) => tool.capability).filter((cap) => !cap.startsWith("core"))),
  ].sort();
}

const stockCaps = capabilities(stock);
const turnoCaps = capabilities(turno.tools);
const stockTools = (caps) =>
  stock.filteredTools({ capabilities: caps }).map(({ schema }) => ({
    name: schema.name,
    inputSchema: stockUtils.z.toJSONSchema(schema.inputSchema),
  }));

const config = await turno.tools.resolveCLIConfigForMCP({}, {});
delete process.env[PAGE_SCRIPTS_VAR];
const turnoTools = (caps) =>
  createHost({
    config: { ...config, ...(caps ? { capabilities: caps } : {}) },
    cliOptions: {},
    nearest: false,
    snapshot: "compact",
  }).listTools();

// Keep parameters and validation rules, leaving descriptions and schema dialect out of the diff.
function schemaValue(value, key) {
  if (Array.isArray(value)) {
    const items = value.map((item) => schemaValue(item));
    return ["required", "enum"].includes(key) ? items.sort() : items;
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((name) => key === "properties" || !["$schema", "description", "title"].includes(name))
      .map((name) => [name, schemaValue(value[name], name)]),
  );
}

const input = (tool) => schemaValue(tool.inputSchema);
const byName = (list) => new Map(list.map((tool) => [tool.name, input(tool)]));
const stockDefault = byName(stockTools([]));
const turnoDefault = byName(turnoTools());
const stockAll = byName(stockTools(stockCaps));
const optIn = byName(allOptInTools().map(({ schema }) => toMcpTool(schema)));
const turnoAll = new Map([...byName(turnoTools(turnoCaps)), ...optIn]);
const only = (left, right) => [...left.keys()].filter((name) => !right.has(name)).sort();

function definition(schema, name) {
  const property = schema.properties?.[name];
  if (!property) return "Absent";
  const required = schema.required?.includes(name) ? "Required" : "Optional";
  return `${required} ${code(JSON.stringify(property))}`;
}

const changes = [];
for (const [name, before] of [...stockAll].sort(([a], [b]) => a.localeCompare(b))) {
  const after = turnoAll.get(name);
  if (!after || isDeepStrictEqual(before, after)) continue;
  const { properties: oldProperties, required: oldRequired, ...oldRules } = before;
  const { properties: newProperties, required: newRequired, ...newRules } = after;
  const parameters = new Set([...Object.keys(oldProperties ?? {}), ...Object.keys(newProperties ?? {})]);
  for (const parameter of [...parameters].sort()) {
    const original = definition(before, parameter);
    const current = definition(after, parameter);
    if (original !== current) changes.push([code(name), code(parameter), original, current]);
  }
  if (!isDeepStrictEqual(oldRules, newRules)) {
    changes.push([code(name), "Object rules", code(JSON.stringify(oldRules)), code(JSON.stringify(newRules))]);
  }
}

function options(tools, utils) {
  const program = new utils.program.constructor();
  tools.decorateMCPCommand(program);
  return new Map(program.options.filter((option) => option.long).map((option) => [option.long, option]));
}

const stockOptions = options(stock, stockUtils);
const forwarded = options(turno.tools, turno.utils);
const optionRows = [];
const bridgeAccepts = [];
const bridgeRefuses = [];
let backgroundTakes = false;
const optionArgs = (option) => [
  option.long,
  ...(option.required
    ? [{ "--host": "0.0.0.0", "--port": "8931", "--allowed-hosts": "*" }[option.long] ?? "value"]
    : []),
];

function checkOption(flag, mode, check) {
  try {
    for (const warning of check() ?? []) optionRows.push([code(flag), mode, "Ignored", warning]);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(flag)) throw error;
    optionRows.push([code(flag), mode, "Refused", error.message]);
  }
}

const identity = ["--identity", "work"];
const engineModes = [
  ["attach", ["--attach", "auto"]],
  ["camoufox", ["--engine", "camoufox"]],
  ["lightpanda", ["--engine", "lightpanda"]],
];
for (const [flag, option] of [...stockOptions].sort(([a], [b]) => a.localeCompare(b))) {
  const args = optionArgs(option);
  const parsed = { [option.attributeName()]: !option.negate };
  try {
    extractConnect(["--connect", "work", ...args]);
    bridgeAccepts.push(flag);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(flag)) throw error;
    bridgeRefuses.push(flag);
  }

  if (extractBackground(args, {}).background) {
    backgroundTakes = true;
    optionRows.push([
      code(flag),
      "Server",
      "Different meaning",
      "Starts the background server for the given identity. Requires `--identity`.",
    ]);
    continue;
  }
  if (!forwarded.has(flag)) {
    optionRows.push([code(flag), "Server", "Unavailable", "The server does not define this option."]);
    continue;
  }
  if (option.flags !== forwarded.get(flag).flags) {
    optionRows.push([
      code(flag),
      "Server",
      "Different arguments",
      `${code(option.flags)} becomes ${code(forwarded.get(flag).flags)}.`,
    ]);
  }
  checkOption(flag, "With an identity", () => buildArgv([...identity, ...args], argvOptions).warnings);
  if (["--host", "--allowed-hosts"].includes(flag)) {
    checkOption(
      flag,
      "With identity HTTP enabled",
      () => buildArgv([...identity, "--allow-http-identity", "--port", "8931", ...args], argvOptions).warnings,
    );
  }
  checkOption(flag, "With `--background`", () => {
    extractBackground(["--background", ...args], {});
    return mcpOptionWarnings(parsed, { background: true }).filter((warning) => warning.includes("--background"));
  });
  for (const [engine, flags] of engineModes) {
    const mode = engine === "attach" ? "--attach" : flags.join(" ");
    checkOption(flag, `With ${code(mode)}`, () => [
      ...(buildArgv([...flags, ...args], argvOptions).warnings ?? []),
      ...mcpOptionWarnings(parsed, { engine, browserFlag: flag === "--browser" }).filter((warning) =>
        warning.includes(mode),
      ),
    ]);
  }
  checkOption(flag, "Server", () => mcpOptionWarnings(parsed));
  if (flag === "--caps") {
    const restricted = turnoCaps.filter((cap) => capsEngineClash("attach", [cap]));
    if (restricted.length)
      optionRows.push([code(flag), "With `--attach`", "Refused", `Unavailable for ${names(restricted)}.`]);
  }
}

const toolRows = (list, defaults, configured) =>
  list.map((name) => [
    code(name),
    defaults.has(name) ? "Default" : configured.has(name) ? "Feature setting" : "Capability",
  ]);

const commonDefault = [...turnoAll.keys()].sort().flatMap((name) => {
  if (!stockAll.has(name) || turnoDefault.has(name) === stockDefault.has(name)) return [];
  return [
    [code(name), stockDefault.has(name) ? "Default" : "Capability", turnoDefault.has(name) ? "Default" : "Capability"],
  ];
});
const added = only(turnoAll, stockAll);
const missing = only(stockAll, turnoAll);

function detail(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("|", "\\|");
}

const document = [
  "---",
  'title: "Playwright MCP compatibility"',
  'description: "Tool, parameter and option differences between turno-browser-mcp and Playwright MCP."',
  "---",
  "",
  "{/* Generated by scripts/mcp-compatibility.mjs. Run pnpm build and pnpm docs:generate. */}",
  "",
  `This reference compares \`turno-browser-mcp\` with \`@playwright/mcp\` ${version}. It covers the default tool lists, additional capabilities and tools enabled by turno feature settings. Identity policy and browser choice can further limit a session.`,
  "",
  "| Server | Default tools | Tools with all capabilities and feature settings |",
  "| --- | ---: | ---: |",
  `| Playwright MCP | ${stockDefault.size} | ${stockAll.size} |`,
  `| turno-browser-mcp | ${turnoDefault.size} | ${turnoAll.size} |`,
  "",
  "## Tools added by turno",
  "",
  table(["Tool", "Availability"], toolRows(added, turnoDefault, optIn)),
  "",
  "## Tools missing from turno",
  "",
  table(["Tool", "Availability in Playwright MCP"], toolRows(missing, stockDefault, new Map())),
  "",
  "## Shared tools with different defaults",
  "",
  table(["Tool", "Playwright MCP", "turno-browser-mcp"], commonDefault),
  "",
  "## Changed parameters",
  "",
  table(["Tool", "Parameter", "Playwright MCP", "turno-browser-mcp"], changes),
  "",
  "## Options handled differently",
  "",
  `The comparison checks ${stockOptions.size} Playwright MCP options. The \`--connect\` bridge forwards ${names(bridgeAccepts)} when starting a background server and refuses the other ${bridgeRefuses.length} options. Pass browser options to \`turno-browser background start\`.`,
  "",
  ...(backgroundTakes
    ? ["Playwright MCP uses `--background` with its browser extension to keep the browser in the background.", ""]
    : []),
  table(
    ["Option", "Mode", "Result", "Details"],
    optionRows.map(([flag, mode, result, reason]) => [
      flag,
      mode,
      result,
      reason.includes("`") ? reason : detail(reason),
    ]),
  ),
  "",
  "An identity can also refuse `--caps` when its policy turns off every tool in the requested capability.",
  "",
].join("\n");

if (process.argv.includes("--check")) {
  if (!existsSync(page) || readFileSync(page, "utf8") !== document) {
    console.error("The MCP compatibility reference is out of date. Run pnpm build and pnpm docs:generate.");
    process.exitCode = 1;
  } else console.log("MCP compatibility reference matches the installed definitions");
} else {
  writeFileSync(page, document);
  console.log(
    `MCP compatibility reference: ${added.length} added, ${missing.length} missing, ${changes.length} parameter rows, ${optionRows.length} option rows`,
  );
}
