import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backgroundOptionsPath } from "../src/background-state.js";
import { runBench } from "../src/bench.js";
import { runDoctor } from "../src/doctor.js";
import { createEngine } from "../src/engine.js";
import type { ServedIdentity } from "../src/doctor.js";
import { addIdentity } from "../src/identities.js";
import { standaloneHost } from "../src/cli/context.js";
import { loginIdentity } from "../src/login.js";
import { readChromeMetadata } from "../src/network-chrome.js";
import { withProfile } from "../src/session-export.js";
import * as api from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * Every Chrome turno starts gets the launch options of the agent's browser: what the identity's
 * agent resolves (from the caller's environment, the identity's registrations in the agents' config
 * files, and the last background server), off on Linux as root, with the one exception
 * `withIdentityBrowser` makes, Chrome for Testing on Linux. Each launch site runs here up to the
 * launch, which is captured and refused, so no Chrome starts.
 */

const VIA_HELPER = vi.hoisted(() => /[\\/]chrome-launch\.[cm]?[jt]s:\d/);
/** What a captured launch throws: by default "launch captured". */
const launchError = vi.hoisted(() => ({ message: "launch captured" }));
const launches = vi.hoisted(() => [] as { options: Record<string, unknown>; viaHelper: boolean }[]);
vi.mock("patchright-core", async (original) => {
  const capture = async (options: Record<string, unknown>) => {
    // A site that sets the options by hand, without the helper, fails here too.
    launches.push({ options, viaHelper: VIA_HELPER.test(new Error().stack ?? "") });
    throw new Error(launchError.message);
  };
  return {
    ...(await original<object>()),
    chromium: {
      launchPersistentContext: (_dir: string, options: Record<string, unknown>) => capture(options),
      launch: (options: Record<string, unknown>) => capture(options),
    },
  };
});
// The bench loads patchright-core by path, so it gets the same mock.
vi.mock("../src/patchright.js", async (original) => {
  const real = await original<typeof import("../src/patchright.js")>();
  return {
    ...real,
    resolveFrom: (name: string) =>
      name === "patchright-core" ? fileURLToPath(import.meta.resolve("patchright-core")) : real.resolveFrom(name),
  };
});

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  launches.length = 0;
  // Not root, wherever the tests run: root is a case of its own below.
  if (process.getuid) vi.spyOn(process, "getuid").mockReturnValue(1000);
});
afterEach(async () => {
  vi.restoreAllMocks();
  launchError.message = "launch captured";
  (await import("../src/chrome-launch.js")).useServedIdentities(undefined);
  sb.cleanup();
});

const last = () => {
  const launch = launches.at(-1);
  expect(launch?.viaHelper).toBe(true);
  return launch?.options;
};
/** A config file for the agent's browser. */
function agentConfig(config: object, name = "agent-config.json"): string {
  return sb.write(name, JSON.stringify(config));
}
const optOut = () => agentConfig({ browser: { launchOptions: { chromiumSandbox: false } } });
/** Registers servers in an agent's config file (Cursor's), the way `turno-browser setup` does. */
function register(servers: Record<string, { command?: string; args: string[]; env?: Record<string, string> }>) {
  sb.write(
    ".cursor/mcp.json",
    JSON.stringify({
      mcpServers: Object.fromEntries(
        Object.entries(servers).map(([name, e]) => [name, { command: "turno-browser-mcp", ...e }]),
      ),
    }),
  );
}
const DOCTOR = {
  chrome: () => ({ path: "/opt/google/chrome/chrome", version: "157.0.0.0" }),
  otherBrowsers: () => [],
  memory: async () => "normal" as const,
  fontFamilies: () => [],
};
/** The value login and the three session commands start the identity's Chrome with. */
async function identityLaunches(id: string, env = sb.env): Promise<unknown[]> {
  launches.length = 0;
  await expect(loginIdentity(id, { env })).rejects.toThrow("launch captured");
  for (const holder of ["export", "import", "clear-site"] as const)
    await expect(withProfile(id, env, holder, async () => {})).rejects.toThrow("launch captured");
  return launches.map((l) => {
    expect(l.viaHelper).toBe(true);
    return l.options.chromiumSandbox;
  });
}
const CFT = {
  id: "chrome-for-testing" as const,
  label: "Chrome for Testing",
  path: "/opt/cft/chrome",
  version: "157.0.0.0",
};

