import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_BROWSER_IDLE_MS,
  buildArgv,
  extractEngine,
  extractIdentity,
  extractProfilePermissions,
  extractTuning,
  extractVerifyFlows,
  parseIdle,
  playwrightFlags,
} from "../src/argv.js";
import { extractBackground } from "../src/background.js";
import { takeGlobals } from "../src/cli/main.js";
import { writeIdentitySettings } from "../src/settings.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const fakeTemp = () => "/tmp/turno-browser-test";

describe("the argument separator", () => {
  it.each([
    ["identity", extractIdentity, ["--identity", "work"]],
    ["tuning", extractTuning, ["--max-tabs=3"]],
    ["engine", extractEngine, ["--engine=lightpanda", "--attach", "devbox"]],
    ["flow verification", extractVerifyFlows, ["--verify-flows=on"]],
    ["profile permissions", extractProfilePermissions, ["--profile-permissions=on"]],
  ] as const)("%s leaves flags after the first separator alone", (_name, extract, flags) => {
    const rest = ["--headless", "--", ...flags, "--", "payload"];
    expect(extract(rest)).toEqual({ rest });
  });

  it("leaves background options after the separator alone", () => {
    const rest = ["--", "--background", "--background-idle=1m"];
    expect(extractBackground(rest, {})).toEqual({ ...extractBackground([], {}), rest });
  });

  it("leaves global CLI options after the separator alone", () => {
    const argv = ["list", "--", "--no-input", "--color=never"];
    expect(takeGlobals(argv)).toEqual({ argv, noInput: false });
  });

  it("uses only options before the separator to build the server arguments", () => {
    const tail = [
      "--",
      "--live",
      "--live-wait=1m",
      "--nearest=off",
      "--change-waits=off",
      "--strict-captures=off",
      "--capture-cover=off",
      "--virtual-display",
      "--allow-http-identity",
      "--browser=edge",
    ];
    const prefix = [
      "--live-wait",
      "2m",
      "--nearest=on",
      "--change-waits=on",
      "--strict-captures=on",
      "--capture-cover=on",
    ];
    const options = { env: sb.env, makeTempDir: fakeTemp };
    const before = buildArgv(["--identity=work", ...prefix], options);
    expect(buildArgv(["--identity=work", ...prefix, ...tail], options)).toEqual({
      ...before,
      args: [...before.args, ...tail],
    });
  });

  it("keeps the private network block enabled by the environment", () => {
    const suffix = ["--", "--block-private=off"];
    const options = { env: { ...sb.env, TURNO_BROWSER_BLOCK_PRIVATE: "on" }, makeTempDir: fakeTemp };
    const built = buildArgv(suffix, options);
    expect(built.blockPrivate).toEqual({ allowLocal: [] });
    expect(built.args).toEqual([...buildArgv([], options).args, ...suffix]);
  });

  it("keeps the private network block enabled by a flag", () => {
    const suffix = ["--", "--block-private", "off"];
    const options = { env: sb.env, makeTempDir: fakeTemp };
    const built = buildArgv(["--block-private", "on", ...suffix], options);
    expect(built.blockPrivate).toEqual({ allowLocal: [] });
    expect(built.args).toEqual([...buildArgv([], options).args, ...suffix]);
  });

  it("takes private network exceptions only before the separator", () => {
    const suffix = ["--", "--allow-local", "desk:8080"];
    const options = { env: sb.env, makeTempDir: fakeTemp };
    const built = buildArgv(["--block-private=on", "--allow-local=laptop:8080", ...suffix], options);
    expect(built.blockPrivate).toEqual({ allowLocal: [{ host: "laptop", port: 8080 }] });
    expect(built.args).toEqual([...buildArgv([], options).args, ...suffix]);
  });

  it("preserves the suffix when reading the upstream options of a registration", () => {
    const tail = [
      "--",
      "--role-prefilter=off",
      "--orphan-guard=off",
      "--block-private=on",
      "--allow-local=desk:8080",
      "--background",
      "--background-idle",
      "1m",
      "--allow-http-identity",
      "--virtual-display",
      "--browser=edge",
    ];
    expect(playwrightFlags(["--headless", ...tail])).toEqual(["--headless", "--browser", "chrome", ...tail]);
    expect(playwrightFlags(["--headless", "--", "--connect=work"])).toEqual([
      "--headless",
      "--browser",
      "chrome",
      "--",
      "--connect=work",
    ]);
  });
});

