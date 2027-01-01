import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { standaloneHost } from "../../src/cli/context.js";
import type { ServedIdentity } from "../../src/doctor.js";
import { writeSessionCookieNote } from "../../src/session-cookies.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

/** keepSessionCookies on the command line: set writes it, show and status report what it changes. */

let sb: Sandbox;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  api = await real();
});
afterEach(() => sb.cleanup());

async function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = sb.env, servers?: ServedIdentity[]) {
  const io = fakeIo(env);
  const host = servers ? { ...standaloneHost(), servers: () => servers } : standaloneHost();
  expect(await cli(api, {}, host).run(cmd, args, io)).toBe(0);
  return io.lines.join("\n");
}

const NO_EFFECT =
  'keepSessionCookies has no effect with engine "webkit": WebKit does not keep session cookies across restarts, so the setting changes nothing there';
const KEPT = "kept when Chrome closes";
/** The warning lines `set` prints, apart from the "session cookies" row of the show it prints too. */
const setWarnings = (out: string) =>
  out.split("\n").filter((l) => l.includes(NO_EFFECT) && !/^\s*session cookies +/.test(l));
/** An mcp.toml server of `identity`, as turno reads it. */
const served = (identity: string, args: string[] = [], env: Record<string, string> = {}): ServedIdentity => ({
  name: `browser-${identity}`,
  identity,
  exclusive: false,
  scope: "user",
  args,
  env,
});

