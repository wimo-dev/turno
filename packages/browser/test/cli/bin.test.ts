import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeSecretStore, fakeSecretStore } from "../helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { pasteIn } from "../../src/cli/setup.js";
import { fakeProgram, pathWith, slashes } from "../helpers/programs.js";
import { DISABLED_NAMES } from "../../src/policy.js";

/**
 * The `turno-browser` program, run from dist/ in a throwaway HOME: the identity commands without
 * turno-cli. The secret store is the file-backed fake, and no command here starts Chrome.
 */

const BIN = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const PKG = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  version: string;
  bin: Record<string, string>;
};

let sb: Sandbox;
let store: FakeSecretStore;
beforeEach(() => {
  sb = sandbox();
  store = fakeSecretStore(sb);
});
afterEach(() => sb.cleanup());

function run(args: string[], input = "") {
  return runWith(args, {}, input);
}

function runWith(args: string[], extra: NodeJS.ProcessEnv, input = "") {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    env: { ...sb.env, TURNO_NO_INPUT: "1", ...extra },
    encoding: "utf8",
    input,
    timeout: 30_000,
  });
  // A run that timed out has no exit code: its error says so.
  return { code: r.status, out: r.stdout, err: r.error ? `${r.stderr}${r.error.message}` : r.stderr };
}

/** How an agent starts turno-browser-mcp found on the PATH: through cmd.exe on Windows, where npm installs a `.cmd`. */
const MCP = process.platform === "win32" ? ["cmd", "/c", "turno-browser-mcp"] : ["turno-browser-mcp"];

/** A PATH where turno-browser-mcp is found: a stand-in in the sandbox. */
function onPath(): NodeJS.ProcessEnv {
  const dir = join(sb.home, "mcpbin");
  fakeProgram(dir, "turno-browser-mcp");
  return { PATH: pathWith(sb.env.PATH, dir) };
}

/** Every file under `dir`, for "writes nothing". */
function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter((f) => !f.includes(`${sep}mcpbin${sep}`))
    .sort();
}

const settingsFile = (id: string) => join(sb.home, ".local", "share", "turno", "browser", "identities", `${id}.json`);

