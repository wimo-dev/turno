import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "turno-core/cli";
import { cmdArgument, execCommand, readRegistrations, spawnPlan } from "../../src/agent-mcp.js";
import type { BrowserFunctions } from "../../src/api.js";
import { localTime } from "../../src/cli/identity.js";
import { detectAgents, init, shellWords } from "../../src/cli/init.js";
import { loginSummary } from "../../src/cli/login-summary.js";
import { errorHint } from "../../src/cli/do.js";
import { formatIdle } from "../../src/cli/do-background.js";
import {
  addWords,
  mcpCommand,
  pasteIn,
  setupConfig,
  setupLines,
  shellLine,
  unknownAgent,
} from "../../src/cli/setup.js";
import { openUrlCommand } from "../../src/cli/context.js";
import { siteOf, welcomePage } from "../../src/login.js";
import { STANDALONE_NAMES, useNames } from "../../src/names.js";
import { TURNO_NAMES } from "turno-core/paths";
import { fakeProgram, pathWith } from "../helpers/programs.js";
import { ctx, fakeAgentCli, fakeIo, real } from "./helpers.js";

/** A sandbox: turno's folders, a HOME, and a PATH with only the agents a test puts there. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "turno-init-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, "home"),
    PATH: bin,
    TURNO_CONFIG_DIR: join(root, "config"),
    TURNO_STATE_DIR: join(root, "state"),
    TURNO_DATA_DIR: join(root, "data"),
  };
  mkdirSync(env.HOME!);
  const agent = (name: string) => fakeProgram(bin, name);
  return { root, env, agent, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** An Io whose questions get `answers` in order, and that records each question. */
function asking(
  env: NodeJS.ProcessEnv,
  answers: string[],
): Io & { lines: string[]; errors: string[]; asked: string[] } {
  const io = fakeIo(env);
  const asked: string[] = [];
  return {
    ...io,
    asked,
    ask: async (q: string) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
  };
}