describe("session cookies on the command line", () => {
  it("says when a sign-in ends with Chrome, and that it is kept once the setting is on", async () => {
    api.addIdentity("shop", sb.env);
    await run("set", ["shop", "--health-url", "https://portal.example.com/home", "--health-text", "Sign out"]);
    expect(await run("show", ["shop"])).not.toContain("session cookies");

    writeSessionCookieNote("shop", sb.env, ["example.com", "cdn.example.net"]);
    const warned = await run("show", ["shop"]);
    expect(warned).toMatch(
      /session cookies +the sign-in on portal\.example\.com uses cookies that end when Chrome closes/,
    );
    expect(warned).toContain("set shop --keep-session-cookies true keeps them");
    const status = JSON.parse(await run("status", ["shop", "--json"]));
    expect(status.identities[0].sessionCookies).toMatchObject({ kept: false, endWithChrome: ["portal.example.com"] });

    await run("set", ["shop", "--keep-session-cookies", "true"]);
    const shown = JSON.parse(await run("show", ["shop", "--json"]));
    expect(shown.settings).toMatchObject({ version: 15, keepSessionCookies: true });
    expect(shown.sessionCookies).toEqual({ kept: true, endWithChrome: [] });
    expect(await run("status", ["shop"])).toMatch(
      /session cookies +kept when Chrome closes \(Chrome's session restore, without the last session's tabs\)\n/,
    );

    await run("set", ["shop", "--keep-session-cookies", ""]);
    expect(JSON.parse(await run("show", ["shop", "--json"])).settings.keepSessionCookies).toBeUndefined();
  });

  it("writes it on a WebKit identity, and says at set that it has no effect there", async () => {
    const noEffect =
      'keepSessionCookies has no effect with engine "webkit": WebKit does not keep session cookies across restarts';
    api.addIdentity("web", sb.env);
    api.addIdentity("chrome", sb.env);
    expect(await run("set", ["chrome", "--keep-session-cookies", "true"])).not.toContain(noEffect);

    expect(await run("set", ["web", "--engine", "webkit"])).not.toContain(noEffect);
    expect(await run("set", ["web", "--keep-session-cookies", "true"])).toContain(noEffect);
    expect(JSON.parse(await run("show", ["web", "--json"])).settings).toMatchObject({
      engine: "webkit",
      keepSessionCookies: true,
    });
    // The other order says it too: the engine changes under a setting already on.
    expect(await run("set", ["chrome", "--engine", "webkit"])).toContain(noEffect);
    // A change of another key does not repeat the warning (the show it prints still says it).
    expect(setWarnings(await run("set", ["web", "--timezone", "UTC"]))).toEqual([]);
  });

  it("show and status say that keepSessionCookies has no effect on a WebKit identity, not that it is kept", async () => {
    api.addIdentity("web", sb.env);
    await run("set", ["web", "--engine", "webkit"]);
    await run("set", ["web", "--keep-session-cookies", "true"]);
    for (const cmd of ["show", "status"]) {
      const out = await run(cmd, ["web"]);
      expect(out).not.toContain(KEPT);
      expect(out).toMatch(/session cookies +keepSessionCookies has no effect with engine "webkit"/);
      expect(out).toContain(NO_EFFECT);
    }
    expect(JSON.parse(await run("show", ["web", "--json"])).sessionCookies).toEqual({ kept: false, endWithChrome: [] });
    expect(JSON.parse(await run("status", ["web", "--json"])).identities[0].sessionCookies).toEqual({
      kept: false,
      endWithChrome: [],
      text: NO_EFFECT,
    });
  });

  it("show, status and set follow the engine a launch picks: TURNO_BROWSER_WEBKIT and a server's --engine", async () => {
    api.addIdentity("shop", sb.env);
    await run("set", ["shop", "--keep-session-cookies", "true"]);
    expect(await run("show", ["shop"])).toContain(KEPT);

    // TURNO_BROWSER_WEBKIT=on picks WebKit for an identity without an engine.
    const webkitEnv = { ...sb.env, TURNO_BROWSER_WEBKIT: "on" };
    for (const cmd of ["show", "status"]) {
      const out = await run(cmd, ["shop"], webkitEnv);
      expect(out).not.toContain(KEPT);
      expect(out).toContain(NO_EFFECT);
    }
    expect(setWarnings(await run("set", ["shop", "--keep-session-cookies", "true"], webkitEnv))).toHaveLength(1);

    // An mcp.toml server with --engine webkit, or TURNO_BROWSER_WEBKIT in its own environment, and
    // --isolated as a WebKit identity needs: nothing is kept there, and the shell's WebKit is refused.
    for (const server of [
      served("shop", ["--engine", "webkit", "--isolated"]),
      served("shop", ["--isolated"], { TURNO_BROWSER_WEBKIT: "on" }),
    ]) {
      for (const cmd of ["show", "status"]) {
        const out = await run(cmd, ["shop"], webkitEnv, [server]);
        expect(out).not.toContain(KEPT);
        expect(out).toContain(NO_EFFECT);
      }
      expect(
        setWarnings(await run("set", ["shop", "--keep-session-cookies", "true"], webkitEnv, [server])),
      ).toHaveLength(1);
      // From the plain shell, `do` starts Chrome next to it: both are said.
      expect(await run("show", ["shop"], sb.env, [server])).toContain(
        `${KEPT} (Chrome's session restore, without the last session's tabs); ${NO_EFFECT}`,
      );
    }
    // One server on Chrome and one on WebKit: both are said.
    const both = [
      served("shop"),
      { ...served("shop", ["--engine", "webkit", "--isolated"]), name: "browser-shop-webkit" },
    ];
    for (const cmd of ["show", "status"]) {
      const out = await run(cmd, ["shop"], webkitEnv, both);
      expect(out).toContain(`${KEPT} (Chrome's session restore, without the last session's tabs); ${NO_EFFECT}`);
    }
    // A server of another identity changes nothing here.
    expect(await run("show", ["shop"], sb.env, [served("other", ["--engine", "webkit"])])).toContain(KEPT);
    expect(setWarnings(await run("set", ["shop", "--keep-session-cookies", "true"]))).toEqual([]);
  });

  it("an mcp.toml server does not take TURNO_BROWSER_WEBKIT from the shell: its Chrome keeps them", async () => {
    api.addIdentity("shop", sb.env);
    await run("set", ["shop", "--keep-session-cookies", "true"]);
    // mcpd starts the server with its own environment, not the shell's.
    const shell = { ...sb.env, TURNO_BROWSER_WEBKIT: "on" };
    const servers = [served("shop")];
    for (const cmd of ["show", "status"]) {
      const out = await run(cmd, ["shop"], shell, servers);
      expect(out).toMatch(
        /session cookies +kept when Chrome closes \(Chrome's session restore, without the last session's tabs\)\n/,
      );
      expect(out).not.toContain(NO_EFFECT);
    }
    expect(JSON.parse(await run("show", ["shop", "--json"], shell, servers)).sessionCookies).toEqual({
      kept: true,
      endWithChrome: [],
    });
    expect(
      JSON.parse(await run("status", ["shop", "--json"], shell, servers)).identities[0].sessionCookies,
    ).toMatchObject({
      kept: true,
      endWithChrome: [],
    });
    expect(setWarnings(await run("set", ["shop", "--keep-session-cookies", "true"], shell, servers))).toEqual([]);
    expect(
      JSON.parse(await run("set", ["shop", "--keep-session-cookies", "true", "--json"], shell, servers)).warnings,
    ).toEqual([]);
  });

  it("a served WebKit identity is still kept by the Chrome that do, background and login start from the shell", async () => {
    api.addIdentity("shop", sb.env);
    await run("set", ["shop", "--keep-session-cookies", "true"]);
    const servers = [served("shop", ["--engine", "webkit", "--isolated"])];
    const both = `${KEPT} (Chrome's session restore, without the last session's tabs); ${NO_EFFECT}`;
    for (const cmd of ["show", "status"]) expect(await run(cmd, ["shop"], sb.env, servers)).toContain(both);
    expect(JSON.parse(await run("show", ["shop", "--json"], sb.env, servers)).sessionCookies).toEqual({
      kept: true,
      endWithChrome: [],
    });
    expect(JSON.parse(await run("status", ["shop", "--json"], sb.env, servers)).identities[0].sessionCookies).toEqual({
      kept: true,
      endWithChrome: [],
      text: both,
    });
  });

  it("set does not warn for a served WebKit start that the server refuses for its profile", async () => {
    api.addIdentity("shop", sb.env);
    await run("set", ["shop", "--keep-session-cookies", "true"]);
    // Without --isolated, or with --user-data-dir, the server refuses to start WebKit on the identity.
    for (const args of [
      ["--engine", "webkit"],
      ["--engine", "webkit", "--isolated", "--user-data-dir", "/tmp/profile"],
    ]) {
      const servers = [served("shop", args)];
      expect(setWarnings(await run("set", ["shop", "--keep-session-cookies", "true"], sb.env, servers))).toEqual([]);
      expect(
        JSON.parse(await run("set", ["shop", "--keep-session-cookies", "true", "--json"], sb.env, servers)).warnings,
      ).toEqual([]);
      expect(await run("show", ["shop"], sb.env, servers)).not.toContain(NO_EFFECT);
    }
  });

  it("a server's attach mode, read mode or Camoufox is not reported as keeping them", async () => {
    api.addIdentity("shop", sb.env);
    await run("set", ["shop", "--keep-session-cookies", "true"]);
    // The shell's WebKit start is refused next to mcp.toml servers: only the server's engine counts.
    const shell = { ...sb.env, TURNO_BROWSER_WEBKIT: "on" };
    for (const [args, line] of [
      [["--attach", "auto"], "keepSessionCookies has no effect in attach mode"],
      [["--engine", "lightpanda"], 'keepSessionCookies has no effect with engine "lightpanda"'],
      [["--engine", "camoufox"], 'keepSessionCookies has no effect with engine "camoufox"'],
    ] as const) {
      const servers = [served("shop", [...args])];
      for (const cmd of ["show", "status"]) {
        const out = await run(cmd, ["shop"], shell, servers);
        expect(out).not.toContain(KEPT);
        expect(out).toContain(`${line}: it applies only to the Chrome turno starts`);
      }
      expect(JSON.parse(await run("show", ["shop", "--json"], shell, servers)).sessionCookies.kept).toBe(false);
    }
  });

  it("set carries the warning in --json and prints it with --dry-run", async () => {
    api.addIdentity("web", sb.env);
    await run("set", ["web", "--engine", "webkit"]);
    const json = JSON.parse(await run("set", ["web", "--keep-session-cookies", "true", "--json"]));
    expect(json.warnings).toEqual([NO_EFFECT]);
    const dry = await run("set", ["web", "--keep-session-cookies", "true", "--dry-run"]);
    expect(dry).toContain("(dry run) would update identity.json");
    expect(setWarnings(dry)).toHaveLength(1);
    api.addIdentity("chrome", sb.env);
    expect(JSON.parse(await run("set", ["chrome", "--keep-session-cookies", "true", "--json"])).warnings).toEqual([]);
    expect(setWarnings(await run("set", ["chrome", "--keep-session-cookies", "true", "--dry-run"]))).toEqual([]);
  });
});
