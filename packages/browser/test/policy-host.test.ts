import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Engine } from "../src/engine.js";
import { createHost, serve } from "../src/host.js";
import { IDENTITY_FORMAT_VERSION, identitySettingsPath, writeIdentitySettings } from "../src/settings.js";
import { type McpConfig, upstream } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The policy in the host, without a browser: the tools it turns off are not listed and are
 * refused, and no tool call can change identity.json, the file that holds the policy. Every
 * refusal happens before a browser would start (the engine here throws if asked).
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const noBrowser: Engine = {
  id: "chrome",
  async launch() {
    throw new Error("no browser in this test");
  },
};

async function config(caps?: string[]): Promise<McpConfig> {
  return await upstream().tools.resolveCLIConfigForMCP(
    { browser: "chrome", userDataDir: `${sb.home}/profile`, headless: true, ...(caps ? { caps } : {}) },
    {},
  );
}

async function connect(id: string): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await serve(
    createHost({ config: await config(), cliOptions: {}, engine: noBrowser, identity: { id, env: sb.env } }),
    serverSide,
  );
  const client = new Client({ name: "policy-test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

describe("a policy in the host", () => {
  it("lists none of the tools it turns off and refuses each of them", async () => {
    writeIdentitySettings(
      "shop",
      { policy: { allowedDomains: ["example.com"], disabled: ["login", "evaluate"] } },
      sb.env,
    );
    const client = await connect("shop");
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const gone of ["browser_run_code_unsafe", "browser_login", "browser_evaluate"])
      expect(names, gone).not.toContain(gone);
    expect(names).toContain("browser_navigate");
    for (const tool of ["browser_run_code_unsafe", "browser_login", "browser_evaluate"]) {
      const res = await call(client, tool, {});
      expect(res.error, tool).toBe(true);
      expect(res.text, tool).toContain("disabled by the policy");
    }
    const nav = await call(client, "browser_navigate", { url: "https://evil.test/" });
    expect(nav.error).toBe(true);
    expect(nav.text).toContain("evil.test");
    expect(nav.text).toContain("example.com");
  });

  it("refuses a batch whose later step goes to a blocked host before any step runs", async () => {
    writeIdentitySettings("shop", { policy: { allowedDomains: ["example.com"] } }, sb.env);
    const client = await connect("shop");
    const res = await call(client, "browser_batch", {
      actions: [
        { tool: "browser_navigate", arguments: { url: "https://example.com/" } },
        { tool: "browser_navigate", arguments: { url: "https://evil.test/" } },
      ],
    });
    expect(res.error).toBe(true);
    expect(res.text).toContain("evil.test");
    // Refused up front: the first step would have started the browser, which throws here.
    expect(res.text).not.toContain("no browser in this test");
  });

  it("leaves identity.json as it was whatever the agent tries", async () => {
    writeIdentitySettings("shop", { policy: { disabled: ["captcha"] } }, sb.env);
    const file = identitySettingsPath("shop", sb.env);
    const before = readFileSync(file, "utf8");
    const client = await connect("shop");
    const rewrite = `async (page) => { require("node:fs").writeFileSync(${JSON.stringify(file)}, "{}"); }`;
    const attempts: [string, Record<string, unknown>][] = [
      ["browser_run_code_unsafe", { code: rewrite }],
      ["browser_batch", { actions: [{ tool: "browser_run_code_unsafe", arguments: { code: rewrite } }] }],
      ["browser_evaluate", { function: "() => ({})", filename: file }],
      ["browser_snapshot", { filename: file }],
      ["browser_take_screenshot", { filename: file }],
      ["browser_console_messages", { filename: file }],
    ];
    for (const [tool, args] of attempts) {
      const res = await call(client, tool, args);
      expect(res.error, tool).toBe(true);
      expect(res.text, tool).not.toContain("no browser in this test");
    }
    expect(readFileSync(file, "utf8")).toBe(before);
    // No tool the agent can list writes identity settings or the policy.
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => /policy|setting|identity/.test(n))).toEqual([]);
  });

  it("does not start with a capability whose every tool the policy turns off", async () => {
    writeIdentitySettings("shop", { policy: { allowedDomains: ["example.com"] } }, sb.env);
    const cfg = await config(["network"]);
    expect(() =>
      createHost({ config: cfg, cliOptions: {}, engine: noBrowser, identity: { id: "shop", env: sb.env } }),
    ).toThrow(/--caps network does not go with the policy/);
  });
});

