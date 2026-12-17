import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TURNO_NAMES } from "turno-core/paths";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentServers } from "../src/agent-mcp.js";
import { addWords, setupConfig } from "../src/cli/setup.js";
import { startBackground } from "../src/client.js";
import { STANDALONE_NAMES, useNames } from "../src/names.js";
import { replayFlow } from "../src/replay.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

// The env replay hands its server, and no server started.
const spawned = vi.hoisted(() => ({ env: undefined as Record<string, string> | undefined }));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {
    constructor(o: { env: Record<string, string> }) {
      spawned.env = o.env;
    }
    start() {
      return Promise.reject(new Error("not started"));
    }
  },
}));

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup() ?? useNames(STANDALONE_NAMES));

it("gives an agent's server turno's names, by each agent's own env flag and in its config file", () => {
  useNames(TURNO_NAMES);
  expect(setupConfig("claude-code", "work", "turno-browser-mcp").shell).toMatch(
    /^claude mcp add -e TURNO_BROWSER_NAMES=turno --scope user /,
  );
  const codex = setupConfig("codex", "work", "turno-browser-mcp");
  expect(codex.shell).toMatch(/^codex mcp add --env TURNO_BROWSER_NAMES=turno /);
  expect(codex.config).toMatch(/\nenv = \{ TURNO_BROWSER_NAMES = "turno" \}$/);
  expect(setupConfig("copilot", "work", "turno-browser-mcp").shell).toBe(
    "copilot mcp add browser-work --env TURNO_BROWSER_NAMES=turno -- turno-browser-mcp --identity work",
  );
  expect(setupConfig("gemini", "work", "turno-browser-mcp").shell).toMatch(
    /^gemini mcp add -e TURNO_BROWSER_NAMES=turno -s user browser-work turno-browser-mcp -- /,
  );
  expect(addWords("json", "s", "c", [], { TURNO_BROWSER_NAMES: "turno" })).toBeNull();
  for (const agent of ["cursor", "copilot", "gemini", "json"] as const)
    expect(setupConfig(agent, "work", "turno-browser-mcp").config).toContain(
      '"env": {\n        "TURNO_BROWSER_NAMES": "turno"',
    );
  useNames(STANDALONE_NAMES);
  const alone = ["claude-code", "codex", "cursor", "copilot", "gemini", "json"] as const;
  for (const agent of alone)
    expect(JSON.stringify(setupConfig(agent, "work", "turno-browser-mcp"))).not.toContain("TURNO_BROWSER_NAMES");
});

it("starts a background server and a replay with turno's names only when this process uses them", async () => {
  const bin = join(sb.home, "server.mjs");
  writeFileSync(bin, "console.log(`names=${process.env.TURNO_BROWSER_NAMES}`); process.exit(1);\n");
  const started = () => startBackground("work", { env: sb.env, bin }).catch((e: Error) => e.message);
  const replayed = async () => {
    spawned.env = undefined;
    await replayFlow("work", "f", { env: sb.env }).catch(() => undefined);
    // Read through a call: the assignment above would narrow the property to undefined.
    return Reflect.get(spawned, "env")?.TURNO_BROWSER_NAMES as string | undefined;
  };
  expect([await started(), await replayed()]).toEqual(["names=undefined", undefined]);
  useNames(TURNO_NAMES);
  expect([await started(), await replayed()]).toEqual(["names=turno", "turno"]);
});

it("reads a Codex server's env, as a table, inline, or nested in a server written inline", () => {
  const file = join(sb.home, "config.toml");
  writeFileSync(
    file,
    [
      "[mcp_servers]",
      'browser-n = { command = "turno-browser-mcp", env = { TURNO_BROWSER_NAMES = "turno" } }',
      "[mcp_servers.browser-a]",
      'command = "turno-browser-mcp"',
      "[mcp_servers.browser-a.env]",
      'TURNO_BROWSER_NAMES = "turno"',
      "[mcp_servers.browser-b]",
      'command = "turno-browser-mcp"',
      'env = { TURNO_BROWSER_NAMES = "turno" }',
      "[mcp_servers.browser-c]",
      'command = "turno-browser-mcp"',
      "",
    ].join("\n"),
  );
  expect(agentServers("codex", sb.env, file).entries.map((e) => e.env)).toEqual([
    { TURNO_BROWSER_NAMES: "turno" },
    { TURNO_BROWSER_NAMES: "turno" },
    { TURNO_BROWSER_NAMES: "turno" },
    undefined,
  ]);
});
