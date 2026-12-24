import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pidAlive, readProcTable } from "turno-core/process";
import { TURNO_NAMES, turnoRoots } from "turno-core/paths";
import type { SecretStore } from "turno-core/secrets";
import { type ExecCommand, readRegistrations, recordRegistration } from "../../src/agent-mcp.js";
import type { BrowserFunctions } from "../../src/api.js";
import { backgroundStatePath } from "../../src/background-state.js";
import { planRemoval, runRemoval } from "../../src/destroy.js";
import { identityDir, identityStateDir } from "../../src/ids.js";
import { STANDALONE_NAMES, useNames } from "../../src/names.js";
import { runtimeLockPath } from "../../src/runtime-lock.js";
import { recordExportFile } from "../../src/session-export.js";
import { identitySettingsPath } from "../../src/settings.js";
import { vaultPath } from "../../src/vault.js";
import { type FakeSecretStore, fakeSecretStore } from "../helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeAgentCli, fakeIo, real } from "./helpers.js";
import { fakeProgram, pathWith, slashes } from "../helpers/programs.js";

/**
 * `turno-browser remove`: everything an identity left, removed and checked. The secret store is
 * the file-backed fake, the agents' `mcp remove` is a fake that edits the sandbox's config
 * files, and the processes are small node programs that look like the identity's.
 */

let sb: Sandbox;
let store: FakeSecretStore;
let api: BrowserFunctions;
const children: ChildProcess[] = [];
beforeEach(async () => {
  sb = sandbox();
  store = fakeSecretStore(sb);
  // Only the fakes and the system's own tools: an agent is on the PATH only when a test puts it there.
  sb.env.PATH = `${join(sb.home, "fakebin")}:/usr/bin:/bin`;
  api = await real();
});
afterEach(() => {
  for (const child of children.splice(0)) if (child.pid && pidAlive(child.pid)) child.kill("SIGKILL");
  sb.cleanup();
});

/** A program on the sandbox PATH that exits 0: an agent that is installed. */
function installed(name: string): void {
  const dir = join(sb.home, "agentbin");
  fakeProgram(dir, name);
  if (!sb.env.PATH!.includes(dir)) sb.env.PATH = pathWith(sb.env.PATH, dir);
}

/** The identity "client" with a vault, a proxy secret, an export and an agent that has it. */
async function client(): Promise<{ exportFile: string }> {
  api.addIdentity("client", sb.env);
  api.writeIdentitySettings(
    "client",
    {
      proxy: {
        server: "http://proxy.example.com:8080",
        username: "keychain:shared-user",
        password: "keychain:client-proxy",
      },
    },
    sb.env,
  );
  store.write("client-proxy", "pw");
  store.write("shared-user", "alice");
  await api.vaultAdd(
    "client",
    "mail",
    { urls: ["https://mail.example.com"], username: "alice@example.com", password: "hunter2-correct-horse" },
    { env: sb.env },
  );
  const exportFile = join(sb.home, "client.session");
  writeFileSync(exportFile, JSON.stringify({ format: "turno-browser-session", version: 1 }));
  recordExportFile("client", exportFile, sb.env);
  return { exportFile };
}

/** The identity "work", which uses the same proxy user name item as "client". */
function work(): void {
  api.addIdentity("work", sb.env);
  api.writeIdentitySettings(
    "work",
    {
      proxy: {
        server: "http://proxy.example.com:8080",
        username: "keychain:shared-user",
        password: "keychain:work-proxy",
      },
    },
    sb.env,
  );
}

function claudeHas(id: string, env: NodeJS.ProcessEnv = sb.env): void {
  const file = join(env.CLAUDE_CONFIG_DIR ?? env.HOME!, ".claude.json");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ mcpServers: { [`browser-${id}`]: { command: "turno-browser-mcp", args: ["--identity", id] } } }),
  );
}

const json = (io: { lines: string[] }) => JSON.parse(io.lines.join("\n"));