describe("turno-browser init", () => {
  let sb: ReturnType<typeof sandbox>;
  let api: BrowserFunctions;
  let logins: { id: string; url?: string }[];
  let runs: string[][];
  beforeEach(async () => {
    sb = sandbox();
    logins = [];
    runs = [];
    const realApi = await real();
    api = {
      ...realApi,
      loginIdentity: (async (id: string, o: { url?: string }) => {
        logins.push({ id, ...(o.url ? { url: o.url } : {}) });
        return { sites: ["mail.example.com"] };
      }) as BrowserFunctions["loginIdentity"],
    };
  });
  afterEach(() => sb.done());

  const run = async (command: string, args: readonly string[]) => {
    runs.push([command, ...args]);
    return 0;
  };

  it("asks the name, signs in on the first site and runs the agent's command on a yes", async () => {
    sb.agent("claude");
    const io = asking(sb.env, ["school", "mail.example.com", "", "", ""]);
    const c = ctx(api, { interactive: () => true });
    expect(await init(c, [], io, run)).toBe(0);
    expect(io.asked).toEqual([
      "Name [personal]: ",
      "First site to open (Enter for none): ",
      "Open Chrome now? [Y/n] ",
      "Agent [claude-code]: ",
      "Run it now? [Y/n] ",
    ]);
    expect(api.identityExists("school", sb.env)).toBe(true);
    expect(logins).toEqual([{ id: "school", url: "https://mail.example.com" }]);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.slice(0, 6)).toEqual(["claude", "mcp", "add", "--scope", "user", "browser-school"]);
    expect(runs[0]!.slice(-2)).toEqual(["--identity", "school"]);
    const out = io.lines.join("\n");
    expect(out).toContain("Saved. Sites you opened: mail.example.com.");
    expect(out).toContain('Done: Claude Code has the browser "school".');
    expect(out).toContain("Start a new Claude Code session and ask it to open https://mail.example.com.");
  });

  it("asks again after an invalid name and reuses an identity that is already there", async () => {
    await (await real()).addIdentity("work", sb.env);
    const io = asking(sb.env, ["Bad Name", "work", "", "n", "none"]);
    const c = ctx(api, { interactive: () => true });
    expect(await init(c, [], io, run)).toBe(0);
    expect(io.asked[0]).toBe("Name [work]: ");
    expect(io.errors.join("\n")).toMatch(/Bad Name/);
    expect(io.lines).toContain('Using the identity "work" that is already here.');
    expect(logins).toEqual([]);
    expect(runs).toEqual([]);
  });

  it("prints the block to paste for an agent without an mcp add command", async () => {
    mkdirSync(join(sb.env.HOME!, ".cursor"));
    const io = asking(sb.env, []);
    const c = ctx(api, { interactive: () => true });
    expect(await init(c, ["--identity", "school", "--agent", "cursor", "--no-login", "--yes"], io, run)).toBe(0);
    expect(runs).toEqual([]);
    const out = io.lines.join("\n");
    expect(out).toContain('"browser-school"');
    expect(out).toContain("Once it is added, start a new Cursor session");
  });

  it("names any MCP client as your MCP client in the next steps", async () => {
    const io = asking(sb.env, []);
    const c = ctx(api, { interactive: () => true });
    expect(await init(c, ["--identity", "school", "--agent", "json", "--no-login", "--yes"], io, run)).toBe(0);
    const out = io.lines.join("\n");
    expect(out).toContain("Once it is added, start a new session of your MCP client and ask it to open");
    expect(out).not.toContain("a new any MCP client session");
  });

  it("without a terminal needs --identity and --agent, skips the sign-in and runs nothing", async () => {
    sb.agent("claude");
    const io = fakeIo(sb.env);
    const c = ctx(api);
    await expect(init(c, [], io, run)).rejects.toThrow(/--identity and --agent/);
    // --json needs them too, even on a terminal.
    await expect(init(ctx(api, { interactive: () => true }), ["--json"], asking(sb.env, []), run)).rejects.toThrow(
      /--identity and --agent/,
    );
    expect(await init(c, ["--identity", "school", "--agent", "claude-code"], io, run)).toBe(0);
    expect(logins).toEqual([]);
    expect(runs).toEqual([]);
    expect(io.lines.join("\n")).toContain("Skipped: only a person can sign in.");
    expect(io.lines.join("\n")).toContain("claude mcp add --scope user browser-school");
  });

  it("--dry-run creates nothing, opens nothing and runs nothing", async () => {
    sb.agent("claude");
    const io = fakeIo(sb.env);
    const c = ctx(api, { interactive: () => true });
    expect(await init(c, ["--identity", "school", "--agent", "claude-code", "--dry-run"], io, run)).toBe(0);
    expect(api.identityExists("school", sb.env)).toBe(false);
    expect(logins).toEqual([]);
    expect(runs).toEqual([]);
    expect(io.lines.join("\n")).toContain('(dry run) would create the identity "school"');
  });

  it("refuses an unknown agent with the closest name", async () => {
    const c = ctx(api, { interactive: () => true });
    await expect(init(c, ["--agent", "claude"], asking(sb.env, []), run)).rejects.toThrow(/did you mean claude-code\?/);
  });

  it("finds the agents on the PATH, and Cursor by its folder", () => {
    expect(detectAgents(sb.env)).toEqual([]);
    sb.agent("codex");
    sb.agent("gemini");
    sb.agent("agy");
    mkdirSync(join(sb.env.HOME!, ".cursor"));
    expect(detectAgents(sb.env)).toEqual(["codex", "cursor", "gemini", "antigravity"]);
  });

  it("counts Grok Build's grok as Cursor", () => {
    sb.agent("grok");
    expect(detectAgents(sb.env)).toEqual(["cursor"]);
  });
});