/** A browser executable that reports a version, the way `readVersion` reads one on each system. */
function fakeChrome(): string {
  const dir = join(sb.home, "fake-chrome", "bin");
  mkdirSync(join(dir, "157.0.7000.1"), { recursive: true });
  const exe = join(dir, "chrome");
  writeFileSync(exe, "#!/bin/sh\necho 'Google Chrome 157.0.7000.1'\n");
  chmodSync(exe, 0o755);
  return exe;
}

describe("every Chrome turno starts", () => {
  it("turno-browser login", async () => {
    addIdentity("work", sb.env);
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("launch captured");
    expect(last()?.chromiumSandbox).toBe(true);
  });

  it.each(["export", "import", "clear-site"] as const)("session %s", async (holder) => {
    addIdentity("work", sb.env);
    await expect(withProfile("work", sb.env, holder, async () => {})).rejects.toThrow("launch captured");
    expect(last()?.chromiumSandbox).toBe(true);
  });

  it("doctor's smoke launch", async () => {
    const { checks } = await runDoctor({
      env: sb.env,
      chrome: () => ({ path: "/opt/google/chrome/chrome", version: "157.0.0.0" }),
      otherBrowsers: () => [],
      memory: async () => "normal",
      fontFamilies: () => [],
    });
    expect(checks.find((c) => c.text.startsWith("smoke launch"))?.text).toMatch(/launch captured/);
    expect(last()?.chromiumSandbox).toBe(true);
  });

  it("doctor's smoke launch of Chrome for Testing, the one browser started as on Linux upstream", async () => {
    await runDoctor({
      env: sb.env,
      chrome: () => undefined,
      otherBrowsers: () => [CFT],
      memory: async () => "normal",
      fontFamilies: () => [],
    });
    expect(last()?.chromiumSandbox).toBe(process.platform !== "linux");
  });

  it("the client hints read after login", async () => {
    const config = { browser: { launchOptions: { executablePath: fakeChrome() } } } as unknown as api.McpConfig;
    expect(await readChromeMetadata(config, sb.env)).toBe(false);
    expect(last()?.chromiumSandbox).toBe(true);
  });

  it("the client hints read for the agent's browser keep the setting of its config", async () => {
    const config = {
      browser: { launchOptions: { executablePath: fakeChrome(), chromiumSandbox: false } },
    } as unknown as api.McpConfig;
    expect(await readChromeMetadata(config, sb.env)).toBe(false);
    expect(last()?.chromiumSandbox).toBe(false);
  });

  it("the client hints read after login for Chrome for Testing", async () => {
    const { chromeLaunchOptions } = await import("../src/chrome-launch.js");
    const launchOptions = await chromeLaunchOptions(
      { executablePath: fakeChrome() },
      { browser: "chrome-for-testing", env: sb.env, platform: "linux" },
    );
    const config = { browser: { launchOptions } } as unknown as api.McpConfig;
    expect(await readChromeMetadata(config, sb.env)).toBe(false);
    expect(last()?.chromiumSandbox).toBe(false);
  });

  it("the bench", async () => {
    const report = await runBench({ env: sb.env, engines: ["chrome-headless"], detectors: false });
    expect(report.engines[0]).toMatchObject({ engine: "chrome-headless", status: "error" });
    expect(last()?.chromiumSandbox).toBe(true);
  });

  it("the agent's browser, from its config", async () => {
    let stack = "";
    const persistent = vi.spyOn(api.playwright().chromium, "launchPersistentContext").mockImplementation(async () => {
      stack = new Error().stack ?? "";
      throw new Error("launch captured");
    });
    const config: api.McpConfig = {
      server: {},
      browser: {
        browserName: "chromium",
        userDataDir: join(sb.home, "profile"),
        launchOptions: { channel: "chrome", chromiumSandbox: true },
      },
    };
    await expect(
      createEngine(config).launch({
        config,
        clientInfo: { cwd: sb.home, clientName: "test" },
        cliOptions: {},
        title: "test",
      }),
    ).rejects.toThrow("launch captured");
    expect(persistent.mock.lastCall?.[1]?.chromiumSandbox).toBe(true);
    expect(stack).toMatch(VIA_HELPER);
  });
});