// Every case removes vault credentials from the secret store.
describe("turno-browser remove", () => {
  it("without a terminal needs --yes and deletes nothing; an unknown identity is refused", async () => {
    await expect(cli(api).run("remove", ["nope", "--yes"], fakeIo(sb.env))).rejects.toThrow(/does not exist/);
    await client();
    // destroy is the documented other name (changeset).
    for (const [cmd, args] of [
      ["remove", ["client"]],
      ["remove", ["client", "--json"]],
      ["destroy", ["client"]],
    ] as const)
      await expect(cli(api).run(cmd, [...args], fakeIo(sb.env))).rejects.toThrow(/pass --yes/);
    expect(api.identityExists("client", sb.env)).toBe(true);
    expect(store.services()).toContain("client-proxy");
  });

  it("--yes deletes the files, the secrets and the agent's entry, keeps what another identity uses, and checks", async () => {
    const { exportFile } = await client();
    work();
    installed("claude");
    claudeHas("client");
    const agent = fakeAgentCli(sb.env);
    const io = fakeIo(sb.env);
    expect(await cli(api, { exec: agent.exec }).run("remove", ["client", "--yes", "--json"], io)).toBe(0);
    const r = json(io);
    expect(r).toMatchObject({
      schemaVersion: 1,
      identity: "client",
      dryRun: false,
      complete: true,
      failed: [],
      left: [],
    });
    const deleted = r.deleted.map((d: { kind: string; item?: string; path?: string; agent?: string }) =>
      slashes(d.item ?? d.path ?? d.agent ?? ""),
    );
    expect(deleted).toEqual(
      expect.arrayContaining([
        "claude-code",
        "turno-browser/vault/client/mail",
        "client-proxy",
        "~/.local/share/turno/browser/identities/client",
        "~/.local/share/turno/browser/identities/client.json",
        "~/.local/share/turno/browser/identities/client.vault.json",
        "~/client.session",
      ]),
    );
    expect(r.kept).toEqual([
      expect.objectContaining({ kind: "keychain", item: "shared-user", reason: 'also used by identity "work"' }),
    ]);
    expect(agent.calls).toEqual([["claude", "mcp", "remove", "--scope", "user", "browser-client"]]);
    expect(agent.config().mcpServers).toEqual({});
    expect(store.services().sort()).toEqual(["shared-user"]);
    for (const f of [
      identityDir("client", sb.env),
      identitySettingsPath("client", sb.env),
      vaultPath("client", sb.env),
    ])
      expect(existsSync(f)).toBe(false);
    expect(existsSync(exportFile)).toBe(false);
    expect(api.identityExists("work", sb.env)).toBe(true);
  });

  it("lists what it cannot remove under left, with the step to do by hand, and exits 1", async () => {
    await client();
    mkdirSync(join(sb.home, ".cursor"));
    writeFileSync(
      join(sb.home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: { "browser-client": { command: "turno-browser-mcp", args: ["--identity", "client"] } },
      }),
    );
    claudeHas("client"); // claude is not on the PATH here
    const io = fakeIo(sb.env);
    expect(await cli(api, { exec: fakeAgentCli(sb.env).exec }).run("remove", ["client", "--yes", "--json"], io)).toBe(
      1,
    );
    const r = json(io);
    expect(r.complete).toBe(false);
    // Paths with ~, also inside the step by hand.
    expect(
      r.left.map((l: { file?: string; command?: string }) => ({
        ...l,
        file: slashes(l.file ?? ""),
        command: slashes(l.command ?? ""),
      })),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "mcp",
          agent: "cursor",
          file: "~/.cursor/mcp.json",
          command: 'delete the "browser-client" entry from ~/.cursor/mcp.json',
        }),
        expect.objectContaining({
          kind: "mcp",
          agent: "claude-code",
          command: "claude mcp remove --scope user browser-client",
          reason: "claude is not on the PATH, so Claude Code cannot be reached",
        }),
      ]),
    );
    expect(api.identityExists("client", sb.env)).toBe(false);
  });

  it("asks on a terminal, deletes nothing on a no, and tells the host once the identity is gone", async () => {
    await client();
    const answer = { yes: false };
    const notes: string[] = [];
    const host = {
      ...(await import("../../src/cli/context.js")).standaloneHost(),
      removed: (id: string) => notes.push(id),
    };
    const c = cli(api, { interactive: () => true, confirm: async () => answer.yes }, host);
    expect(await c.run("remove", ["client"], fakeIo(sb.env))).toBe(1);
    expect(api.identityExists("client", sb.env)).toBe(true);
    expect(notes).toEqual([]);
    answer.yes = true;
    expect(await c.run("remove", ["client"], fakeIo(sb.env))).toBe(0);
    expect(api.identityExists("client", sb.env)).toBe(false);
    expect(notes).toEqual(["client"]);
  });

  it("--dry-run --json lists the plan and changes nothing", async () => {
    await client();
    const io = fakeIo(sb.env);
    expect(await cli(api).run("remove", ["client", "--dry-run", "--json"], io)).toBe(0);
    const r = json(io);
    expect(r).toMatchObject({ dryRun: true, complete: null, deleted: [] });
    expect(r.planned.map((p: { what: string }) => p.what)).toEqual(
      expect.arrayContaining([
        "vault credential of mail",
        "proxy.password secret",
        "profile (cookies, saved sign-ins)",
      ]),
    );
    expect(api.identityExists("client", sb.env)).toBe(true);
    expect(store.services()).toContain("turno-browser/vault/client/mail");
  });

  // Its stand-ins are POSIX: a SingletonLock for Chrome, and servers told apart by their HOME,
  // which Windows' process table does not show.
  it.skipIf(process.platform === "win32")(
    "stops the background server, the Chrome on the profile and the identity's servers first",
    async () => {
      await client();
      const script = join(sb.home, "turno-browser-mcp");
      writeFileSync(script, "setInterval(() => {}, 1000);\n");
      const start = (args: string[], env: NodeJS.ProcessEnv = sb.env) => {
        const child = spawn(process.execPath, [script, ...args], { stdio: "ignore", detached: true, env });
        children.push(child);
        return child.pid!;
      };
      const background = start(["--identity", "client", "--background"]);
      mkdirSync(join(identityStateDir("client", sb.env), "background"), { recursive: true });
      writeFileSync(
        backgroundStatePath("client", sb.env),
        JSON.stringify({ v: 1, pid: background, identity: "client", version: "0", startedAt: "s", idleMs: 0 }),
      );
      const stdio = start(["--identity", "client"]);
      writeFileSync(
        runtimeLockPath("client", sb.env),
        JSON.stringify({ nodePid: stdio, holder: "mcp", startedAt: "s" }),
      );
      const chrome = start([`--user-data-dir=${identityDir("client", sb.env)}`]);
      symlinkSync(`${hostname()}-${chrome}`, join(identityDir("client", sb.env), "SingletonLock"));
      const idle = start(["--identity", "client"]); // an agent's server that never opened Chrome
      const other = start(["--identity", "work"]);
      // The same id under another HOME is another machine's identity as far as this one goes.
      const elsewhere = start(["--identity", "client"], { ...sb.env, HOME: join(sb.home, "elsewhere") });
      // Each child is in the process table with its arguments before remove looks.
      const pids = [background, stdio, chrome, idle, other, elsewhere];
      for (let i = 0; i < 100; i++) {
        const table = readProcTable();
        if (pids.every((pid) => table?.get(pid)?.command.includes(script))) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const io = fakeIo(sb.env);
      expect(await cli(api).run("remove", ["client", "--yes", "--json"], io)).toBe(0);
      const r = json(io);
      expect(
        r.deleted
          .filter((d: { kind: string }) => d.kind === "process")
          .map((d: { pid: number }) => d.pid)
          .sort(),
      ).toEqual([background, stdio, chrome, idle].sort());
      for (const pid of [background, stdio, chrome, idle]) expect(pidAlive(pid)).toBe(false);
      expect(pidAlive(other)).toBe(true);
      expect(pidAlive(elsewhere)).toBe(true);
    },
  );

  it("keeps Chrome's own cookie key with keychain system, and reads the sites of a broken vault index", async () => {
    api.addIdentity("client", sb.env);
    api.writeIdentitySettings("client", { keychain: "system" }, sb.env);
    writeFileSync(vaultPath("client", sb.env), '{"version":1,"sites":{"github":{"origins":["https://github.com"],');
    store.write("turno-browser/vault/client/github", "{}");
    const io = fakeIo(sb.env);
    expect(await cli(api).run("remove", ["client", "--yes", "--json"], io)).toBe(0);
    const r = json(io);
    expect(r.kept).toEqual([expect.objectContaining({ item: "Chrome Safe Storage", what: "Chrome's cookie key" })]);
    expect(store.services()).toEqual([]);
  });

  it("runs the agent's command against the config folder the registration went to", async () => {
    api.addIdentity("client", sb.env);
    installed("claude");
    const profile = { ...sb.env, CLAUDE_CONFIG_DIR: join(sb.home, ".claude-work") };
    claudeHas("client", profile);
    recordRegistration("client", sb.env, {
      agent: "claude-code",
      server: "browser-client",
      file: join(profile.CLAUDE_CONFIG_DIR!, ".claude.json"),
      at: "2026-11-20T00:00:00.000Z",
    });
    expect(readRegistrations("client", sb.env)).toHaveLength(1);
    const seen: (string | undefined)[] = [];
    const inner = fakeAgentCli(profile);
    const exec: ExecCommand = async (command, args, env) => {
      seen.push(env.CLAUDE_CONFIG_DIR);
      return inner.exec(command, args, env);
    };
    const io = fakeIo(sb.env);
    expect(await cli(api, { exec }).run("remove", ["client", "--yes", "--json"], io)).toBe(0);
    expect(seen).toEqual([profile.CLAUDE_CONFIG_DIR]);
    expect(JSON.parse(readFileSync(join(profile.CLAUDE_CONFIG_DIR!, ".claude.json"), "utf8")).mcpServers).toEqual({});
  });
  it("takes the identity out of Antigravity CLI's file with agy mcp remove, disabled there or not", async () => {
    installed("agy");
    const file = join(sb.home, ".gemini", "config", "mcp_config.json");
    mkdirSync(join(file, ".."), { recursive: true });
    for (const disabled of [true, false]) {
      api.addIdentity("client", sb.env);
      const entry = { command: "turno-browser-mcp", args: ["--identity", "client"], disabled };
      writeFileSync(file, JSON.stringify({ mcpServers: { "browser-client": entry } }));
      const calls: string[][] = [];
      const exec: ExecCommand = async (command, args) => {
        calls.push([command, ...args]);
        writeFileSync(file, JSON.stringify({ mcpServers: {} }));
        return { code: 0, output: "" };
      };
      expect(await cli(api, { exec }).run("remove", ["client", "--yes", "--json"], fakeIo(sb.env))).toBe(0);
      expect(calls).toEqual([["agy", "mcp", "remove", "browser-client"]]);
    }
  });

  it("reads agent files with comments, and lists one it cannot parse as not checked unless no key names the server", async () => {
    api.addIdentity("client", sb.env);
    writeFileSync(join(sb.home, ".claude.json"), '{"mcpServers":{"browser-client":{"command":"turno-browser-mcp",');
    mkdirSync(join(sb.home, ".gemini"));
    writeFileSync(join(sb.home, ".gemini", "settings.json"), '{ "mcpServers": { "browser-client-laptop": {');
    mkdirSync(join(sb.home, ".cursor"));
    writeFileSync(
      join(sb.home, ".cursor", "mcp.json"),
      '{\n  // turno\n  "mcpServers": { "browser-client": { "command": "turno-browser-mcp", /* id */ "args": ["--identity", "client",], }, },\n}',
    );
    const dry = fakeIo(sb.env);
    expect(await cli(api).run("remove", ["client", "--dry-run"], dry)).toBe(0);
    expect(slashes(dry.lines.join("\n"))).toContain(
      "could not check Claude Code's MCP server browser-client in ~/.claude.json: could not read the file: not valid JSON",
    );
    const io = fakeIo(sb.env);
    expect(await cli(api).run("remove", ["client", "--yes", "--json"], io)).toBe(1);
    const r = json(io);
    expect(r.complete).toBe(false);
    expect(r.left).toEqual([
      expect.objectContaining({
        kind: "mcp",
        agent: "claude-code",
        unchecked: true,
        reason: expect.stringMatching(/JSON/),
      }),
      expect.objectContaining({ kind: "mcp", agent: "cursor", reason: "Cursor has no command that removes it" }),
    ]);
    expect(r.left[1].unchecked).toBeUndefined();
    expect(api.identityExists("client", sb.env)).toBe(false);
  });

  it("lists a recorded registration in a file the agent's own command does not change as not checked", async () => {
    api.addIdentity("client", sb.env);
    const file = join(sb.home, "elsewhere", ".gemini", "settings.json");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: { "browser-client": { command: "turno-browser-mcp", args: ["--identity", "client"] } },
      }),
    );
    recordRegistration("client", sb.env, {
      agent: "gemini",
      server: "browser-client",
      file,
      at: "2026-11-20T00:00:00.000Z",
    });
    const agent = fakeAgentCli(sb.env);
    const io = fakeIo(sb.env);
    expect(await cli(api, { exec: agent.exec }).run("remove", ["client", "--yes", "--json"], io)).toBe(1);
    expect(agent.calls).toEqual([]);
    expect(json(io).left.map((l: { command: string }) => ({ ...l, command: slashes(l.command) }))).toEqual([
      expect.objectContaining({
        kind: "mcp",
        agent: "gemini",
        command: 'delete the "browser-client" entry from ~/elsewhere/.gemini/settings.json',
        reason: expect.stringMatching(/own command changes/),
        unchecked: true,
      }),
    ]);
  });

  it("lists a turno-browser-mcp for the id whose environment it cannot read, in the plan and the check", async () => {
    api.addIdentity("client", sb.env);
    const pid = 4_194_000; // no such process, so its environment cannot be read
    const table = () =>
      new Map([[pid, { pid, ppid: 1, pgid: pid, command: "node /opt/turno-browser-mcp --identity client" }]]);
    const options = { env: sb.env, exec: fakeAgentCli(sb.env).exec, procTable: table, store: null };
    const plan = await planRemoval("client", options);
    expect(plan.left).toEqual([expect.objectContaining({ kind: "process", pid, unchecked: true })]);
    const report = await runRemoval(plan, options);
    expect(report.complete).toBe(false);
    expect(report.left).toEqual([
      expect.objectContaining({ kind: "process", pid, unchecked: true, command: expect.stringContaining(String(pid)) }),
    ]);
  });

  // Permission bits that make a file unreadable: POSIX, and not as root.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps an identity.json and a vault index it cannot read, with the secrets they name, until a later run can read them",
    async () => {
      await client();
      const files = [identitySettingsPath("client", sb.env), vaultPath("client", sb.env)];
      for (const f of files) chmodSync(f, 0o000);
      const io = fakeIo(sb.env);
      expect(await cli(api).run("remove", ["client", "--yes", "--json"], io)).toBe(1);
      expect(json(io).left).toEqual([
        expect.objectContaining({ kind: "path", what: "identity.json", unchecked: true }),
        expect.objectContaining({ kind: "path", what: "vault index", unchecked: true }),
      ]);
      for (const f of files) expect(existsSync(f)).toBe(true);
      expect(store.services()).toEqual(expect.arrayContaining(["client-proxy", "turno-browser/vault/client/mail"]));
      for (const f of files) chmodSync(f, 0o600);
      expect(await cli(api).run("remove", ["client", "--yes", "--json"], fakeIo(sb.env))).toBe(0);
      expect(store.services()).toEqual([]);
    },
  );

  it("checks a failed item again, and lists it as deleted when it is gone after all", async () => {
    const gone: SecretStore = {
      kind: "keychain",
      label: "test store",
      get: async () => undefined,
      has: async () => false,
      set: async () => {},
      remove: async () => {
        throw new Error("the store timed out");
      },
    };
    const plan = {
      id: "client",
      exists: true,
      items: [{ kind: "keychain" as const, what: "x secret", item: "x" }],
      kept: [],
      left: [],
    };
    const report = await runRemoval(plan, {
      env: sb.env,
      exec: fakeAgentCli(sb.env).exec,
      procTable: () => new Map(),
      store: gone,
    });
    expect(report).toMatchObject({ complete: true, failed: [], left: [], deleted: [{ kind: "keychain", item: "x" }] });
    expect(report.deleted[0]!.error).toBeUndefined();
  });
  it("keeps a registrations or exports record it cannot parse, with the state folder, as not checked", async () => {
    api.addIdentity("client", sb.env);
    const state = identityStateDir("client", sb.env);
    mkdirSync(state, { recursive: true });
    for (const f of ["agents.json", "exports.json"]) writeFileSync(join(state, f), '{"version":1,');
    // Recording another registration or export does not rewrite them.
    const reg = { agent: "codex" as const, server: "browser-client", file: "x", at: "2026-12-01T00:00:00.000Z" };
    expect(() => recordRegistration("client", sb.env, reg)).toThrow(/left as it is/);
    expect(() => recordExportFile("client", join(sb.home, "x.session"), sb.env)).toThrow(/left as it is/);
    for (const f of ["agents.json", "exports.json"]) expect(readFileSync(join(state, f), "utf8")).toBe('{"version":1,');
    const io = fakeIo(sb.env);
    expect(await cli(api).run("remove", ["client", "--yes", "--json"], io)).toBe(1);
    expect(json(io).left).toEqual([
      expect.objectContaining({ kind: "path", what: expect.stringMatching(/agent registrations/), unchecked: true }),
      expect.objectContaining({ kind: "path", what: expect.stringMatching(/session exports/), unchecked: true }),
    ]);
    for (const f of ["agents.json", "exports.json"]) expect(existsSync(join(state, f))).toBe(true);
    expect(existsSync(identityDir("client", sb.env))).toBe(false);
  });

  it("reads Codex servers written with dotted keys or inline tables, and lists one in another form as not checked", async () => {
    installed("codex");
    const config = join(sb.home, ".codex", "config.toml");
    mkdirSync(join(config, ".."), { recursive: true });
    const forms = [
      'mcp_servers.browser-client = { command = "turno-browser-mcp", args = ["--identity", "client"] }',
      '[mcp_servers]\n"browser-client".command = "turno-browser-mcp"\n"browser-client".args = ["--identity", "client"]',
      'mcp_servers."browser-client".command = "turno-browser-mcp" # turno',
      '[mcp_servers.browser-client]\ncommand = "turno-browser-mcp"\n[mcp_servers.browser-client.env]\nA = "1"',
    ];
    api.addIdentity("client", sb.env);
    for (const form of forms) {
      writeFileSync(config, `model = "x"\n${form}\n`);
      const plan = await planRemoval("client", { env: sb.env, exec: fakeAgentCli(sb.env).exec, store: null });
      expect(plan.items.filter((i) => i.kind === "mcp")).toEqual([
        expect.objectContaining({ agent: "codex", command: "codex mcp remove browser-client" }),
      ]);
      expect(plan.left).toEqual([]);
    }
    // A form not read, and a server whose args are spread over several lines.
    for (const form of [
      '[[mcp_servers]]\nname = "browser-client"\n',
      '[mcp_servers.browser-client]\ncommand = "node"\nargs = [\n  "turno-browser-mcp",\n  "--identity",\n  "client",\n]\n',
    ]) {
      writeFileSync(config, form);
      const plan = await planRemoval("client", { env: sb.env, exec: fakeAgentCli(sb.env).exec, store: null });
      expect(plan.items.filter((i) => i.kind === "mcp")).toEqual([]);
      expect(plan.left).toEqual([expect.objectContaining({ kind: "mcp", agent: "codex", unchecked: true })]);
    }
  });

  it("checks what was done when a process does not stop", async () => {
    api.addIdentity("client", sb.env);
    const gone = 4_194_001; // no such process
    const plan = {
      id: "client",
      exists: true,
      // This test's own process stands for a server that does not stop.
      items: [
        { kind: "process" as const, what: "background server", pid: process.pid },
        { kind: "path" as const, what: "profile", path: identityDir("client", sb.env) },
      ],
      kept: [],
      left: [
        {
          kind: "process" as const,
          what: "turno-browser-mcp started with the identity's id",
          pid: gone,
          unchecked: true,
        },
      ],
    };
    const report = await runRemoval(plan, {
      env: sb.env,
      exec: fakeAgentCli(sb.env).exec,
      procTable: () => new Map(),
      store: null,
    });
    expect(report.complete).toBe(false);
    expect(report.failed).toEqual([expect.objectContaining({ pid: process.pid })]);
    // The check ran: the server it could not tell apart is gone, so it is no longer listed.
    expect(report.left).toEqual([
      expect.objectContaining({ kind: "path", reason: "not removed: a process of the identity did not stop" }),
    ]);
    expect(existsSync(identityDir("client", sb.env))).toBe(true);
  });

  describe("on Windows, with a Chrome stopped that has ended and still holds the profile", () => {
    // Read through a process table and a lockfile given here, so it runs on every system.
    const reads = (locked: () => boolean) => {
      const dir = identityDir("client", sb.env);
      const table = new Map([
        [
          900,
          { pid: 900, ppid: 4444, pgid: 900, command: `chrome.exe --user-data-dir=${dir} --remote-debugging-pipe` },
        ],
      ]);
      return { platform: "win32" as const, table, locked, alive: () => false, selfPid: 7, waitMs: 5_000 };
    };
    const profilePlan = () => ({
      id: "client",
      exists: true,
      items: [
        { kind: "keychain" as const, what: "x secret", item: "x" },
        { kind: "path" as const, what: "profile", path: identityDir("client", sb.env) },
      ],
      kept: [],
      left: [],
    });
    let removed: string[] = [];
    const secrets: SecretStore = {
      kind: "keychain",
      label: "test store",
      get: async () => undefined,
      has: async (item) => !removed.includes(item),
      set: async () => {},
      remove: async (item) => {
        removed.push(item);
        return true;
      },
    };
    const run = (profileReads: ReturnType<typeof reads>) => {
      removed = [];
      return runRemoval(profilePlan(), {
        env: sb.env,
        exec: fakeAgentCli(sb.env).exec,
        procTable: () => new Map(),
        store: secrets,
        profileReads,
      });
    };

    it("waits for it to let go, then deletes the profile", async () => {
      api.addIdentity("client", sb.env);
      let checks = 0;
      const report = await run(reads(() => ++checks <= 3));
      expect(checks).toBeGreaterThan(3);
      expect(report.complete).toBe(true);
      expect(removed).toEqual(["x"]);
      expect(existsSync(identityDir("client", sb.env))).toBe(false);
    });

    it("removes nothing while it still holds the profile, and says why", async () => {
      api.addIdentity("client", sb.env);
      const report = await run({ ...reads(() => true), waitMs: 100 });
      expect(report.complete).toBe(false);
      const reason =
        'not removed: browser identity "client" is held by a Chrome that has ended and is still shutting down (pid 900). Try again in a moment.';
      expect(report.left).toEqual([
        expect.objectContaining({ kind: "keychain", reason }),
        expect.objectContaining({ kind: "path", reason }),
      ]);
      expect(removed).toEqual([]);
      expect(existsSync(identityDir("client", sb.env))).toBe(true);
    });
  });

  // macOS and Linux: the profile's lock names a pid that may since belong to another process.
  it.skipIf(process.platform === "win32")(
    "removes a profile whose lock names a live process that is not Chrome",
    async () => {
      api.addIdentity("client", sb.env);
      // A Chrome that crashed left its lock; its pid now belongs to this test's process.
      symlinkSync(`${hostname()}-${process.pid}`, join(identityDir("client", sb.env), "SingletonLock"));
      const report = await runRemoval(
        {
          id: "client",
          exists: true,
          items: [{ kind: "path" as const, what: "profile", path: identityDir("client", sb.env) }],
          kept: [],
          left: [],
        },
        { env: sb.env, exec: fakeAgentCli(sb.env).exec, procTable: () => new Map(), store: null },
      );
      expect(report.complete, JSON.stringify(report.left)).toBe(true);
      expect(existsSync(identityDir("client", sb.env))).toBe(false);
    },
  );

  it("names a secret it cannot check with the command that deletes it, in turno-browser's names and in turno's", async () => {
    await client();
    // turno's mcp.toml cannot be read (a folder in its place), so no secret can be checked.
    mkdirSync(join(turnoRoots(sb.env).config, "mcp.toml"), { recursive: true });
    const options = { env: sb.env, exec: fakeAgentCli(sb.env).exec, store: null };
    const commandFor = async (item: string) =>
      (await planRemoval("client", options)).left.find((l) => l.item === item && l.unchecked)?.command;
    useNames(STANDALONE_NAMES);
    expect(await commandFor("shared-user")).toBe("turno-browser secret remove shared-user, once nothing else uses it");
    useNames(TURNO_NAMES);
    try {
      // `turno browser secret remove` is no command: turno's is `turno secret rm`.
      expect(await commandFor("shared-user")).toBe("turno secret rm shared-user, once nothing else uses it");
      // A turno whose names predate `secretRemove` gets turno-browser's own command.
      useNames({ ...TURNO_NAMES, secretRemove: undefined });
      expect(await commandFor("shared-user")).toBe(
        "turno-browser secret remove shared-user, once nothing else uses it",
      );
    } finally {
      useNames(STANDALONE_NAMES);
    }
  });

  // Permission bits: POSIX, and not as root.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "lists an identities folder it cannot list, a half-written vault copy and an export it cannot read, and keeps them",
    async () => {
      const { exportFile } = await client();
      work();
      const copy = `${vaultPath("client", sb.env)}.123.tmp`;
      writeFileSync(copy, "{}");
      chmodSync(copy, 0o000);
      chmodSync(exportFile, 0o000);
      const identities = join(identitySettingsPath("client", sb.env), "..");
      const options = { env: sb.env, exec: fakeAgentCli(sb.env).exec, store: null };
      try {
        let plan = await planRemoval("client", options);
        expect(plan.left.filter((l) => l.unchecked)).toEqual([
          expect.objectContaining({ kind: "path", path: copy, what: "half-written vault index", unchecked: true }),
          expect.objectContaining({ kind: "path", path: exportFile, what: "session export", unchecked: true }),
        ]);
        expect(plan.items.map((i) => i.path)).not.toContain(copy);
        expect(plan.items.map((i) => i.path)).not.toContain(exportFile);
        // A folder it can enter but not list: the files it names still read.
        chmodSync(identities, 0o300);
        plan = await planRemoval("client", options);
        expect(plan.left).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: "path", what: "identities folder", unchecked: true }),
            // Another identity may use it, as far as remove can tell.
            expect.objectContaining({ kind: "keychain", item: "shared-user", unchecked: true }),
          ]),
        );
        expect(plan.kept).toEqual([]);
      } finally {
        chmodSync(identities, 0o700);
        chmodSync(copy, 0o600);
        chmodSync(exportFile, 0o600);
      }
    },
  );
});