describe("turno-browser init without a terminal", () => {
  let sb: ReturnType<typeof sandbox>;
  let api: BrowserFunctions;
  beforeEach(async () => {
    sb = sandbox();
    api = await real();
  });
  afterEach(() => sb.done());

  const report = (io: { lines: string[] }) => JSON.parse(io.lines.join("\n"));
  const flags = ["--identity", "school", "--agent", "claude-code", "--yes", "--json"];

  it("--yes runs the agent's command, reports it as JSON and records it; a second run changes nothing", async () => {
    sb.agent("claude");
    const agent = fakeAgentCli(sb.env);
    const c = ctx(api, { exec: agent.exec });
    const io = fakeIo(sb.env);
    expect(await init(c, flags, io)).toBe(0);
    const first = report(io);
    expect(first).toMatchObject({
      schemaVersion: 1,
      dryRun: false,
      identity: { id: "school", created: true, existed: false },
      login: { status: "skipped", reason: "no terminal: only a person can sign in" },
      mcp: {
        status: "added",
        agent: "claude-code",
        server: "browser-school",
        file: join("~", ".claude.json"),
        exitCode: 0,
        output: "add browser-school",
      },
    });
    expect(first.mcp.register.slice(0, 6)).toEqual(["claude", "mcp", "add", "--scope", "user", "browser-school"]);
    expect(first.mcp.run.slice(-2)).toEqual(["--identity", "school"]);
    expect(first.next.join("\n")).toContain("turno-browser login school");
    expect(agent.calls).toHaveLength(1);
    expect(agent.config().mcpServers["browser-school"]!.args.slice(-2)).toEqual(["--identity", "school"]);
    expect(readRegistrations("school", sb.env)).toMatchObject([
      { agent: "claude-code", server: "browser-school", file: join(sb.env.HOME!, ".claude.json") },
    ]);

    const again = fakeIo(sb.env);
    expect(await init(c, flags, again)).toBe(0);
    expect(report(again)).toMatchObject({
      identity: { created: false, existed: true },
      mcp: { status: "already", exitCode: null },
    });
    expect(agent.calls).toHaveLength(1);
    expect(readRegistrations("school", sb.env)).toHaveLength(1);
    expect(Object.keys(agent.config().mcpServers)).toEqual(["browser-school"]);
  });

  it("leaves a server of the same name with another command as it is", async () => {
    sb.agent("claude");
    writeFileSync(
      join(sb.env.HOME!, ".claude.json"),
      JSON.stringify({ mcpServers: { "browser-school": { command: "/old/mcp.js", args: ["--identity", "school"] } } }),
    );
    const agent = fakeAgentCli(sb.env);
    const io = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), flags, io)).toBe(0);
    const r = report(io);
    expect(r.mcp.status).toBe("differs");
    expect(agent.calls).toEqual([]);
  });

  it.each([
    [{ url: "http://127.0.0.1:8765/mcp/browser-school" }, "uses turno's gateway"],
    [{ url: "https://example.com/mcp" }, "uses a remote server"],
    [{ args: [42] }, "could not be read"],
  ] as const)("reports %s without suggesting removal", async (entry, detail) => {
    sb.agent("claude");
    writeFileSync(join(sb.env.HOME!, ".claude.json"), JSON.stringify({ mcpServers: { "browser-school": entry } }));
    const agent = fakeAgentCli(sb.env);
    const io = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), flags, io)).toBe(0);
    expect(io.lines.join("\n")).toContain(detail);
    expect(io.lines.join("\n")).not.toMatch(/another command|To replace it/);
    expect(agent.calls).toEqual([]);
  });

  it("tells a server registered without turno's names from one with another command", async () => {
    sb.agent("claude");
    const agent = fakeAgentCli(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), flags, fakeIo(sb.env))).toBe(0);
    useNames(TURNO_NAMES);
    try {
      const io = fakeIo(sb.env);
      expect(await init(ctx(api, { exec: agent.exec }), flags, io)).toBe(0);
      expect(report(io).mcp.status).toBe("differs");
      expect(io.lines.join("\n")).toContain("registered without turno's names");
      expect(io.lines.join("\n")).not.toContain("with another command");
      expect(agent.calls).toHaveLength(1);
    } finally {
      useNames(STANDALONE_NAMES);
    }
  });

  it.each([
    { code: 1, output: "MCP server browser-school already exists in user config", exit: 0, status: "already" },
    { code: 3, output: "not signed in", exit: 1, status: "failed" },
  ])("reports the agent's exit $code as $status and exits $exit", async ({ code, output, exit, status }) => {
    sb.agent("claude");
    const agent = fakeAgentCli(sb.env, { code, output });
    const io = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), flags, io)).toBe(exit);
    expect(report(io).mcp).toMatchObject({ status, exitCode: code, output });
    expect(io.errors).toEqual([]);
    expect(readRegistrations("school", sb.env)).toHaveLength(exit === 0 ? 1 : 0);
  });

  it("exits 127 when --yes names an agent whose program is not on the PATH", async () => {
    const agent = fakeAgentCli(sb.env);
    const io = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), flags, io)).toBe(127);
    expect(report(io).mcp).toMatchObject({ status: "not_installed", exitCode: null });
    expect(agent.calls).toEqual([]);
  });

  const antigravity = ["--identity", "school", "--agent", "antigravity", "--yes"];
  // On Windows setup starts the npm shim through cmd.exe.
  const mcp = process.platform === "win32" ? ["cmd", "/c", "turno-browser-mcp"] : ["turno-browser-mcp"];
  const ours = { command: mcp[0], args: [...mcp.slice(1), "--identity", "school"] };

  it("gives Antigravity CLI the browser with agy mcp add, its words in order", async () => {
    expect(
      addWords("antigravity", "browser-x", "turno-browser-mcp", ["--identity", "x"], { A: "1", B: "a b" }),
    ).toEqual([
      "agy",
      "mcp",
      "add",
      "-e",
      "A=1",
      "-e",
      "B=a b",
      "browser-x",
      "--",
      "turno-browser-mcp",
      "--identity",
      "x",
    ]);
    sb.agent("agy");
    sb.agent("turno-browser-mcp");
    const agent = fakeAgentCli(sb.env);
    const io = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), [...antigravity, "--json"], io)).toBe(0);
    expect(report(io).mcp).toMatchObject({
      status: "added",
      file: join("~", ".gemini", "config", "mcp_config.json"),
    });
    expect(agent.calls).toEqual([["agy", "mcp", "add", "browser-school", "--", ...mcp, "--identity", "school"]]);
  });

  it("without agy, prints the entry to paste, reports it, and says whether gemini is there", async () => {
    sb.agent("turno-browser-mcp");
    const agent = fakeAgentCli(sb.env);
    const missing = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), [...antigravity, "--json"], missing)).toBe(127);
    const r = report(missing);
    expect(r.mcp.status).toBe("not_installed");
    expect(r.mcp.notes.at(-1)).toBe("gemini (Gemini CLI) is not on the PATH either.");
    const entry = { mcpServers: { "browser-school": ours } };
    expect(JSON.parse(r.mcp.config)).toEqual(entry);
    const text = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), antigravity, text)).toBe(127);
    const printed = text.lines.join("\n");
    expect(printed).toContain(JSON.stringify(entry, null, 2));
    expect(printed).toContain(`Or run${pasteIn()}: agy mcp add browser-school -- ${mcp.join(" ")} --identity school`);
    expect(text.errors).toEqual([
      `agy is not on the PATH, so Antigravity CLI cannot be given the browser now; run the line above${pasteIn()} once it is. gemini (Gemini CLI) is not on the PATH either.`,
    ]);
    sb.agent("gemini");
    const other = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), [...antigravity, "--json"], other)).toBe(127);
    expect(report(other).mcp.notes.at(-1)).toBe(
      "gemini is on the PATH: --agent gemini gives the browser to Gemini CLI.",
    );
    expect(agent.calls).toEqual([]);
  });

  it("says agy is there when --agent gemini finds no gemini", async () => {
    sb.agent("agy");
    const io = fakeIo(sb.env);
    const gemini = ["--identity", "school", "--agent", "gemini", "--yes", "--json"];
    expect(await init(ctx(api, { exec: fakeAgentCli(sb.env).exec }), gemini, io)).toBe(127);
    expect(report(io).mcp.notes.at(-1)).toBe(
      "agy is on the PATH: --agent antigravity gives the browser to Antigravity CLI.",
    );
  });

  it("offers agy mcp enable only for its own disabled server, and Gemini's disabled key changes nothing", async () => {
    sb.agent("agy");
    sb.agent("gemini");
    sb.agent("turno-browser-mcp");
    const agent = fakeAgentCli(sb.env);
    const write = (file: string, entry: object) => {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, JSON.stringify({ mcpServers: { "browser-school": entry } }));
    };
    const run = async (flags: string[]) => {
      const io = fakeIo(sb.env);
      expect(await init(ctx(api, { exec: agent.exec }), flags, io)).toBe(0);
      return { r: flags.includes("--json") ? report(io) : undefined, io };
    };
    const agy = join(sb.env.HOME!, ".gemini", "config", "mcp_config.json");
    write(agy, { ...ours, disabled: true });
    const off = await run([...antigravity, "--json"]).then((x) => ({ r: x.r! }));
    expect(off.r.mcp.status).toBe("disabled");
    expect(off.r.mcp.notes.at(-1)).toBe(
      `Antigravity CLI has the browser "school" (browser-school in ${join("~", ".gemini", "config", "mcp_config.json")}), but it is disabled there; it was left as it is. To turn it on: agy mcp enable browser-school.`,
    );
    expect(off.r.next[0]).toMatch(/^Once it is enabled, start a new Antigravity CLI session/);
    const offText = await run(antigravity);
    expect(offText.io.lines).toContain(off.r.next[0]);
    write(agy, { command: "other-tool", args: ["--identity", "school"], disabled: true });
    const other = await run([...antigravity, "--json"]).then((x) => ({ r: x.r! }));
    expect(other.r.mcp.status).toBe("differs");
    expect(other.r.mcp.notes.join("\n")).not.toContain("enable");
    write(agy, { ...ours, disabled: false });
    expect((await run([...antigravity, "--json"])).r?.mcp.status).toBe("already");
    write(join(sb.env.HOME!, ".gemini", "settings.json"), { ...ours, disabled: true });
    const gemini = await run(["--identity", "school", "--agent", "gemini", "--yes", "--json"]);
    expect(gemini.r?.mcp.status).toBe("already");
    expect(agent.calls).toEqual([]);
  });

  it("offers manual Cursor setup with only grok installed", async () => {
    sb.agent("grok");
    const agent = fakeAgentCli(sb.env);
    const io = fakeIo(sb.env);
    expect(
      await init(ctx(api, { exec: agent.exec }), ["--identity", "school", "--agent", "cursor", "--yes", "--json"], io),
    ).toBe(0);
    expect(agent.calls).toEqual([]);
    expect(report(io).mcp).toMatchObject({ status: "manual", register: null, file: join("~", ".cursor", "mcp.json") });
  });

  it("reports the block to paste for an agent without an add command", async () => {
    const io = fakeIo(sb.env);
    expect(await init(ctx(api), ["--identity", "school", "--agent", "cursor", "--yes", "--json"], io)).toBe(0);
    const r = report(io);
    expect(r.mcp).toMatchObject({ status: "manual", register: null, file: join("~", ".cursor", "mcp.json") });
    expect(JSON.parse(r.mcp.config).mcpServers["browser-school"].args.slice(-2)).toEqual(["--identity", "school"]);
  });

  it("--json --dry-run creates nothing and says what it would run", async () => {
    sb.agent("claude");
    const agent = fakeAgentCli(sb.env);
    const io = fakeIo(sb.env);
    expect(await init(ctx(api, { exec: agent.exec }), [...flags, "--dry-run"], io)).toBe(0);
    expect(report(io)).toMatchObject({
      dryRun: true,
      identity: { created: false, existed: false },
      login: { status: "skipped" },
      mcp: { status: "would_add" },
    });
    expect(api.identityExists("school", sb.env)).toBe(false);
    expect(agent.calls).toEqual([]);
  });
});