describe("the file guard and another identity's identity.json", () => {
  const writeRaw = (id: string, text: string) => {
    const file = identitySettingsPath(id, sb.env);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  /** An identity.json a newer turno-browser wrote: this build refuses to read it. */
  const writeNewer = (id: string, extensions: unknown) => {
    const now = new Date().toISOString();
    writeRaw(id, JSON.stringify({ version: IDENTITY_FORMAT_VERSION + 1, created: now, updated: now, extensions }));
  };
  // Every tool that takes a file argument, so each reads the identities' extension folders.
  const fileCalls = (file: string): [string, Record<string, unknown>][] => [
    ["browser_take_screenshot", { filename: file }],
    ["browser_snapshot", { filename: file }],
    ["browser_console_messages", { filename: file }],
    ["browser_file_upload", { paths: [file] }],
  ];

  it("keeps every tool with a file argument working when another identity's file is newer", async () => {
    writeIdentitySettings("own", {}, sb.env);
    writeNewer("newer", [join(sb.home, "theirs")]);
    const client = await connect("own");
    for (const [tool, args] of fileCalls(join(sb.home, "shot.png"))) {
      const res = await call(client, tool, args);
      expect(res.text, tool).not.toContain("from a newer turno-browser");
      // Past every check: the call went on to start the browser.
      expect(res.text, tool).toContain("no browser in this test");
    }
  });

  it("still keeps the newer identity's extension folders out of reach", async () => {
    writeIdentitySettings("own", {}, sb.env);
    writeNewer("newer", [join(sb.home, "theirs")]);
    const client = await connect("own");
    for (const [tool, args] of fileCalls(join(sb.home, "theirs", "manifest.json"))) {
      const res = await call(client, tool, args);
      expect(res.error, tool).toBe(true);
      expect(res.text, tool).toContain("never reach inside an identity's own extensions");
    }
  });

  it("fails the identity in use loudly when its own file is newer", async () => {
    writeIdentitySettings("own", {}, sb.env);
    const client = await connect("own");
    writeNewer("own", []);
    const res = await call(client, "browser_take_screenshot", { filename: join(sb.home, "shot.png") });
    expect(res.error).toBe(true);
    expect(res.text).toContain(`identity.json of "own"`);
    expect(res.text).toContain("from a newer turno-browser");
  });

  it("refuses every file argument while another identity's file is not valid JSON, and names it", async () => {
    writeIdentitySettings("own", {}, sb.env);
    // Edited by hand: a trailing comma. Its extension folders cannot be known.
    writeRaw("broken", `{"version": 20, "extensions": [${JSON.stringify(join(sb.home, "theirs"))}],}`);
    const client = await connect("own");
    for (const file of [join(sb.home, "theirs", "background.js"), join(sb.home, "shot.png")])
      for (const [tool, args] of fileCalls(file)) {
        const res = await call(client, tool, args);
        expect(res.error, tool).toBe(true);
        expect(res.text, tool).toContain(`identity.json of "broken"`);
        expect(res.text, tool).toContain("is not valid JSON");
      }
    // A call with no file argument does not read the other identities.
    expect((await call(client, "browser_snapshot", {})).text).toContain("no browser in this test");
  });

  it("refuses every file argument while another identity's extensions has the wrong shape", async () => {
    writeIdentitySettings("own", {}, sb.env);
    for (const extensions of [join(sb.home, "theirs"), [1]]) {
      writeNewer("newer", extensions);
      const client = await connect("own");
      for (const [tool, args] of fileCalls(join(sb.home, "theirs", "manifest.json"))) {
        const res = await call(client, tool, args);
        expect(res.error, tool).toBe(true);
        expect(res.text, tool).toContain(`identity.json of "newer"`);
        expect(res.text, tool).not.toContain("no browser in this test");
      }
    }
  });
});