describe("turno-browser", () => {
  it("is a bin of the package, and prints its version and its help by section", () => {
    expect(PKG.bin["turno-browser"]).toBe("dist/cli/main.js");
    expect(run(["--version"])).toMatchObject({ code: 0, out: `turno-browser ${PKG.version}\n` });
    const help = run(["--help"]);
    expect(help.code).toBe(0);
    for (const section of ["Identities", "Connect an agent", "Sign-ins and sessions", "Flows and recordings", "Checks"])
      expect(help.out).toContain(section);
    expect(help.out).toMatch(/^ {2}add +create an identity/m);
    expect(help.out).toContain("turno-browser-mcp --identity <id>");
    expect(help.out).not.toMatch(/detector|fingerprint|patchright/i);
    expect(run([]).out).toBe(help.out);
    expect(run(["help", "add"]).out).toContain("turno-browser add <id>");
  });

  it("adds an identity and prints how to connect an agent instead of an mcp.toml block", () => {
    const r = run(["add", "client", "--languages", "es-MX,es,en"]);
    expect(r.code).toBe(0);
    expect(slashes(r.out)).toMatch(/identity "client" ready at ~\/\.local\/share\/turno\/browser\/identities\/client/);
    expect(r.out).toContain("turno-browser setup claude-code --identity client");
    expect(r.out).toContain("turno-browser-mcp --identity client");
    expect(r.out).toContain("turno-browser login client");
    expect(r.out).not.toMatch(/mcp\.toml|turno mcp sync|turno identity/);
    expect(JSON.parse(readFileSync(settingsFile("client"), "utf8")).languages).toEqual(["es-MX", "es", "en"]);
  });

  it("lists identities, as text and as JSON", () => {
    expect(run(["list"]).out).toMatch(/No browser identities yet\. Create one with `turno-browser add <id>`\./);
    run(["add", "client"]);
    const text = run(["list"]);
    expect(text.code).toBe(0);
    expect(text.out).toMatch(/^client +not in use/m);
    expect(JSON.parse(run(["list", "--json"]).out)).toEqual([
      {
        schemaVersion: 1,
        id: "client",
        inUse: false,
        dir: join("~", ".local", "share", "turno", "browser", "identities", "client"),
      },
    ]);
  });

  it("sets and shows identity.json, with turno-browser in its hints", () => {
    run(["add", "client"]);
    const set = run(["set", "client", "--timezone", "Europe/Madrid", "--sharing", "tabs"]);
    expect(set.code).toBe(0);
    expect(set.out).toMatch(/updated identity\.json of "client"/);
    // On its own there is no mcp.toml to change after --sharing.
    expect(set.out).not.toMatch(/mcp\.toml|turno mcp sync/);
    const show = run(["show", "client", "--json"]);
    expect(show.code).toBe(0);
    expect(JSON.parse(show.out).settings).toMatchObject({ timezone: "Europe/Madrid", sharing: "tabs" });
    expect(run(["show", "nobody"])).toMatchObject({ code: 2 });
    expect(run(["show", "nobody"]).err).toBe(
      'turno-browser: identity "nobody" does not exist (turno-browser add nobody)\n',
    );
    const setHelp = run(["set", "--help"]).out;
    expect(setHelp).toContain("(turno-browser doctor says how)");
    // --disable lists the policy's features and each captcha kind, in the policy's order.
    const disable = /features that do not exist for it: ([\s\S]*?)\n {2}--/.exec(setHelp)?.[1];
    expect(disable?.split(/,\s+/)).toEqual(DISABLED_NAMES);
    expect(run(["set", "client", "--resources", "low"]).code).toBe(0);
    expect(run(["show", "client"]).out).toMatch(/^ *resources +low: at most 2 tabs/m);
    expect(run(["set", "client", "--resources", "tiny"]).err).toContain(
      '--resources must be "auto" (the default: the low-resource preset while memory is short), "normal" or "low"',
    );
  });

  it("lists a vault without its values", () => {
    run(["add", "client"]);
    const add = run(
      ["vault", "add", "client", "mail", "--url", "https://mail.example.com", "--username-stdin"],
      "alice@example.com\nhunter2-correct-horse\n",
    );
    expect(add.code).toBe(0);
    expect(add.out).not.toContain("hunter2");
    expect(add.out).not.toContain("alice@example.com");
    const list = run(["vault", "list", "client"]);
    expect(list.code).toBe(0);
    expect(list.out).toMatch(/^mail +password +https:\/\/mail\.example\.com$/m);
    expect(list.out).toContain("turno-browser vault submit client auto|confirm");
    expect(list.out).not.toContain("hunter2");
  });

  it("runs the doctor without starting Chrome", () => {
    run(["add", "client"]);
    const r = run(["doctor", "--no-launch", "--json"]);
    expect([0, 1]).toContain(r.code);
    const report = JSON.parse(r.out) as { ok: boolean; checks: { area: string }[] };
    expect(report.checks.some((c) => c.area === "identity client")).toBe(true);
  });

  it("runs do through the identity's background server, and prints its help", () => {
    run(["add", "client"]);
    const session = run(["do", "client", "session"]);
    expect(session.code).toBe(0);
    expect(session.out).toContain("server: not running; the next action starts it");
    expect(session.out).toContain("state: none yet; the next action opens it");
    expect(run(["do", "client", "end"])).toMatchObject({ code: 0, out: "no session default of client to end\n" });
    const missing = run(["do", "nobody", "open", "https://example.com"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toBe('turno-browser: browser identity "nobody" does not exist (turno-browser add nobody)\n');
    // `emulate` reads the identity's settings through the api, which the other actions never load.
    expect(run(["do", "nobody", "emulate", "--color-scheme", "dark"])).toMatchObject({ code: 1, err: missing.err });
    const help = run(["do", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("turno-browser do <id> <action>");
    expect(help.out).toContain("through its background server");
    expect(help.out).not.toContain("--profile");
  });

  it("shows, starts and stops background servers by name", () => {
    run(["add", "client"]);
    expect(run(["background"])).toMatchObject({
      code: 0,
      out: "No background server runs. turno-browser do <id> <action> starts one.\n",
    });
    expect(JSON.parse(run(["background", "status", "--json"]).out)).toEqual([]);
    expect(run(["background", "stop", "client"])).toMatchObject({
      code: 0,
      out: 'no background server of "client" runs\n',
    });
    expect(run(["background", "start", "nobody"]).code).toBe(2);
    expect(run(["background", "--help"]).out).toContain("turno-browser background stop <id>");
  });

  it("prints the MCP config of each agent, and writes nothing", () => {
    run(["add", "client"]);
    const before = files(sb.home);
    const claude = runWith(["setup", "claude-code", "--identity", "client"], onPath());
    expect(claude.code).toBe(0);
    expect(claude.out).toBe(
      [
        `Run this once${pasteIn()} to give Claude Code the browser identity "client":`,
        "",
        `claude mcp add --scope user browser-client -- ${MCP.join(" ")} --identity client`,
        "",
        "--scope user adds it to every project; leave it out to add it to the current folder only.",
        "Subagents that run turno-browser do share the agent's session and tab; give each its own: TURNO_BROWSER_SESSION=<subagent> turno-browser do client <action>.",
        "Start a new agent session to load it. Sign in to your sites once with turno-browser login client.",
        "",
      ].join("\n"),
    );
    const codex = runWith(["setup", "codex"], onPath());
    const stdio = { command: MCP[0], args: [...MCP.slice(1), "--identity", "client"] };
    expect(codex.out).toContain(
      `[mcp_servers.browser-client]\ncommand = "${stdio.command}"\nargs = ${JSON.stringify(stdio.args).replace(/","/g, '", "')}\n`,
    );
    expect(codex.out).toContain(
      `Or run${pasteIn()}: codex mcp add browser-client -- ${MCP.join(" ")} --identity client`,
    );
    for (const [agent, entry] of [
      ["cursor", { type: "stdio", ...stdio }],
      ["copilot", { type: "local", ...stdio, tools: ["*"] }],
      ["gemini", stdio],
      ["antigravity", stdio],
      ["json", stdio],
    ] as const) {
      const r = runWith(["setup", agent, "--json"], onPath());
      expect(r.code).toBe(0);
      const out = JSON.parse(r.out) as { config: string; server: string };
      expect(out.server).toBe("browser-client");
      expect(JSON.parse(out.config)).toEqual({ mcpServers: { "browser-client": entry } });
    }
    // Not on the PATH: the full path of this install's server (run by Node on Windows). The PATH is an
    // empty folder, so a turno-browser-mcp installed next to this Node does not count.
    const empty = join(sb.home, "emptybin");
    mkdirSync(empty);
    const full = JSON.parse(runWith(["setup", "json", "--json"], { PATH: empty }).out);
    const script = fileURLToPath(new URL("../../dist/bin/mcp.js", import.meta.url));
    expect([full.command, ...full.args]).toEqual([
      ...(process.platform === "win32" ? [process.execPath] : []),
      script,
      "--identity",
      "client",
    ]);
    expect(full.notes).toEqual(expect.arrayContaining([expect.stringMatching(/not on the PATH/)]));
    expect(files(sb.home)).toEqual(before);
  });

  it("refuses setup without an agent it knows or an identity to pick", () => {
    expect(run(["setup", "claude-code"])).toMatchObject({
      code: 2,
      err: "turno-browser: no identity yet: create one with turno-browser add <id>, then turno-browser setup <agent> --identity <id>\n",
    });
    run(["add", "client"]);
    run(["add", "work"]);
    expect(run(["setup", "codex"]).err).toBe("turno-browser: pick an identity with --identity: client, work\n");
    expect(run(["setup", "vim", "--identity", "client"]).err).toBe(
      'turno-browser: unknown agent "vim" (agents: claude-code, codex, cursor, copilot, gemini, antigravity, json)\n',
    );
    expect(run(["setup", "codex", "--identity", "nobody"])).toMatchObject({ code: 2 });
  });

  it("stores, checks, lists and removes the secrets identity.json names, never printing them", () => {
    run(["add", "client"]);
    run([
      "set",
      "client",
      "--proxy-server",
      "http://proxy.example.com:8080",
      "--proxy-username",
      "alice",
      "--proxy-password",
      "keychain:client-proxy",
    ]);
    const missing = run(["secret", "list"]);
    expect(missing.code).toBe(1);
    expect(missing.out).toMatch(
      /^MISSING {2}keychain:client-proxy {2}\(client\) {2}turno-browser secret set client-proxy$/m,
    );
    const set = run(["secret", "set", "client-proxy"], "correct-horse-battery");
    expect(set).toMatchObject({ code: 0, out: "stored keychain:client-proxy\n" });
    expect(store.read("client-proxy")).toBe("correct-horse-battery");
    expect(run(["secret", "has", "client-proxy"]).code).toBe(0);
    const list = run(["secret", "list", "--json"]);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.out)).toEqual([
      { schemaVersion: 1, item: "client-proxy", stored: true, identities: ["client"] },
    ]);
    expect(list.out + set.out).not.toContain("correct-horse");
    expect(run(["secret", "remove", "client-proxy"])).toMatchObject({
      code: 0,
      out: "removed keychain:client-proxy\n",
    });
    expect(run(["secret", "has", "client-proxy"]).code).toBe(1);
    expect(run(["secret", "set", "empty"], "").code).toBe(2);
  });

  it("reports usage errors with exit 2, as text or JSON", () => {
    expect(run(["add"])).toMatchObject({
      code: 2,
      err: "turno-browser: add needs an identity id (for example: turno-browser add work)\n",
    });
    const json = run(["show", "nobody", "--json"]);
    expect(json.code).toBe(2);
    expect(JSON.parse(json.err).error).toMatchObject({ code: "usage", exitCode: 2 });
    expect(run(["nope"]).code).toBe(2);
    expect(run(["--color", "pink", "list"]).code).toBe(2);
    expect(existsSync(join(sb.home, ".config", "turno"))).toBe(false);
  });
});

/**
 * A `claude` on the sandbox PATH that does what `claude mcp add|remove --scope user` does to
 * ~/.claude.json, and logs each call. Never the real agent.
 */
function fakeClaude(): { log: string; config: () => Record<string, unknown> } {
  const dir = join(sb.home, "agentbin");
  const log = join(sb.home, "claude.log");
  const config = join(sb.home, ".claude.json");
  fakeProgram(
    dir,
    "claude",
    `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const file = ${JSON.stringify(config)};
const c = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { mcpServers: {} };
const name = args[4];
if (args[1] === "add") { const rest = args.slice(args.indexOf("--") + 1); c.mcpServers[name] = { type: "stdio", command: rest[0], args: rest.slice(1) }; }
else if (args[1] === "remove") { if (!c.mcpServers[name]) { console.error("not found"); process.exit(1); } delete c.mcpServers[name]; }
fs.writeFileSync(file, JSON.stringify(c));
console.log(args[1] + " " + name);
`,
  );
  return {
    log,
    config: () => (existsSync(config) ? (JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>) : {}),
  };
}

describe("onboarding and offboarding without a terminal", () => {
  it("init --yes --json registers the agent, remove --yes --json takes everything out again", () => {
    const claude = fakeClaude();
    const env = { PATH: pathWith(onPath().PATH, join(sb.home, "agentbin")) };
    const first = runWith(["init", "--identity", "client", "--agent", "claude-code", "--yes", "--json"], env);
    expect(first.code).toBe(0);
    const report = JSON.parse(first.out);
    expect(report.mcp).toMatchObject({ status: "added", exitCode: 0, output: "add browser-client" });
    expect(claude.config()).toEqual({
      mcpServers: {
        "browser-client": { type: "stdio", command: MCP[0], args: [...MCP.slice(1), "--identity", "client"] },
      },
    });
    const again = runWith(["init", "--identity", "client", "--agent", "claude-code", "--yes", "--json"], env);
    expect(JSON.parse(again.out).mcp.status).toBe("already");
    expect(readFileSync(claude.log, "utf8").trim().split("\n")).toHaveLength(1);

    const refused = runWith(["remove", "client"], env);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("pass --yes");

    const removed = runWith(["remove", "client", "--yes", "--json"], env);
    expect(removed.code, removed.err).toBe(0);
    const r = JSON.parse(removed.out);
    expect(r).toMatchObject({ complete: true, failed: [], left: [] });
    expect(r.deleted.map((d: { kind: string }) => d.kind)).toContain("mcp");
    expect(claude.config()).toEqual({ mcpServers: {} });
    expect(existsSync(settingsFile("client"))).toBe(false);
  });
});

describe("shell completion", () => {
  const complete = (...words: string[]) =>
    run(["__complete", "--", ...words])
      .out.trim()
      .split("\n")
      .filter(Boolean);

  it("completes commands, identities, setup agents, do actions and flags", () => {
    expect(run(["add", "client"]).code).toBe(0);
    expect(run(["add", "work"]).code).toBe(0);
    expect(complete("se")).toEqual(["setup", "sessions", "secret", "set"]);
    expect(complete("show", "")).toEqual(["client", "work"]);
    expect(complete("tabs", "")).toEqual(["client", "work"]);
    expect(complete("setup", "")).toEqual([
      "claude-code",
      "codex",
      "cursor",
      "copilot",
      "gemini",
      "antigravity",
      "json",
    ]);
    expect(complete("setup", "codex", "--identity", "w")).toEqual(["work"]);
    expect(complete("background", "")).toEqual(["status", "start", "stop"]);
    expect(complete("background", "stop", "c")).toEqual(["client"]);
    expect(complete("do", "client", "snap")).toEqual(["snapshot"]);
    expect(complete("show", "client", "--")).toEqual(["--json", "--help"]);
    expect(complete("set", "work", "--color", "o")).toEqual(["ocean", "orchid"]);
    expect(complete("--no-input", "set", "work", "--color", "o")).toEqual(["ocean", "orchid"]);
    // vault add and secret set have no --color of their own: there it is the output flag.
    expect(complete("vault", "add", "work", "--color", "")).toEqual(["auto", "always", "never"]);
    expect(complete("import", "")).toEqual([":file"]);
    expect(complete("completion", "")).toEqual(["zsh", "bash", "fish"]);
    // Secret names come from the secret store, which completion never reads.
    expect(complete("secret", "has", "")).toEqual([]);
  });

  it("prints a script for each shell and refuses an unknown one", () => {
    for (const shell of ["zsh", "bash", "fish"]) {
      const r = run(["completion", shell]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("turno-browser __complete --");
    }
    const bad = run(["completion", "tcsh"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("usage: turno-browser completion <zsh|bash|fish>");
    expect(run(["--help"]).out).toContain("turno-browser completion <zsh|bash|fish>");
  });
});

describe("a closed pipe", () => {
  it("ends quietly when the reader stops early (turno-browser --help | head)", () => {
    for (let i = 0; i < 5; i++) {
      const r = spawnSync("sh", ["-c", `"${process.execPath}" "${BIN}" --help | head -c 1 >/dev/null`], {
        env: sb.env,
        encoding: "utf8",
      });
      expect(r.stderr).not.toContain("EPIPE");
    }
  });
});