describe("the words of the first steps", () => {
  const c = ctx({} as BrowserFunctions);

  it("splits setup's shell line back into words", () => {
    expect(shellWords("claude mcp add --scope user browser-a -- '/x y/mcp.js' --identity a")).toEqual([
      "claude",
      "mcp",
      "add",
      "--scope",
      "user",
      "browser-a",
      "--",
      "/x y/mcp.js",
      "--identity",
      "a",
    ]);
  });

  it("says what a login saved, or that it saved nothing", () => {
    expect(loginSummary(c, "school", [])).toBe(
      "Closed. No site was opened, so no new sign-in was saved. Open one directly with turno-browser login school --url https://mail.example.com",
    );
    expect(loginSummary(c, "school", ["a.com", "b.com"])).toBe(
      "Saved. Sites you opened: a.com, b.com. The agent starts with the same cookies on them.",
    );
    expect(loginSummary(c, "school", ["a", "b", "c", "d", "e", "f"])).toContain("a, b, c, d and 2 more");
  });

  it("names the sites a login opened and skips internal pages", () => {
    expect(siteOf("https://www.github.com/login")).toBe("github.com");
    expect(siteOf("about:blank")).toBeUndefined();
    expect(siteOf("chrome://newtab/")).toBeUndefined();
  });

  it("opens a welcome page that names the identity, escaped", () => {
    const html = welcomePage('a"<b>', "turno-browser login x");
    expect(html).toContain("a&quot;&lt;b&gt;");
    expect(html).toContain("Close the window when you are done");
    expect(html).not.toContain("<b>");
  });

  it("guesses the agent a person meant", () => {
    expect(unknownAgent("claude")).toContain("did you mean claude-code?");
    expect(unknownAgent("Cursr")).toContain("did you mean cursor?");
    expect(unknownAgent("vim")).not.toContain("did you mean");
  });

  it("gives a next step for a stale ref or text where a ref goes", () => {
    expect(
      errorHint(
        "No element on the page has the ref e99 now. Take a snapshot for the current refs.",
        "turno-browser",
        "s",
      ),
    ).toContain("refs change with the page");
    expect(errorHint("Ref e99 not found in the current page snapshot.", "turno-browser", "s")).toContain(
      "turno-browser do s snapshot",
    );
    expect(errorHint('"Learn more" does not match any elements.', "turno-browser", "s")).toContain(
      'turno-browser do s find "<text>"',
    );
    expect(errorHint("Timeout 5000ms exceeded", "turno-browser", "s")).toBeUndefined();
  });

  it("writes idle limits and times the way a person reads them", () => {
    expect(formatIdle(15 * 60_000)).toBe("15m");
    expect(formatIdle(3_600_000)).toBe("1h");
    expect(formatIdle(90_000)).toBe("90s");
    expect(localTime("not a time")).toBe("not a time");
    expect(localTime("2026-11-20T05:46:30.169Z")).toMatch(/^2026-11-(19|20) \d\d:\d\d$/);
  });
});