describe("buildArgv", () => {
  it("selects an ephemeral WebKit context by flag, identity or environment", () => {
    const options = { env: sb.env, makeTempDir: fakeTemp };
    expect(buildArgv([], options).engineFlags).toBeUndefined();
    const flag = buildArgv(["--engine", "webkit"], options);
    expect(flag.engineFlags?.engine).toBe("webkit");
    expect(flag.args).toContain("--isolated");
    expect(flag.userDataDir).toBeUndefined();
    writeIdentitySettings("work", { engine: "webkit" }, sb.env);
    expect(() => buildArgv(["--identity", "work"], options)).toThrow(/WebKit.*persistent profile/);
    const identity = buildArgv(["--identity", "work", "--isolated"], options);
    expect(identity.engineFlags?.engine).toBe("webkit");
    expect(identity.userDataDir).toBeUndefined();
    sb.env.TURNO_BROWSER_WEBKIT = "on";
    expect(buildArgv([], options).engineFlags?.engine).toBe("webkit");
    expect(buildArgv(["--engine", "chrome"], options).engineFlags?.engine).toBe("chrome");
  });

  it.each(["--attach=auto", "--user-data-dir=/tmp/profile", "--live"])(
    "refuses %s before WebKit can launch",
    (flag) => {
      expect(() => buildArgv(["--engine=webkit", flag], { env: sb.env, makeTempDir: fakeTemp })).toThrow(/WebKit/);
    },
  );

  it("adds the chrome channel and a temporary profile without an identity", () => {
    const b = buildArgv([], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.args).toEqual([
      "--browser",
      "chrome",
      "--user-data-dir",
      join("/tmp/turno-browser-test", "profile"),
      "--config",
      join("/tmp/turno-browser-test", "mcp-config.json"),
    ]);
    expect(b.tempDir).toBe("/tmp/turno-browser-test");
    expect(b.identity).toBeUndefined();
  });

  it("returns turno's tuning flags apart and never passes them to upstream", () => {
    const b = buildArgv(["--identity", "client", "--max-tabs", "3", "--headless"], {
      env: sb.env,
      makeTempDir: fakeTemp,
    });
    expect(b.tuning).toEqual({ maxTabs: 3 });
    expect(b.args).not.toContain("--max-tabs");
    expect(b.args).toContain("--headless");
  });

  it("takes --live and --live-wait out for the host, only with an identity", () => {
    const b = buildArgv(["--identity", "client", "--live", "--live-wait=90s", "--headless"], {
      env: sb.env,
      makeTempDir: fakeTemp,
    });
    expect(b.live).toEqual({ live: true, waitMs: 90_000 });
    expect(b.args.some((a) => a.startsWith("--live"))).toBe(false);
    expect(buildArgv(["--identity", "client", "--live-wait", "5s"], { env: sb.env }).live).toEqual({ waitMs: 5_000 });
    expect(() => buildArgv(["--live"], { env: sb.env, makeTempDir: fakeTemp })).toThrow(
      "--live and --live-wait apply only with --identity",
    );
    expect(() => buildArgv(["--identity", "client", "--live-wait", "1s"], { env: sb.env })).toThrow(
      '--live-wait must be a duration from "5s" to "30m", like "2m", not "1s"',
    );
    expect(() => buildArgv(["--identity", "client", "--live=yes"], { env: sb.env })).toThrow("--live takes no value");
  });

  it("takes --nearest out for the host and checks its value", () => {
    const b = buildArgv(["--nearest", "on", "--headless"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.nearest).toBe("on");
    expect(b.args.some((a) => a.startsWith("--nearest") || a === "on")).toBe(false);
    expect(buildArgv(["--nearest=off"], { env: sb.env, makeTempDir: fakeTemp }).nearest).toBe("off");
    expect(buildArgv([], { env: sb.env, makeTempDir: fakeTemp }).nearest).toBeUndefined();
    expect(() => buildArgv(["--nearest", "yes"], { env: sb.env, makeTempDir: fakeTemp })).toThrow(
      '--nearest must be "on" or "off", not "yes"',
    );
  });

  it("takes --change-waits out for the host and checks its value", () => {
    const b = buildArgv(["--change-waits", "on", "--headless"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.changeWaits).toBe("on");
    expect(b.args.some((a) => a.startsWith("--change-waits") || a === "on")).toBe(false);
    expect(buildArgv(["--change-waits=off"], { env: sb.env, makeTempDir: fakeTemp }).changeWaits).toBe("off");
    expect(buildArgv([], { env: sb.env, makeTempDir: fakeTemp }).changeWaits).toBeUndefined();
    expect(() => buildArgv(["--change-waits", "yes"], { env: sb.env, makeTempDir: fakeTemp })).toThrow(
      '--change-waits must be "on" or "off", not "yes"',
    );
  });

  it("takes --capture-cover out for the host and checks its value", () => {
    const b = buildArgv(["--capture-cover", "off", "--headless"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.captureCover).toBe("off");
    expect(b.args.some((a) => a.startsWith("--capture-cover") || a === "off")).toBe(false);
    expect(buildArgv(["--capture-cover=on"], { env: sb.env, makeTempDir: fakeTemp }).captureCover).toBe("on");
    expect(buildArgv([], { env: sb.env, makeTempDir: fakeTemp }).captureCover).toBeUndefined();
    expect(() => buildArgv(["--capture-cover", "no"], { env: sb.env, makeTempDir: fakeTemp })).toThrow(
      '--capture-cover must be "on" or "off", not "no"',
    );
  });

  it("takes --strict-captures out for the host and checks its value", () => {
    const b = buildArgv(["--strict-captures", "on", "--headless"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.strictCaptures).toBe("on");
    expect(b.args.some((a) => a.startsWith("--strict-captures") || a === "on")).toBe(false);
    expect(buildArgv(["--strict-captures=off"], { env: sb.env, makeTempDir: fakeTemp }).strictCaptures).toBe("off");
    expect(buildArgv([], { env: sb.env, makeTempDir: fakeTemp }).strictCaptures).toBeUndefined();
    expect(() => buildArgv(["--strict-captures", "yes"], { env: sb.env, makeTempDir: fakeTemp })).toThrow(
      '--strict-captures must be "on" or "off", not "yes"',
    );
  });

  it("uses the identity dir under the data dir", () => {
    const b = buildArgv(["--identity", "client"], { env: sb.env, makeTempDir: fakeTemp });
    const dir = join(sb.home, ".local", "share", "turno", "browser", "identities", "client");
    const config = join(sb.home, ".local", "state", "turno", "browser", "identities", "client", "mcp-config.json");
    expect(b.args).toEqual(["--browser", "chrome", "--user-data-dir", dir, "--config", config]);
    expect(b.identity).toBe("client");
    expect(b.tempDir).toBeUndefined();
  });

  it("honors XDG_DATA_HOME and the --identity=<id> form", () => {
    const env = { ...sb.env, XDG_DATA_HOME: join(sb.home, "xdg") };
    const b = buildArgv(["--identity=bank"], { env });
    expect(b.userDataDir).toBe(join(sb.home, "xdg", "turno", "browser", "identities", "bank"));
  });

  it("never adds headless, viewport or init-script flags", () => {
    const b = buildArgv(["--identity", "work"], { env: sb.env });
    expect(b.args.join(" ")).not.toMatch(/--headless|--viewport-size|--init-script|--isolated/);
  });

  it("keeps user flags and lets them win over defaults", () => {
    const b = buildArgv(["--browser", "msedge", "--user-data-dir", "/x/profile", "--headless"], {
      env: sb.env,
      makeTempDir: fakeTemp,
    });
    expect(b.args.slice(0, 5)).toEqual(["--browser", "msedge", "--user-data-dir", "/x/profile", "--headless"]);
    expect(b.userDataDir).toBeUndefined();
  });

  it("accepts the --flag=value form as an override", () => {
    const b = buildArgv(["--browser=chrome-beta"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.args.filter((a) => a.startsWith("--browser"))).toEqual(["--browser=chrome-beta"]);
  });

  it("adds nothing browser-related when attaching to an external browser", () => {
    const b = buildArgv(["--cdp-endpoint", "http://127.0.0.1:9222"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.args).toEqual(["--cdp-endpoint", "http://127.0.0.1:9222"]);
  });

  it("keeps --isolated in memory without a profile dir", () => {
    const b = buildArgv(["--isolated"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.args).toEqual([
      "--isolated",
      "--browser",
      "chrome",
      "--config",
      join("/tmp/turno-browser-test", "mcp-config.json"),
    ]);
    expect(b.userDataDir).toBeUndefined();
    expect(b.tempDir).toBe("/tmp/turno-browser-test");
  });

  it("rejects an identity combined with another profile source", () => {
    expect(() => buildArgv(["--identity", "client", "--user-data-dir", "/x"], { env: sb.env })).toThrow(
      /cannot be combined/,
    );
    expect(() => buildArgv(["--identity", "client", "--isolated"], { env: sb.env })).toThrow(/cannot be combined/);
  });

  it("rejects invalid or missing identity values", () => {
    expect(() => extractIdentity(["--identity"])).toThrow(/needs a value/);
    expect(() => extractIdentity(["--identity", "../etc"])).toThrow(/invalid identity/);
    expect(() => extractIdentity(["--identity", "Work"])).toThrow(/invalid identity/);
  });

  it("refuses to serve a signed-in identity over HTTP without an explicit opt-in", () => {
    expect(() => buildArgv(["--identity", "client", "--port", "8931"], { env: sb.env })).toThrow(
      /--allow-http-identity/,
    );
    expect(() => buildArgv(["--identity=client", "--port=8931"], { env: sb.env })).toThrow(/--allow-http-identity/);
    expect(() => buildArgv(["--identity", "client", "--host", "127.0.0.1"], { env: sb.env })).toThrow(
      /--allow-http-identity/,
    );
  });

  it("with --allow-http-identity binds to 127.0.0.1 only and drops the turno flag", () => {
    const b = buildArgv(["--identity", "client", "--port", "8931", "--allow-http-identity"], { env: sb.env });
    expect(b.args).not.toContain("--allow-http-identity");
    expect(b.args.slice(0, 4)).toEqual(["--port", "8931", "--host", "127.0.0.1"]);
    const local = buildArgv(
      ["--identity", "client", "--port", "8931", "--host", "localhost", "--allow-http-identity"],
      { env: sb.env },
    );
    expect(local.args.filter((a) => a === "--host")).toHaveLength(1);
  });

  it("takes --virtual-display as turno's flag, never Playwright's", () => {
    const b = buildArgv(["--identity", "client", "--virtual-display"], { env: sb.env });
    expect(b.virtualDisplay).toBe(true);
    expect(b.args).not.toContain("--virtual-display");
    expect(buildArgv(["--identity", "client"], { env: sb.env }).virtualDisplay).toBeUndefined();
    expect(() => buildArgv(["--virtual-display=on"], { env: sb.env })).toThrow(/--virtual-display takes no value/);
  });

  it("never serves an identity on a public address or with the host check off", () => {
    const opt = ["--identity", "client", "--port", "8931", "--allow-http-identity"];
    expect(() => buildArgv([...opt, "--host", "0.0.0.0"], { env: sb.env })).toThrow(/--host.*loopback/);
    expect(() => buildArgv([...opt, "--host=192.168.1.5"], { env: sb.env })).toThrow(/loopback/);
    expect(() => buildArgv([...opt, "--allowed-hosts", "*"], { env: sb.env })).toThrow(/allowed-hosts/);
  });

  it("names the redundant profile flag in Lightpanda read mode", () => {
    const built = buildArgv(["--engine", "lightpanda", "--isolated"], { env: sb.env, makeTempDir: fakeTemp });
    expect(built.args).not.toContain("--isolated");
    expect(built.warnings).toEqual([expect.stringContaining("--isolated")]);
  });

  it("keeps --port without an identity (temporary profile, nothing signed in)", () => {
    const b = buildArgv(["--port", "8931"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.args.slice(0, 2)).toEqual(["--port", "8931"]);
    expect(() =>
      buildArgv(["--port", "8931", "--allow-http-identity"], { env: sb.env, makeTempDir: fakeTemp }),
    ).toThrow(/only with --identity/);
  });
});

describe("generated Playwright MCP config", () => {
  it("closes the browser after 15 idle minutes by default, headed included", () => {
    const b = buildArgv(["--identity", "client"], { env: sb.env });
    expect(DEFAULT_BROWSER_IDLE_MS).toBe(15 * 60_000);
    expect(b.config).toEqual({
      path: join(sb.home, ".local", "state", "turno", "browser", "identities", "client", "mcp-config.json"),
      data: { timeouts: { idle: DEFAULT_BROWSER_IDLE_MS } },
    });
    expect(b.args.join(" ")).not.toMatch(/--headless|--idle-timeout/);
  });

  it("takes the idle limit from TURNO_BROWSER_IDLE", () => {
    expect(buildArgv(["--identity", "client"], { env: { ...sb.env, TURNO_BROWSER_IDLE: "2s" } }).config?.data).toEqual({
      timeouts: { idle: 2000 },
    });
    expect(buildArgv(["--identity", "client"], { env: { ...sb.env, TURNO_BROWSER_IDLE: "0" } }).config?.data).toEqual({
      timeouts: { idle: 0 },
    });
    expect(() => buildArgv(["--identity", "client"], { env: { ...sb.env, TURNO_BROWSER_IDLE: "soon" } })).toThrow(
      /TURNO_BROWSER_IDLE/,
    );
  });

  it("marks an idle limit the user set, which the low-resource preset keeps", () => {
    expect(buildArgv(["--identity", "client"], { env: sb.env }).tuning?.idleSet).toBeUndefined();
    for (const [args, env] of [
      [[], { TURNO_BROWSER_IDLE: "30m" }],
      [[], { PLAYWRIGHT_MCP_IDLE_TIMEOUT: "60000" }],
      [["--idle-timeout", "60000"], {}],
      [["--config", "/x/pw.json"], {}],
    ] as const) {
      const b = buildArgv(["--identity", "client", ...args], { env: { ...sb.env, ...env } });
      expect(b.tuning?.idleSet).toBe(true);
    }
  });

  it("follows TURNO_STATE_DIR for the identity's config", () => {
    const b = buildArgv(["--identity", "client"], { env: { ...sb.env, TURNO_STATE_DIR: join(sb.home, "st") } });
    expect(b.config?.path).toBe(join(sb.home, "st", "browser", "identities", "client", "mcp-config.json"));
  });

  it("leaves a config of the user's own alone", () => {
    for (const flag of [["--config", "/x/pw.json"], ["--config=/x/pw.json"]]) {
      const b = buildArgv(["--identity", "client", ...flag], { env: sb.env });
      expect(b.config).toBeUndefined();
      expect(b.args.filter((a) => a.startsWith("--config"))).toHaveLength(1);
    }
    const env = buildArgv(["--identity", "client"], { env: { ...sb.env, PLAYWRIGHT_MCP_CONFIG: "/x/pw.json" } });
    expect(env.config).toBeUndefined();
    expect(env.args).not.toContain("--config");
  });

  it("adds no config for a browser it does not launch", () => {
    const b = buildArgv(["--cdp-endpoint", "http://127.0.0.1:9222"], { env: sb.env, makeTempDir: fakeTemp });
    expect(b.config).toBeUndefined();
  });

  it("parses idle durations", () => {
    expect(parseIdle("15m")).toBe(900_000);
    expect(parseIdle("90s")).toBe(90_000);
    expect(parseIdle("1h")).toBe(3_600_000);
    expect(parseIdle("500ms")).toBe(500);
    expect(parseIdle("0")).toBe(0);
    for (const bad of ["", "5", "-1m", "1.5m", "m", "1d"]) expect(() => parseIdle(bad)).toThrow();
  });
});