describe("with the agent's browser opted out", () => {
  const opted = {
    "in the config file of the caller's environment": () => {
      Object.assign(sb.env, { PLAYWRIGHT_MCP_CONFIG: optOut() });
    },
    "in the arguments of the identity's registration": () =>
      register({ "browser-work": { args: ["--identity", "work", "--config", optOut()] } }),
    "in the environment of the identity's registration": () =>
      register({ "browser-work": { args: ["--identity", "work"], env: { PLAYWRIGHT_MCP_CONFIG: optOut() } } }),
    "in a registration through npx, named by its server": () =>
      register({ "browser-work": { command: "npx", args: ["-y", "turno-browser-mcp", "--config", optOut()] } }),
    "in a background registration": () =>
      register({ "browser-work": { args: ["--identity", "work", "--background", "--config", optOut()] } }),
    "by the last background server": () => {
      const file = backgroundOptionsPath("work", sb.env);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{"chromiumSandbox":false}\n');
    },
  };
  it.each(Object.entries(opted))("%s, login and the session commands follow it", async (_, optIn) => {
    addIdentity("work", sb.env);
    optIn();
    expect(await identityLaunches("work")).toEqual([false, false, false, false]);
  });

  it("in the caller's environment, doctor and the bench follow it too", async () => {
    Object.assign(sb.env, { PLAYWRIGHT_MCP_CONFIG: optOut() });
    await runDoctor({ env: sb.env, ...DOCTOR });
    expect(last()?.chromiumSandbox).toBe(false);
    await runBench({ env: sb.env, engines: ["chrome-headless"], detectors: false });
    expect(last()?.chromiumSandbox).toBe(false);
  });

  it("for another identity, or for another browser, this identity's Chrome keeps the default", async () => {
    addIdentity("work", sb.env);
    addIdentity("other", sb.env);
    register({
      "browser-other": { args: ["--identity", "other", "--config", optOut()] },
      "browser-work": { args: ["--identity", "work", "--browser", "firefox"] },
    });
    expect(await identityLaunches("work")).toEqual([true, true, true, true]);
    expect(await identityLaunches("other")).toEqual([false, false, false, false]);
  });

  it("registrations with turno's own flags, or started through npx, keep the default", async () => {
    addIdentity("work", sb.env);
    addIdentity("via-npx", sb.env);
    register({
      "browser-work": {
        args: ["--identity", "work", "--background", "--background-idle", "5m", "--allow-http-identity"],
      },
      "browser-via-npx": { command: "npx", args: ["-y", "turno-browser-mcp", "--identity", "via-npx"] },
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await identityLaunches("work")).toEqual([true, true, true, true]);
    expect(await identityLaunches("via-npx")).toEqual([true, true, true, true]);
    expect(stderr.mock.calls.filter(([t]) => String(t).includes("could not be read"))).toEqual([]);
  });

  it.each([
    { command: "npx", prefix: ["-y", "turno-browser-mcp"] },
    { command: "npx", prefix: ["--yes", "turno-browser-mcp@latest"] },
    { command: "npx", prefix: ["--yes", "--package", "turno-browser-mcp@latest", "turno-browser-mcp"] },
    { command: "npx", prefix: ["--yes", "--package=turno-browser", "turno-browser-mcp"] },
    { command: "pnpm", prefix: ["dlx", "turno-browser-mcp"] },
    { command: "bunx", prefix: ["turno-browser-mcp"] },
    { command: "/opt/tools/turno-browser-mcp", prefix: [] },
    { command: "/opt/tools/turno-browser", prefix: ["mcp"] },
  ])("reads the server options for $command $prefix", async ({ command, prefix }) => {
    addIdentity("work", sb.env);
    register({
      "browser-work": {
        command,
        args: [...prefix, "--identity", "work", "--nearest=on", "--config", optOut()],
      },
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await identityLaunches("work")).toEqual([false, false, false, false]);
    expect(stderr.mock.calls.filter(([t]) => String(t).includes("could not be read"))).toEqual([]);
  });

  it("reads an explicit off flag after the package runner's options", async () => {
    addIdentity("work", sb.env);
    register({
      "browser-work": {
        command: "npx",
        args: ["--yes", "turno-browser-mcp", "--identity", "work", "--no-sandbox"],
      },
    });
    expect(await identityLaunches("work")).toEqual([false, false, false, false]);
  });

  it("registrations with the server's own on/off options keep the default", async () => {
    addIdentity("work", sb.env);
    addIdentity("eq", sb.env);
    addIdentity("waits", sb.env);
    addIdentity("poll", sb.env);
    addIdentity("strict", sb.env);
    addIdentity("loose", sb.env);
    addIdentity("bare", sb.env);
    addIdentity("covered", sb.env);
    register({
      "browser-work": { args: ["--identity", "work", "--nearest", "on"] },
      "browser-eq": { args: ["--identity", "eq", "--nearest=off", "--headless"] },
      "browser-waits": { args: ["--identity", "waits", "--change-waits", "on"] },
      "browser-poll": { args: ["--identity", "poll", "--change-waits=off", "--headless"] },
      "browser-strict": { args: ["--identity", "strict", "--strict-captures", "on"] },
      "browser-loose": { args: ["--identity", "loose", "--strict-captures=off", "--headless"] },
      "browser-bare": { args: ["--identity", "bare", "--capture-cover", "off"] },
      "browser-covered": { args: ["--identity", "covered", "--capture-cover=on", "--headless"] },
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await identityLaunches("work")).toEqual([true, true, true, true]);
    expect(await identityLaunches("eq")).toEqual([true, true, true, true]);
    expect(await identityLaunches("waits")).toEqual([true, true, true, true]);
    expect(await identityLaunches("poll")).toEqual([true, true, true, true]);
    expect(await identityLaunches("strict")).toEqual([true, true, true, true]);
    expect(await identityLaunches("loose")).toEqual([true, true, true, true]);
    expect(await identityLaunches("bare")).toEqual([true, true, true, true]);
    expect(await identityLaunches("covered")).toEqual([true, true, true, true]);
    expect(stderr.mock.calls.filter(([t]) => String(t).includes("could not be read"))).toEqual([]);
  });

  it("drops each driver patch's setting from a registration's flags, in both spellings", async () => {
    const { playwrightFlags } = await import("../src/argv.js");
    const { DRIVER_PATCH_SETTINGS } = await import("../src/driver-patches/settings.js");
    for (const setting of DRIVER_PATCH_SETTINGS) {
      expect(playwrightFlags(["--identity", "work", setting, "on", "--headless"])).toEqual([
        "--headless",
        "--browser",
        "chrome",
      ]);
      expect(playwrightFlags([`${setting}=off`, "--headless"])).toEqual(["--headless", "--browser", "chrome"]);
    }
  });

  it("a bridge to the background server counts only through what that server ran with", async () => {
    addIdentity("work", sb.env);
    register({ "browser-work": { args: ["--connect", "work", "--headless"] } });
    expect(await identityLaunches("work")).toEqual([true, true, true, true]);
  });
});

describe("with the agent's browser opted out in mcp.toml", () => {
  const served = (identity: string, args: string[], env?: Record<string, string>): ServedIdentity => ({
    name: `browser-${identity}`,
    identity,
    exclusive: false,
    scope: "shared",
    args: ["--identity", identity, ...args],
    ...(env ? { env } : {}),
  });

  it("in its block's arguments or environment, login and the session commands follow it", async () => {
    const { useServedIdentities } = await import("../src/chrome-launch.js");
    addIdentity("work", sb.env);
    addIdentity("home", sb.env);
    addIdentity("other", sb.env);
    useServedIdentities(() => [
      served("work", ["--config", optOut()]),
      served("home", [], { PLAYWRIGHT_MCP_CONFIG: optOut() }),
    ]);
    expect(await identityLaunches("work")).toEqual([false, false, false, false]);
    expect(await identityLaunches("home")).toEqual([false, false, false, false]);
    expect(await identityLaunches("other")).toEqual([true, true, true, true]);
  });

  it("a package runner in mcp.toml preserves the server's choices", async () => {
    const { useServedIdentities } = await import("../src/chrome-launch.js");
    addIdentity("work", sb.env);
    useServedIdentities(() => [
      {
        ...served("work", []),
        command: "npx",
        args: ["--yes", "turno-browser-mcp", "--identity", "work", "--config", optOut()],
      },
    ]);
    expect(await identityLaunches("work")).toEqual([false, false, false, false]);
  });

  it("a host whose reader throws keeps the default options, said once per command, and stops no launch", async () => {
    const { useServedIdentities } = await import("../src/chrome-launch.js");
    addIdentity("work", sb.env);
    useServedIdentities(() => {
      throw new Error("mcp.toml: mk9c2e1 is not valid");
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await identityLaunches("work")).toEqual([true, true, true, true]);
    const printed = stderr.mock.calls.map(([t]) => String(t));
    expect(printed.filter((t) => t.includes("could not be read"))).toHaveLength(4);
    expect(printed.join("")).toContain("the host's servers (mcp.toml)");
    expect(printed.join("")).toContain("Chrome starts with its default launch options");
    expect(printed.join("")).not.toContain("mk9c2e1");
  });

  it("the commands read the host's servers", async () => {
    const { browserCli } = await import("../src/cli/commands.js");
    const { api: functions } = await import("../src/api.js");
    addIdentity("work", sb.env);
    const host = { ...standaloneHost(), servers: () => [served("work", ["--config", optOut()])] };
    browserCli(host, { api: functions } as never);
    expect(await identityLaunches("work")).toEqual([false, false, false, false]);
  });
});

describe("when Chrome finds no usable sandbox", () => {
  it("the error names the opt-out the agent's browser takes, in one more line", async () => {
    addIdentity("work", sb.env);
    launchError.message =
      "browserType.launchPersistentContext: Target page, context or browser has been closed\nNo usable sandbox!";
    const err = await loginIdentity("work", { env: sb.env }).catch((e: Error) => e);
    const lines = String((err as Error).message).split("\n");
    expect(lines.slice(0, 2)).toEqual(launchError.message.split("\n"));
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("--no-sandbox");
    expect(lines[2]).toContain("chromiumSandbox");
  });

  it("other launch errors are left as they are", async () => {
    addIdentity("work", sb.env);
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow(/^launch captured$/);
  });
});

describe("Linux as root", () => {
  it("starts every Chrome as the agent's browser does there, and only on Linux", async () => {
    if (!process.getuid) return;
    vi.spyOn(process, "getuid").mockReturnValue(0);
    const { chromeLaunchOptions } = await import("../src/chrome-launch.js");
    expect((await chromeLaunchOptions({}, { browser: "chrome", env: sb.env, platform: "linux" })).chromiumSandbox).toBe(
      false,
    );
    expect(
      (await chromeLaunchOptions({}, { browser: "chrome", env: sb.env, platform: "darwin" })).chromiumSandbox,
    ).toBe(true);
  });
});

describe("a config the agent's browser cannot resolve", () => {
  const broken = {
    "malformed JSON": () => sb.write("malformed.json", "{ no"),
    "a file that is gone": () => join(sb.home, "gone.json"),
    "a relative path": () => "relative.json",
    "an init script that is gone": () => agentConfig({ browser: { initScript: [join(sb.home, "gone.js")] } }),
    "a profile in isolated mode": () => agentConfig({ browser: { isolated: true, userDataDir: sb.home } }),
  };
  it.each(Object.entries(broken))("(%s) keeps the default options, and says so once on stderr", async (_, file) => {
    addIdentity("work", sb.env);
    Object.assign(sb.env, { PLAYWRIGHT_MCP_CONFIG: file() });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("launch captured");
    expect(last()?.chromiumSandbox).toBe(true);
    const lines = stderr.mock.calls.map(([text]) => String(text)).filter((t) => t.includes("could not be read"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(sb.env.PLAYWRIGHT_MCP_CONFIG);
    expect(lines[0]).toContain("Chrome starts with its default launch options");
  });

  it.each([
    ["cut short", '{"chromiumSandbox":fal'],
    ["with the value on", '{"chromiumSandbox":true}\n'],
  ])("a last background server's options file %s keeps the default options", async (name, text) => {
    addIdentity("work", sb.env);
    const file = backgroundOptionsPath("work", sb.env);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("launch captured");
    expect(last()?.chromiumSandbox).toBe(true);
    const lines = stderr.mock.calls.map(([t]) => String(t)).filter((t) => t.includes("could not be read"));
    expect(lines).toHaveLength(name === "cut short" ? 1 : 0);
  });

  it("never repeats the config's text: a value the parser quotes stays out of stderr and doctor", async () => {
    const MARKER = "mk7f3a9";
    const file = sb.write(
      "agent-config.json",
      `{ "browser": { "launchOptions": { "proxy": { "server": "http://proxy:3128", "password": ${MARKER} } } } }`,
    );
    expect(() => JSON.parse(readFileSync(file, "utf8"))).toThrow(MARKER);
    addIdentity("work", sb.env);
    Object.assign(sb.env, { PLAYWRIGHT_MCP_CONFIG: file });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("launch captured");
    const printed = stderr.mock.calls.map(([t]) => String(t)).join("");
    expect(printed).toContain(`${file}: it cannot be read as JSON`);
    const { checks } = await runDoctor({ env: sb.env, ...DOCTOR });
    const doctorText = JSON.stringify(checks);
    expect(doctorText).toContain("it cannot be read as JSON");
    expect(`${printed}${doctorText}`).not.toContain(MARKER);
  });

  it("an agent's config file that cannot be read keeps the default options, said once per command without its text", async () => {
    const MARKER = "mk51d0e";
    addIdentity("work", sb.env);
    const file = sb.write(
      ".cursor/mcp.json",
      `{ "mcpServers": { "browser-work": { "env": { "TOKEN": ${MARKER} } } } }`,
    );
    expect(() => JSON.parse(readFileSync(file, "utf8"))).toThrow(MARKER);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await identityLaunches("work")).toEqual([true, true, true, true]);
    const lines = stderr.mock.calls.map(([t]) => String(t)).filter((t) => t.includes("could not be read"));
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).toContain(`${file}: it cannot be read`);
    expect(stderr.mock.calls.map(([t]) => String(t)).join("")).not.toContain(MARKER);
  });

  it("an unknown registration option keeps the defaults", async () => {
    addIdentity("work", sb.env);
    register({ "browser-work": { args: ["--identity", "work", "--no-such-option"] } });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await identityLaunches("work")).toEqual([true, true, true, true]);
    const lines = stderr.mock.calls.map(([t]) => String(t)).filter((t) => t.includes("could not be read"));
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).toContain(join(sb.home, ".cursor", "mcp.json"));
    await runDoctor({ env: sb.env, ...DOCTOR });
    expect(last()?.chromiumSandbox).toBe(true);
  });

  it("still reads an explicit choice from a readable source", async () => {
    const { useServedIdentities } = await import("../src/chrome-launch.js");
    addIdentity("work", sb.env);
    const file = sb.write(".cursor/mcp.json", "{ not JSON");
    useServedIdentities(() => [
      {
        name: "browser-work",
        identity: "work",
        exclusive: false,
        scope: "shared",
        args: ["--identity", "work", "--config", optOut()],
      },
    ]);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await identityLaunches("work")).toEqual([false, false, false, false]);
    const lines = stderr.mock.calls.map(([t]) => String(t)).filter((t) => t.includes("could not be read"));
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).toContain(file);
  });

  it("doctor reports as a config problem, not a failed launch", async () => {
    Object.assign(sb.env, { PLAYWRIGHT_MCP_CONFIG: join(sb.home, "gone.json") });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { checks } = await runDoctor({ env: sb.env, ...DOCTOR });
    expect(checks.find((c) => c.text.includes("could not be read"))).toMatchObject({
      area: "chrome",
      level: "warn",
      text: expect.stringContaining(
        `${join(sb.home, "gone.json")}: a file it names is not there. Chrome starts with its default launch options`,
      ),
    });
    expect(stderr.mock.calls.some(([t]) => String(t).includes("could not be read"))).toBe(false);
    expect(last()?.chromiumSandbox).toBe(true);
  });
});