describe("running an agent's command on Windows", () => {
  const tricky = ["a b", 'say "hi"', "100%", "x&y|z", "^caret", "trail\\", 'back\\"slash', "(paren)", "!bang", ""];

  it("quotes each argument for the program and escapes cmd.exe's characters twice", () => {
    expect(cmdArgument("x&y")).toBe('^^^"x^^^&y^^^"');
    expect(cmdArgument('a"b\\')).toBe('^^^"a\\^^^"b\\\\^^^"');
  });

  it("runs a .cmd shim through cmd.exe and an .exe as it is", () => {
    const dir = mkdtempSync(join(tmpdir(), "turno-spawn-"));
    try {
      writeFileSync(join(dir, "claude.cmd"), "");
      const env = { Path: dir, PATHEXT: ".EXE;.CMD", ComSpec: "C:\\Windows\\system32\\cmd.exe" };
      expect(spawnPlan("claude", ["mcp", "list"], { ...env, Path: "" }, "win32")).toEqual({
        file: "claude",
        args: ["mcp", "list"],
        verbatim: false,
      });
      expect(spawnPlan("claude", ["mcp"], env, "darwin")).toEqual({ file: "claude", args: ["mcp"], verbatim: false });
      if (process.platform !== "win32") return;
      const plan = spawnPlan("claude", ["mcp", "x&y"], env, "win32");
      expect(plan.file).toBe("C:\\Windows\\system32\\cmd.exe");
      expect(plan.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
      expect(plan.verbatim).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A real cmd.exe and a real npm-style shim: each argument arrives as it was given.
  it.runIf(process.platform === "win32")("passes every argument through an npm-style shim unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "turno-spawn-"));
    try {
      fakeProgram(join(dir, "bin"), "echoargs", "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
      const env = { ...process.env, PATH: pathWith(process.env.PATH, join(dir, "bin")) };
      const r = await execCommand("echoargs", tricky, env);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.output)).toEqual(tricky);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("how an agent starts turno-browser-mcp", () => {
  it("by name when it is on the PATH, through cmd /c on Windows; else by its full path, run by Node on Windows", () => {
    const empty = { PATH: "" };
    expect(mcpCommand(empty, "linux")).toMatchObject({ args: [], onPath: false });
    expect(mcpCommand(empty, "linux").command).toMatch(/[\\/]bin[\\/]mcp\.js$/);
    const win = mcpCommand(empty, "win32");
    expect(win.command).toBe(process.execPath);
    expect(win.args[0]).toMatch(/[\\/]bin[\\/]mcp\.js$/);
    const dir = mkdtempSync(join(tmpdir(), "turno-mcp-"));
    try {
      fakeProgram(dir, "turno-browser-mcp");
      const env = { PATH: pathWith(undefined, dir) };
      expect(mcpCommand(env)).toEqual(
        process.platform === "win32"
          ? { command: "cmd", args: ["/c", "turno-browser-mcp"], onPath: true }
          : { command: "turno-browser-mcp", args: [], onPath: true },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints a line PowerShell reads on Windows, and a POSIX one elsewhere", () => {
    const words = [
      "claude",
      "mcp",
      "add",
      "--",
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\x\\mcp.js",
      "--identity",
      "a",
    ];
    expect(shellLine(words, "win32")).toBe(
      "claude mcp add -- 'C:\\Program Files\\nodejs\\node.exe' C:\\x\\mcp.js --identity a",
    );
    expect(shellLine(["claude", "/x y/mcp.js"], "linux")).toBe("claude '/x y/mcp.js'");
    // What PowerShell would expand, splat or split goes in single quotes, a single quote doubled.
    const odd = ["C:\\$x", "a`b", "%VAR%", "it's", "it\u2019s", "@a", "a,b"];
    expect(shellLine(odd, "win32")).toBe("'C:\\$x' 'a`b' '%VAR%' 'it''s' 'it\u2019\u2019s' '@a' 'a,b'");
    const cfg = setupConfig("codex", "a", "C:\\my tools\\mcp.cmd");
    expect(setupLines(cfg, "win32")).toContain(`Or run in PowerShell: ${cfg.shell}`);
    expect(setupLines(cfg, "linux")).toContain(`Or run: ${cfg.shell}`);
  });

  it("opens a link without cmd.exe on Windows, so & stays part of it", () => {
    const url = "https://example.com/?a=1&b=2";
    expect(openUrlCommand(url, "win32")).toEqual({
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", url],
    });
    expect(openUrlCommand(url, "darwin")).toEqual({ command: "open", args: [url] });
    expect(openUrlCommand(url, "linux")).toEqual({ command: "xdg-open", args: [url] });
  });
});