describe("the launch options", () => {
  const options = async (browser: string | undefined, platform: NodeJS.Platform, env = sb.env) => {
    const { chromeLaunchOptions } = await import("../src/chrome-launch.js");
    return (await chromeLaunchOptions({}, { browser, env, platform })).chromiumSandbox;
  };

  it("differ only for Chrome for Testing on Linux", async () => {
    const { chromeLaunchOptions } = await import("../src/chrome-launch.js");
    expect(
      await chromeLaunchOptions({ headless: true }, { browser: "chrome-for-testing", env: sb.env, platform: "linux" }),
    ).toEqual({ headless: true, chromiumSandbox: false });
    for (const platform of ["darwin", "win32"] as const)
      expect(await options("chrome-for-testing", platform)).toBe(true);
    for (const browser of [undefined, "chrome", "chromium", "brave", "edge", "/opt/thorium/thorium"])
      for (const platform of ["linux", "darwin", "win32"] as const) expect(await options(browser, platform)).toBe(true);
  });

  it("follow the agent's browser where its config turns the value off", async () => {
    const env = { ...sb.env, PLAYWRIGHT_MCP_CONFIG: optOut() };
    for (const platform of ["linux", "darwin", "win32"] as const)
      expect(await options("chrome", platform, env)).toBe(false);
  });

  it("resolve the agent's browser as Chrome, as its server does, where its config names none", async () => {
    const env = {
      ...sb.env,
      PLAYWRIGHT_MCP_CONFIG: agentConfig({
        browser: { browserName: "chromium", launchOptions: { channel: "chromium" } },
      }),
    };
    expect(await options("chrome", "linux", env)).toBe(true);
  });

  it("are read without running the server's own action", async () => {
    const { chromeLaunchOptions } = await import("../src/chrome-launch.js");
    register({ "browser-work": { args: ["--identity", "work", "--headless"] } });
    const before = ["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s));
    await chromeLaunchOptions({}, { id: "work", browser: "chrome", env: sb.env, platform: "linux" });
    expect(["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s))).toEqual(before);
  });

  it("are set by the helper, not the caller", async () => {
    const { chromeLaunchOptions } = await import("../src/chrome-launch.js");
    expect(
      (await chromeLaunchOptions({ chromiumSandbox: false }, { browser: "chrome", env: sb.env, platform: "linux" }))
        .chromiumSandbox,
    ).toBe(true);
  });

  it("for the agent's browser, are its config's, with the default for Chromium when it has none", async () => {
    const { launchConfigured } = await import("../src/chrome-launch.js");
    const seen: Record<string, unknown>[] = [];
    const type = {
      launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
        seen.push(options);
        throw new Error("launch captured");
      },
    };
    for (const [name, options] of [
      ["chromium", {}],
      ["chromium", { chromiumSandbox: false }],
      ["firefox", {}],
    ] as const)
      await expect(launchConfigured(name, "dir", type, options)).rejects.toThrow("launch captured");
    expect(seen).toEqual([{ chromiumSandbox: true }, { chromiumSandbox: false }, {}]);
  });
});

describe("launch calls in src", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const HELPER = "chrome-launch.ts";
  // A call on a browser type: `chromium.launch(`, `firefox.launchPersistentContext(`,
  // `playwright()[name].launchPersistentContext(`. An engine's own `launch` is not one.
  const CALL =
    /(?:\b(?:chromium|firefox|webkit)\s*\??\.\s*launch(?:PersistentContext|Server)?|\.\s*launch(?:PersistentContext|Server))\s*\(/g;

  function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
    );
  }

  // Where a browser type is obtained: an import of Playwright (whole statements, over several lines
  // too, re-exports and subpaths included), upstream's `playwright()`, a launched browser's
  // `browserType()`, or the bench's own loader. Each other file says why it may hold one.
  const STATIC =
    /^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+["'](?:patchright-core|playwright-core|playwright)(?:\/[^"']*)?["']/gms;
  const OBTAIN =
    /\bimport\(\s*["'](?:patchright-core|playwright-core|playwright)(?:\/[^"']*)?["']\s*\)|\bplaywright\(\)|\brequire\(\s*["'](?:patchright-core|playwright-core|playwright)(?:\/[^"']*)?["']\s*\)|\bimportResolved\(\s*["'](?:patchright-core|playwright-core)|\bbrowserType\(\)(?!\.name\(\))|\bcreateRequire\([^)]*\)\s*\(/;
  const MAY_OBTAIN: Record<string, (line: string) => boolean> = {
    [HELPER]: () => true,
    // Loads the library and defines playwright(), line for line.
    "upstream.ts": (line) =>
      [
        'require("patchright-core");',
        'core: require("patchright-core/lib/coreBundle") as CoreBundle,',
        'utils: require("patchright-core/lib/utilsBundle") as UtilsBundle,',
        'version: (require("patchright-core/package.json") as PackageJson).version,',
        'export function playwright(): Record<McpConfig["browser"]["browserName"], typeof import("patchright-core").chromium> {',
        'return require("patchright-core") as Record<',
        'typeof import("patchright-core").chromium',
      ].includes(line.trim()),
    // Reads where the browsers are installed.
    "browsers.ts": (line) =>
      line.trim() === 'const { registry } = (require("patchright-core/lib/coreBundle") as CoreRegistry).registry;',
    // Loads Playwright's image codecs (pngjs, jpeg-js) to paint screenshot covers, no browser type.
    "capture-mask.ts": (line) =>
      line.trim() === 'codecs ??= createRequire(import.meta.url)("patchright-core/lib/utilsBundle") as Codecs;',
    // Attach to the person's Chrome, or to Lightpanda.
    "engine-attach.ts": (line) => /connectOverCDP/.test(line),
    "engine-lightpanda.ts": (line) => /connectOverCDP/.test(line),
    // Benches stock playwright-core too, through launchChromeWith.
    "bench.ts": (line) =>
      /^\s*return persistentChrome\(chromiumOf\(await importResolved\("(?:patchright|playwright)-core"\)\), (?:true|false), env\);$/.test(
        line,
      ),
  };
  const BARE = /\blaunch(?:PersistentContext|Server)\b/;

  const scan = (match: (line: string, rel: string) => boolean) =>
    files(src).flatMap((file) => {
      const rel = relative(src, file);
      return readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) => (match(line, rel) ? [`${rel}:${i + 1}: ${line.trim()}`] : []));
    });
  /** The lines where an import statement of Playwright starts, outside the helper. */
  const staticImports = (text: string, rel: string) =>
    rel === HELPER
      ? []
      : [...text.matchAll(STATIC)].map((m) => `${rel}:${text.slice(0, m.index).split("\n").length}: ${m[0].trim()}`);

  it("obtain a browser type only where a launch goes through the helper", () => {
    expect(scan((line, rel) => OBTAIN.test(line) && !MAY_OBTAIN[rel]?.(line))).toEqual([]);
    expect(files(src).flatMap((file) => staticImports(readFileSync(file, "utf8"), relative(src, file)))).toEqual([]);
  });

  it("find each way of obtaining one", () => {
    for (const text of [
      'import {\n  chromium,\n} from "patchright-core";',
      'export { chromium } from "playwright-core";',
      'import * as pw from "patchright-core/lib/coreBundle";',
    ])
      expect(staticImports(text, "x.ts"), text).toHaveLength(1);
    expect(staticImports('import type { Browser } from "patchright-core";', "x.ts")).toEqual([]);
    for (const line of [
      'const { chromium } = await import("patchright-core");',
      "ctx.browser()?.browserType().launch({})",
      'const pw = require("playwright-core");',
      "const types = playwright();",
      'const c = createRequire(import.meta.url)("patchright-core").chromium;',
    ])
      expect(OBTAIN.test(line), line).toBe(true);
    expect(OBTAIN.test('browser.browserType().name() === "chromium"')).toBe(false);
    expect(MAY_OBTAIN["upstream.ts"]?.('export const types = () => require("patchright-core");')).toBe(false);
    expect(MAY_OBTAIN["bench.ts"]?.('  const c = chromiumOf(await importResolved("playwright-core"));')).toBe(false);
    expect(
      MAY_OBTAIN["capture-mask.ts"]?.('const c = createRequire(import.meta.url)("patchright-core").chromium;'),
    ).toBe(false);
  });

  it("name launchPersistentContext and launchServer only in the helper", () => {
    expect(scan((line, rel) => BARE.test(line) && rel !== HELPER)).toEqual([]);
  });

  it("go through the shared helper only", () => {
    const outside = files(src).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) => (line.match(CALL) ? [`${relative(src, file)}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(outside.filter((hit) => !hit.startsWith(`${HELPER}:`))).toEqual([]);
    expect(outside.some((hit) => hit.startsWith(`${HELPER}:`))).toBe(true);
  });

  it("are found by the scan", () => {
    for (const call of [
      "chromium.launch({",
      "await chromium.launchPersistentContext(dir, {",
      "firefox.launchPersistentContext(dir, {})",
      "playwright()[name].launchPersistentContext(dir, options)",
      "chromium.launchServer({})",
    ])
      expect(call.match(CALL), call).not.toBeNull();
    for (const call of ["engine.launch(request)", "launchPersistentContext(dir: string): Promise<C>;"])
      expect(call.match(CALL), call).toBeNull();
  });
});
