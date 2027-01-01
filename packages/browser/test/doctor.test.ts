import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecretStore } from "turno-core/secrets";
import { browserEntries, recordRegistration } from "../src/agent-mcp.js";
import * as setup from "../src/cli/setup.js";
import { backgroundDir } from "../src/background-state.js";
import { type DoctorCheck, chromeVersionFromPlist, runDoctor, runningXDisplays } from "../src/doctor.js";
import { writeHealth } from "../src/health.js";
import type { NativeHelper } from "../src/native.js";
import { VERIFIED_PATCHRIGHT } from "../src/patchright.js";
import { addIdentity, identityDir } from "../src/identities.js";
import { recordChallenge } from "../src/reputation.js";
import { acquireRuntimeLock, runtimeLockPath, stopCommand } from "../src/runtime-lock.js";
import { PACKAGE_JSON, PACKAGE_VERSION } from "../src/runtime-stats.js";
import { identityStateDir } from "../src/ids.js";
import { namesEnv, STANDALONE_NAMES, useNames } from "../src/names.js";
import { identitySettingsPath, systemTimezone, writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultItem } from "../src/vault.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";
import { fakeProgram, pathWith, slashes } from "./helpers/programs.js";

/**
 * `turno browser doctor`: Chrome and its version, the desktop session, a smoke launch on a
 * temporary profile, and per identity its identity.json, who holds it, its session health and
 * recent challenges, each problem with the command that fixes it. Chrome and the smoke launch
 * are injected here; chrome-lifecycle.test.ts runs the real smoke launch.
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const NOW = new Date("2026-11-17T16:00:00.000Z");
const chrome = () => ({
  path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  version: "157.0.8103.79",
});
const smoke = async () => 840;

async function doctor(over: Parameters<typeof runDoctor>[0] = {}) {
  return runDoctor({
    env: sb.env,
    platform: "darwin",
    chrome,
    otherBrowsers: () => [],
    smoke,
    memory: async () => "normal",
    now: NOW,
    fontFamilies: () => FONTS,
    ...over,
  });
}

const FONTS = ["DejaVu Sans", "DejaVu Serif", "Liberation Sans", "Liberation Serif", "Noto Color Emoji"];

const find = (checks: DoctorCheck[], area: string, text: RegExp) =>
  checks.find((c) => c.area === area && text.test(slashes(c.text)));

describe("browser doctor: Chrome and the system", () => {
  it("reports Chrome with its version and a smoke launch on a temporary profile", async () => {
    const { checks } = await doctor();
    expect(find(checks, "system", /^captcha planners: /)).toMatchObject({ area: "system" });
    expect(checks.slice(0, 3)).toEqual([
      {
        area: "chrome",
        level: "ok",
        text: "Google Chrome 157.0.8103.79 at /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      },
      { area: "chrome", level: "ok", text: "smoke launch: Chrome started and closed in 0.8s on a temporary profile" },
      {
        area: "system",
        level: "ok",
        text: "macOS: driving Chrome through its DevTools pipe needs no Accessibility or Screen Recording permission",
      },
    ]);
  });

  it("reports the memory pressure: ok when there is none, a warning with the low-resource preset when it is up", async () => {
    expect(find((await doctor()).checks, "system", /^memory/)).toMatchObject({ level: "ok" });
    for (const level of ["warn", "critical"] as const) {
      const row = find((await doctor({ memory: async () => level })).checks, "system", /memory pressure/);
      expect(row).toMatchObject({ level: "warn", text: expect.stringContaining(`memory pressure is ${level}`) });
      expect(row?.manual).toMatch(/set <id> --resources low$/);
    }
  });

  it("warns when patchright-core is not the version the reputation suite last passed with", async () => {
    const ok = find((await doctor()).checks, "engines", /^patchright-core/);
    expect(ok).toMatchObject({ level: "ok", text: expect.stringContaining(VERIFIED_PATCHRIGHT.version) });
    const other = find((await doctor({ patchrightVersion: () => "1.99.0" })).checks, "engines", /^patchright-core/);
    expect(other).toMatchObject({ level: "warn", text: expect.stringContaining("1.99.0 is not") });
  });

  it("fails without Chrome, and when the smoke launch fails", async () => {
    const { checks } = await doctor({
      chrome: () => undefined,
      smoke: async () => {
        throw new Error("browserType.launchPersistentContext: Chromium distribution 'chrome' is not found\nmore");
      },
    });
    expect(find(checks, "chrome", /not found/)).toMatchObject({
      level: "fail",
      text: "Google Chrome not found, and no other Chromium-based browser (Edge, Brave, Chromium, Chrome for Testing)",
      fix: "turno-browser install-browser",
    });
    // With no browser at all there is nothing to start.
    expect(find(checks, "chrome", /smoke launch/)).toMatchObject({
      level: "info",
      text: "smoke launch skipped: no browser to start",
    });
    const failed = await doctor({
      smoke: async () => {
        throw new Error("browserType.launchPersistentContext: Chromium distribution 'chrome' is not found\nmore");
      },
    });
    expect(find(failed.checks, "chrome", /smoke launch/)).toMatchObject({
      level: "fail",
      text: "smoke launch failed: browserType.launchPersistentContext: Chromium distribution 'chrome' is not found",
    });
  });

  it("skips the smoke launch when asked", async () => {
    let launched = false;
    const { checks } = await doctor({
      launch: false,
      smoke: async () => {
        launched = true;
        return 1;
      },
    });
    expect(launched).toBe(false);
    expect(find(checks, "chrome", /smoke launch/)).toMatchObject({
      level: "info",
      text: "smoke launch skipped (--no-launch)",
    });
  });

  it("warns that a headed Chrome needs the desktop session over SSH, or a display on Linux", async () => {
    const ssh = await doctor({ env: { ...sb.env, SSH_CONNECTION: "10.0.0.2 5000 10.0.0.1 22" } });
    expect(find(ssh.checks, "system", /SSH/)).toMatchObject({ level: "warn" });
    const linux = await doctor({ platform: "linux", xDisplays: () => [] });
    expect(find(linux.checks, "system", /display/)).toMatchObject({
      level: "warn",
      manual: expect.stringMatching(/--headless.*xvfb-run -a.*Xvfb :99.*DISPLAY=:99/),
    });
    const xvfb = await doctor({ platform: "linux", xDisplays: () => [":99", ":100"] });
    expect(find(xvfb.checks, "system", /DISPLAY/)).toMatchObject({
      level: "warn",
      text: "DISPLAY is not set, but an X server is running here on :99",
      manual: expect.stringMatching(/^set DISPLAY=:99 /),
    });
    // Only the sockets this user owns: an X server of another user is not one to point DISPLAY at.
    for (const name of ["X99", "X1", "not-a-display"]) sb.write(`x11/${name}`, "");
    const uid = process.getuid?.() ?? 0;
    expect(runningXDisplays(`${sb.home}/x11`, uid)).toEqual([":1", ":99"]);
    expect(runningXDisplays(`${sb.home}/x11`, uid + 1)).toEqual([]);
    const withDisplay = await doctor({ platform: "linux", env: { ...sb.env, DISPLAY: ":0" } });
    expect(find(withDisplay.checks, "system", /display/)).toMatchObject({ level: "ok" });
  });

  it("on Linux, counts the font families fontconfig lists, and warns with few or no fontconfig", async () => {
    const fonts = async (list: string[] | undefined) =>
      find((await doctor({ platform: "linux", fontFamilies: () => list })).checks, "system", /font/);
    expect(await fonts(FONTS)).toMatchObject({ level: "ok", text: "fonts: 5 families (fc-list)" });
    const few = await fonts(FONTS.slice(0, 2));
    expect(few).toMatchObject({ level: "warn", text: expect.stringMatching(/^2 font families installed, so Chrome/) });
    expect(few?.manual).toMatch(/apt install fontconfig fonts-liberation .*apk add/);
    expect((await fonts(undefined))?.text).toMatch(/^fontconfig \(fc-list\) is not installed/);
    const hung = (await doctor({ platform: "linux", fontFamilies: () => "fc-list did not answer in 10 s" })).checks;
    expect(find(hung, "system", /fonts not counted/)).toMatchObject({
      level: "warn",
      text: expect.stringMatching(/10 s$/),
    });
    expect(find((await doctor()).checks, "system", /font/)).toBeUndefined();
  });

  it("reports the virtual display: Xvfb installed or not, each server's own, and one left running", async () => {
    const env = { ...sb.env, TURNO_BROWSER_VIRTUAL_DISPLAY: "on" };
    const on = await doctor({ platform: "linux", env, xDisplays: () => [], xvfb: () => "/usr/bin/Xvfb" });
    expect(find(on.checks, "system", /display/)).toMatchObject({
      level: "ok",
      text: expect.stringMatching(/each server that is not headless starts its own Xvfb \(\/usr\/bin\/Xvfb\)/),
    });
    const missing = await doctor({ platform: "linux", env, xDisplays: () => [], xvfb: () => undefined });
    expect(find(missing.checks, "system", /Xvfb is not installed/)).toMatchObject({
      level: "fail",
      manual: expect.stringMatching(/apt install xvfb.*TURNO_XVFB_PATH/),
    });
    // auto (the default) starts one where Xvfb is; without Xvfb, or off, the warning says to install it.
    const auto = { ...sb.env, TURNO_BROWSER_VIRTUAL_DISPLAY: "" };
    const found = await doctor({ platform: "linux", env: auto, xDisplays: () => [], xvfb: () => "/usr/bin/Xvfb" });
    expect(find(found.checks, "system", /display/)?.text).toMatch(/is auto: each server that is not headless starts/);
    for (const env of [auto, sb.env]) {
      const off = await doctor({ platform: "linux", env, xDisplays: () => [], xvfb: () => undefined });
      expect(find(off.checks, "system", /no display/)?.manual).toMatch(/install Xvfb .*VIRTUAL_DISPLAY=auto/);
    }
    // The folders of 11 and 12 are this user's; 13's and 14's belong to another user of the
    // machine (no folder of ours): neither is listed, running or left.
    sb.write("tmp/turno-xvfb-a1/auth", "");
    sb.write("tmp/turno-xvfb-b2/auth", "");
    const xvfbCmd = (dir: string) =>
      `/usr/bin/Xvfb -displayfd 3 -auth ${sb.home}/tmp/${dir}/auth -nolisten tcp -screen 0 1920x1080x24`;
    const table = new Map(
      [
        { pid: 1, ppid: 0, command: "/sbin/init" },
        { pid: 10, ppid: 1, command: "node turno-browser-mcp" },
        { pid: 11, ppid: 10, command: xvfbCmd("turno-xvfb-a1") },
        { pid: 12, ppid: 1, command: xvfbCmd("turno-xvfb-b2") },
        { pid: 13, ppid: 1, command: xvfbCmd("turno-xvfb-c3") },
        { pid: 14, ppid: 10, command: xvfbCmd("turno-xvfb-d4") },
      ].map((p) => [p.pid, { ...p, pgid: p.pid }]),
    );
    const owned = await doctor({ platform: "linux", procTable: () => table });
    // Only this user's Xvfbs count, and Windows has no user ids.
    if (process.platform !== "win32")
      expect(find(owned.checks, "system", /^virtual display: Xvfb/)).toMatchObject({
        level: "info",
        text: "virtual display: Xvfb pid 11, each owned by a running server",
      });
    if (process.platform !== "win32")
      expect(find(owned.checks, "system", /^Xvfb pid/)).toMatchObject({
        level: "warn",
        text: "Xvfb pid 12 was left running by a server that is gone",
        auto: true,
      });
  });

  it.skipIf(process.platform === "win32")(
    "reports the one-time code helper, and fails on one it cannot run",
    async () => {
      expect(find((await doctor()).checks, "system", /one-time code helper/)).toBeUndefined();
      sb.write("bin/codes", "#!/bin/sh\necho 123456\n");
      const bin = `${sb.home}/bin/codes`;
      chmodSync(bin, 0o755);
      const ok = await doctor({ env: { ...sb.env, TURNO_BROWSER_CODE_HELPER: `command:${bin}` } });
      expect(find(ok.checks, "system", /one-time code helper/)).toEqual({
        area: "system",
        level: "ok",
        text: `one-time code helper: ${bin}`,
      });
      const bad = await doctor({ env: { ...sb.env, TURNO_BROWSER_CODE_HELPER: "command:codes" } });
      expect(find(bad.checks, "system", /one-time code helper/)).toMatchObject({
        level: "fail",
        text: expect.stringMatching(/^one-time code helper unusable: .*needs the absolute path/),
      });
    },
  );

  it("reports turno-input on Linux: in use, not in use, or refused with the reinstall command", async () => {
    const linux = (native: () => NativeHelper) =>
      doctor({ platform: "linux", native, xDisplays: () => [], xvfb: () => undefined, procTable: () => new Map() });
    const ok = await linux(() => ({
      state: "ok",
      target: "linux-x64",
      path: "/x/bin/turno-input",
      version: "1.2.3",
      sha256: "ab",
    }));
    expect(find(ok.checks, "system", /turno-input/)).toEqual({
      area: "system",
      level: "ok",
      text: "turno-input 1.2.3 (linux-x64): its SHA-256 is the one this release recorded",
    });
    const absent = await linux(() => ({ state: "absent", target: "linux-x64", reason: "x is not installed" }));
    expect(find(absent.checks, "system", /turno-input/)).toEqual({
      area: "system",
      level: "info",
      text: "turno-input not in use: x is not installed",
    });
    const bad = await linux(() => ({ state: "mismatch", target: "linux-arm64", reason: "wrong digest" }));
    expect(find(bad.checks, "system", /turno-input/)).toMatchObject({
      level: "fail",
      text: "turno-input refused: wrong digest",
      fix: expect.stringMatching(/^npm install --global turno-browser@\d/),
      manual: expect.stringContaining("turno-browser-native-linux-arm64"),
    });
    const thrown = await linux(() => {
      throw new Error("boom");
    });
    expect(find(thrown.checks, "system", /turno-input/)).toMatchObject({
      level: "fail",
      text: "turno-input refused: boom",
    });
    // Only Linux has a turno-input package: no row elsewhere.
    expect(
      find((await doctor({ native: () => ({ state: "absent", reason: "-" }) })).checks, "system", /turno-input/),
    ).toBeUndefined();
  });

  it("names the secret store in use, with the folder of the Windows DPAPI files", async () => {
    const mac = await doctor({ secrets: memoryStore([]) });
    expect(find(mac.checks, "system", /^secret store/)).toEqual({
      area: "system",
      level: "ok",
      text: "secret store: macOS Keychain (security)",
    });
    const dir = "C:\\Users\\alice\\AppData\\Local\\turno\\secrets";
    const win = await doctor({ platform: "win32", secrets: { ...memoryStore([]), kind: "dpapi", location: dir } });
    expect(find(win.checks, "system", /^secret store/)?.text).toBe(
      `secret store: Windows DPAPI, current user (files in ${dir})`,
    );
    const none = await doctor({ platform: "win32", env: { ...sb.env, SystemRoot: join(sb.home, "no-windows") } });
    expect(find(none.checks, "system", /^secret store/)).toMatchObject({
      level: "info",
      manual: expect.stringContaining("WindowsPowerShell"),
    });
  });

  it("names a secret helper, and fails on a TURNO_SECRET_STORE that names no store", async () => {
    const bin = sb.write("helper/secret-helper", "#!/bin/sh\n", 0o755);
    const helper = await doctor({ platform: "linux", env: { ...sb.env, TURNO_SECRET_STORE: `command:${bin}` } });
    expect(find(helper.checks, "system", /^secret store/)).toMatchObject({
      level: "ok",
      text: `secret store: secret helper ${bin}`,
    });
    const bad = await doctor({ platform: "linux", env: { ...sb.env, TURNO_SECRET_STORE: "command:secret-helper" } });
    expect(find(bad.checks, "system", /^secret store/)).toMatchObject({
      level: "fail",
      text: "secret store: TURNO_SECRET_STORE names no store turno can use, so the vault and keychain: items cannot be used",
      manual: expect.stringContaining("needs the absolute path of the helper"),
    });
  });

  it("reads Chrome's version from its Info.plist", () => {
    const plist = `<?xml version="1.0"?><plist><dict><key>CFBundleName</key><string>Chrome</string>
      <key>CFBundleShortVersionString</key>
      <string>157.0.8103.79</string></dict></plist>`;
    expect(chromeVersionFromPlist(plist)).toBe("157.0.8103.79");
    expect(chromeVersionFromPlist("<plist/>")).toBeUndefined();
  });
});

describe("browser doctor: other Chromium-based browsers", () => {
  const brave = {
    id: "brave" as const,
    label: "Brave",
    path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    version: "157.1.99.57",
  };

  it("without Chrome, lists the others, starts the first one and says which identity cannot run", async () => {
    let launched: unknown;
    addIdentity("client", sb.env);
    addIdentity("work", sb.env, { browser: "brave" });
    const { checks } = await doctor({
      chrome: () => undefined,
      otherBrowsers: () => [brave],
      smoke: async (_env, launch) => {
        launched = launch;
        return 500;
      },
    });
    expect(checks.filter((c) => c.area === "chrome")).toEqual([
      { area: "chrome", level: "ok", text: `Brave 157.1.99.57 at ${brave.path}` },
      {
        area: "chrome",
        level: "info",
        text: "Google Chrome is not installed; Brave can run identities instead (identity.json browser)",
        fix: "turno-browser set <id> --browser brave",
      },
      { area: "chrome", level: "ok", text: "smoke launch: Brave started and closed in 0.5s on a temporary profile" },
    ]);
    expect(launched).toEqual({ executablePath: brave.path });
    expect(find(checks, "identity client", /^browser:/)).toEqual({
      area: "identity client",
      level: "fail",
      text: "browser: Google Chrome (the default) is not installed, so this identity's browser does not start",
      fix: "turno-browser set client --browser brave",
      manual: "install Google Chrome, or pick another browser: turno-browser set client --browser <name>",
    });
    expect(find(checks, "identity work", /^browser:/)).toEqual({
      area: "identity work",
      level: "ok",
      text: "browser: Brave 157.1.99.57 (identity.json browser)",
    });
  });

  it("warns when a newer browser last opened the profile", async () => {
    addIdentity("client", sb.env, { browser: "brave" });
    mkdirSync(identityDir("client", sb.env), { recursive: true });
    writeFileSync(join(identityDir("client", sb.env), "Last Version"), "158.0.8127.37");
    const { checks } = await doctor({ otherBrowsers: () => [brave] });
    expect(find(checks, "identity client", /newer than/)).toMatchObject({
      level: "warn",
      text: "the profile was last opened by version 158.0.8127.37, newer than Brave 157.1.99.57: an older browser can refuse a profile whose data a newer one upgraded",
    });
  });
});

describe("browser doctor: identities", () => {
  it("says how to make one when there is none", async () => {
    const { checks } = await doctor();
    expect(find(checks, "identities", /no browser identities/)).toMatchObject({
      level: "info",
      fix: "turno-browser add <id>",
    });
  });

  it("checks a healthy identity: settings, free, signed in", async () => {
    addIdentity("client", sb.env, {
      timezone: "Europe/Madrid",
      languages: ["es-ES", "es"],
      region: "ES",
      health: { url: "https://mail.example.com/", text: "Inbox" },
    });
    writeHealth("client", sb.env, {
      status: "ok",
      url: "https://mail.example.com/",
      checkedAt: "2026-11-17T15:50:00.000Z",
    });
    const { checks } = await doctor();
    const decided = checks.find((c) => c.area === "identity client" && c.text.startsWith("decided at launch"));
    expect(decided?.text).toMatch(
      /^decided at launch: resources: auto \(auto: the low-resource preset while memory is short\);/,
    );
    expect(decided?.text).toMatch(/\(turno-browser show client lists every default\)$/);
    expect(checks.filter((c) => c.area === "identity client" && c !== decided)).toEqual([
      {
        area: "identity client",
        level: "ok",
        text: "identity.json: time zone Europe/Madrid, languages es-ES, es, region ES",
      },
      {
        area: "identity client",
        level: "info",
        text: "natural language actions: only with a client that offers MCP sampling (TURNO_BROWSER_ACT_CLI=off keeps the Claude Code CLI and Codex out of it)",
        fix: "set OPENAI_API_KEY or ANTHROPIC_API_KEY, install the Claude Code CLI or Codex, or name a provider: turno-browser set client --act-provider chat-completions --act-endpoint <url> --act-model <name>",
      },
      {
        area: "identity client",
        level: "ok",
        text: "captchas go to a person (browser_request_human): no solver key: identity.json has no captcha group and TURNO_BROWSER_CAPTCHA_ENDPOINT with TURNO_BROWSER_CAPTCHA_KEY are not both set",
      },
      { area: "identity client", level: "ok", text: "browser: Google Chrome 157.0.8103.79 (the default)" },
      { area: "identity client", level: "ok", text: "not in use: no process holds it" },
      {
        area: "identity client",
        level: "info",
        text: "never signed in by hand here: the agent starts signed out on every site",
        fix: "turno-browser login client",
      },
      {
        area: "identity client",
        level: "ok",
        text: "signed in at https://mail.example.com/ (checked 2026-11-17T15:50:00.000Z)",
      },
    ]);
  });

  it("explains a missing identity.json and health check, with the optional commands", async () => {
    mkdirSync(identityDir("old", sb.env), { recursive: true });
    const { checks } = await doctor();
    expect(find(checks, "identity old", /identity\.json/)).toEqual({
      area: "identity old",
      level: "info",
      text: "no identity.json: Chrome's own time zone and languages, which follow this computer",
      fix: `turno-browser set old --timezone ${systemTimezone()}`,
    });
    expect(find(checks, "identity old", /health/)).toMatchObject({
      level: "info",
      fix: "turno-browser set old --health-url <url> --health-text <text>",
    });
  });

  it("fails an invalid identity.json with every problem and where it is", async () => {
    addIdentity("bad", sb.env);
    writeFileSync(
      identitySettingsPath("bad", sb.env),
      JSON.stringify({ version: 1, timezone: "Nowhere/City", created: NOW.toISOString(), updated: NOW.toISOString() }),
    );
    const { checks } = await doctor();
    expect(find(checks, "identity bad", /identity\.json/)).toMatchObject({
      level: "fail",
      text: 'identity.json is invalid: timezone "Nowhere/City" is not an IANA time zone (for example "Europe/Madrid")',
      fix: "turno-browser set bad --timezone <zone>",
    });
  });

  it("fails NEEDS_AUTH with the login command, and warns when the check could not run", async () => {
    addIdentity("bank", sb.env, { health: { url: "https://bank.example.com/", selector: "#account" } });
    writeHealth("bank", sb.env, {
      status: "needs_auth",
      url: "https://bank.example.com/",
      checkedAt: NOW.toISOString(),
      detail: "no element matched #account",
    });
    const { checks } = await doctor();
    expect(find(checks, "identity bank", /NEEDS_AUTH/)).toEqual({
      area: "identity bank",
      level: "fail",
      text: `NEEDS_AUTH: not signed in at https://bank.example.com/: no element matched #account (checked ${NOW.toISOString()})`,
      fix: "turno-browser login bank",
    });
    writeHealth("bank", sb.env, {
      status: "error",
      url: "https://bank.example.com/",
      checkedAt: NOW.toISOString(),
      detail: "could not load the page: net::ERR_NAME_NOT_RESOLVED",
    });
    expect(find((await doctor()).checks, "identity bank", /health check/)).toMatchObject({
      level: "warn",
      text: expect.stringContaining("net::ERR_NAME_NOT_RESOLVED"),
    });
  });

  it("names who holds an identity in use, and repairs a stale runtime lock with --fix", async () => {
    addIdentity("client", sb.env);
    const held = acquireRuntimeLock("client", sb.env, { holder: "mcp", now: NOW });
    held.update({ chromePid: 4242, pgid: 4242 });
    expect(find((await doctor()).checks, "identity client", /in use/)).toMatchObject({
      level: "ok",
      text: `in use by turno-browser-mcp (pid ${process.pid}, Chrome pid 4242) since ${NOW.toISOString()}`,
    });
    held.release();

    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((r) => gone.once("exit", r));
    writeFileSync(
      runtimeLockPath("client", sb.env),
      JSON.stringify({ nodePid: gone.pid, holder: "mcp", startedAt: NOW.toISOString() }),
    );
    const stale = find((await doctor()).checks, "identity client", /stale/);
    expect(stale).toMatchObject({ level: "warn", fix: "turno-browser doctor --fix", auto: true });
    const fixed = await doctor({ fix: true });
    expect(fixed.fixed).toEqual([`client: removed the stale runtime lock of pid ${gone.pid}`]);
    expect(existsSync(runtimeLockPath("client", sb.env))).toBe(false);
    expect(find(fixed.checks, "identity client", /not in use/)).toMatchObject({ level: "ok" });
  });

  it("names a running background server and the command that stops it", async () => {
    addIdentity("client", sb.env);
    expect(find((await doctor()).checks, "identity client", /background server/)).toBeUndefined();
    const dir = backgroundDir("client", sb.env);
    mkdirSync(dir, { recursive: true });
    // This test's own pid stands for a live server.
    const state = {
      v: 1,
      pid: process.pid,
      identity: "client",
      version: "0.0.0",
      startedAt: NOW.toISOString(),
      idleMs: 900_000,
      transport: "socket",
      socket: join(dir, "sock"),
    };
    writeFileSync(join(dir, "server.json"), JSON.stringify(state));
    expect(find((await doctor()).checks, "identity client", /background server/)).toEqual({
      area: "identity client",
      level: "info",
      text: `background server (pid ${process.pid}) since ${NOW.toISOString()} serves it to turno-browser do; an agent's server of this identity cannot open the browser until it stops; it exits after 15m without a request`,
      fix: "turno-browser background stop client",
    });
  });

  it("lists the servers that run another turno-browser than the installed one", async () => {
    addIdentity("client", sb.env);
    const dir = backgroundDir("client", sb.env);
    mkdirSync(dir, { recursive: true });
    const servers = join(identityStateDir("client", sb.env), "servers");
    mkdirSync(servers, { recursive: true });
    const report = (pid: number, startedAt: string, version?: string) =>
      writeFileSync(join(servers, `${pid}.json`), JSON.stringify({ v: 1, pid, startedAt, browsers: [], version }));
    const now = new Date().toISOString();
    const live = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const [bg, agent, current, reused, hidden] = [live(), live(), live(), live(), live()];
    // The background server is a process of its own, which the injected table alone says is one.
    const state = { v: 1, pid: bg.pid!, identity: "client", version: "0.0.0", startedAt: NOW.toISOString() };
    writeFileSync(join(dir, "server.json"), JSON.stringify({ ...state, idleMs: 0, transport: "socket", socket: "s" }));
    // The process table: the reused pid now runs another node program; Windows shows no command
    // line of another user's process.
    const proc = (p: ChildProcess, command: string) =>
      [p.pid!, { pid: p.pid!, ppid: 1, pgid: p.pid!, command }] as const;
    const mcp = "node /opt/turno-browser/dist/bin/mcp.js --identity client";
    const table = new Map([
      proc(bg, `${mcp} --background`),
      proc(agent, mcp),
      proc(current, mcp),
      proc(reused, "node server.js"),
      proc(hidden, ""),
    ]);
    try {
      report(agent.pid!, now, "0.0.0");
      report(current.pid!, now, PACKAGE_VERSION);
      report(reused.pid!, now, "0.0.0");
      report(hidden.pid!, now, "0.0.0");
      // A report from before reports had a version, of a pid not in the table: no command to stop it.
      const old =
        process.platform === "win32"
          ? []
          : [/^turno-browser-mcp \(pid 1\) since .* runs an older turno-browser, .* => end that agent session$/];
      if (old.length) report(1, new Date(statSync(PACKAGE_JSON).mtimeMs - 1000).toISOString());
      let reads = 0;
      const { checks } = await doctor({
        procTable: () => {
          reads++;
          return table;
        },
      });
      expect(reads).toBe(1);
      expect(find(checks, "identity client", /serves it to turno-browser do/)?.text).toContain(`pid ${bg.pid}`);
      const rows = checks.filter((c) => c.area === "identity client" && c.level === "warn");
      // In the order the reports are listed, which the file system picks.
      expect(rows).toHaveLength(3 + old.length);
      expect(rows.map((r) => `${r.text} => ${r.fix ?? r.manual}`)).toEqual(
        expect.arrayContaining([
          `background server (pid ${bg.pid}) runs turno-browser 0.0.0, another version than the installed ${PACKAGE_VERSION}, until it restarts => turno-browser background restart client --when-idle`,
          ...old.map((re) => expect.stringMatching(re)),
          `turno-browser-mcp (pid ${agent.pid}) since ${now} runs turno-browser 0.0.0, another version than the installed ${PACKAGE_VERSION}, until the agent session that started it ends => end that agent session, or stop the process: ${stopCommand(agent.pid!)}`,
          `turno-browser-mcp (pid ${hidden.pid}) since ${now} runs turno-browser 0.0.0, another version than the installed ${PACKAGE_VERSION}, until the agent session that started it ends => end that agent session`,
        ]),
      );
    } finally {
      for (const p of [bg, agent, current, reused, hidden]) p.kill();
    }
  });

  it("treats a profile lock of a Chrome that is gone as free", async () => {
    addIdentity("client", sb.env);
    // A lock left by a Chrome that is gone: Chrome clears it on the next start, nothing to do.
    // A pid no process can have (Linux pids stay below 4,194,304).
    symlinkSync(`${hostname()}-99999999`, join(identityDir("client", sb.env), "SingletonLock"));
    expect(find((await doctor()).checks, "identity client", /not in use/)).toMatchObject({ level: "ok" });
  });

  it("summarizes recent challenges and points at the reputation report", async () => {
    addIdentity("client", sb.env);
    recordChallenge(
      "client",
      sb.env,
      { site: "a.example", kind: "captcha", markers: ["captcha"] },
      new Date(NOW.getTime() - 86_400_000),
    );
    recordChallenge("client", sb.env, { site: "b.example", kind: "verify", markers: ["verify it's you"] }, NOW);
    expect(find((await doctor()).checks, "identity client", /challenge/)).toEqual({
      area: "identity client",
      level: "warn",
      text: "2 challenges in the last 7 days on 2 sites (1 captcha, 1 verify)",
      fix: "turno-browser reputation client",
    });
  });
});

describe("browser doctor: mcp.toml against the identity's sharing", () => {
  const shared = (over: Partial<{ exclusive: boolean; scope: string; sharing: string }> = {}) => ({
    name: "browser-work",
    identity: "work",
    exclusive: false,
    scope: "shared",
    ...over,
  });
  const warned = async (servers: ReturnType<typeof shared>[]) =>
    find((await doctor({ servers })).checks, "identity work", /lets several sessions in/);

  it("warns when a one-session identity is served to several sessions at once", async () => {
    addIdentity("work", sb.env);
    writeIdentitySettings("work", { sharing: "session" }, sb.env);
    expect(await warned([shared()])).toEqual({
      area: "identity work",
      level: "warn",
      text: '[server.browser-work] in mcp.toml lets several sessions in (exclusive = false), but this identity serves one at a time ("sharing": "session"), so those sessions share one current tab',
      fix: "turno-browser set work --sharing tabs",
    });
  });

  it("names the server's --sharing session, and changing it in mcp.toml, when that flag sets it", async () => {
    addIdentity("work", sb.env);
    const fromFlag = {
      area: "identity work",
      level: "warn",
      text: "[server.browser-work] in mcp.toml lets several sessions in (exclusive = false), but its args serve one at a time (--sharing session), so those sessions share one current tab",
      manual:
        "in mcp.toml, change --sharing session to --sharing tabs in the args of [server.browser-work], or remove it so the identity's own sharing applies, then run turno mcp sync",
    };
    // No "sharing" in identity.json: the flag, not the attach mode default, serves one session.
    expect(await warned([shared({ sharing: "session" })])).toEqual(fromFlag);
    // identity.json says tabs, which `set --sharing tabs` would write again: the flag still wins.
    writeIdentitySettings("work", { sharing: "tabs" }, sb.env);
    expect(await warned([shared({ sharing: "session" })])).toEqual(fromFlag);
  });

  it("says nothing for exclusive servers, one server per session, --sharing tabs, or another identity", async () => {
    addIdentity("work", sb.env);
    writeIdentitySettings("work", { sharing: "session" }, sb.env);
    expect(await warned([shared({ exclusive: true })])).toBeUndefined();
    expect(await warned([shared({ scope: "session" })])).toBeUndefined();
    expect(await warned([shared({ sharing: "tabs" })])).toBeUndefined();
    expect(await warned([{ ...shared(), identity: "client" }])).toBeUndefined();
    writeIdentitySettings("work", { sharing: "tabs" }, sb.env);
    expect(await warned([shared()])).toBeUndefined();
    // Tabs by default: an identity without "sharing" is served to every session.
    writeIdentitySettings("work", { sharing: null }, sb.env);
    expect(await warned([shared()])).toBeUndefined();
  });

  it("says when a server lists the nearest elements under a not-found error, also one per session", async () => {
    addIdentity("work", sb.env);
    const said = async (servers: (ReturnType<typeof shared> & { nearest?: string })[]) =>
      find((await doctor({ servers })).checks, "identity work", /nearest/);
    expect(await said([{ ...shared({ scope: "session" }), nearest: "on" }])).toEqual({
      area: "identity work",
      level: "info",
      text: "[server.browser-work] in mcp.toml lists the elements nearest to a target that is not on the page under its error (--nearest on): one page snapshot of at most 500 ms on that error",
    });
    expect(await said([{ ...shared(), nearest: "off" }])).toBeUndefined();
    expect(await said([shared()])).toBeUndefined();
  });

  it("says when a server has person steps wait for changes", async () => {
    addIdentity("work", sb.env);
    const said = async (servers: (ReturnType<typeof shared> & { changeWaits?: string })[]) =>
      find((await doctor({ servers })).checks, "identity work", /change-waits/);
    expect(await said([{ ...shared({ scope: "session" }), changeWaits: "on" }])).toEqual({
      area: "identity work",
      level: "info",
      text: "[server.browser-work] in mcp.toml has person steps wait for changes the page reports instead of a 150 ms poll (--change-waits on)",
    });
    expect(await said([{ ...shared(), changeWaits: "off" }])).toBeUndefined();
    expect(await said([shared()])).toBeUndefined();
  });

  it("says when a server refuses captures of a tab a secret went into", async () => {
    addIdentity("work", sb.env);
    const said = async (servers: (ReturnType<typeof shared> & { strictCaptures?: string })[]) =>
      find((await doctor({ servers })).checks, "identity work", /strict-captures/);
    expect(await said([{ ...shared(), strictCaptures: "on" }])).toEqual({
      area: "identity work",
      level: "info",
      text: "[server.browser-work] in mcp.toml takes no screenshot or PDF of a tab a secret went into while it shows that origin (--strict-captures on)",
    });
    expect(await said([{ ...shared(), strictCaptures: "off" }])).toBeUndefined();
    expect(await said([shared()])).toBeUndefined();
  });

  it("warns when a server's screenshots do not cover secret fields", async () => {
    addIdentity("work", sb.env);
    const said = async (servers: (ReturnType<typeof shared> & { captureCover?: string })[]) =>
      find((await doctor({ servers })).checks, "identity work", /capture-cover/);
    expect(await said([{ ...shared(), captureCover: "off" }])).toEqual({
      area: "identity work",
      level: "warn",
      text: "[server.browser-work] in mcp.toml takes screenshots that show password, one-time code, card, secret and vault fields as the page shows them (--capture-cover off)",
    });
    expect(await said([{ ...shared(), captureCover: "on" }])).toBeUndefined();
    expect(await said([shared()])).toBeUndefined();
  });
});

/** A secret store in memory: lookups only, as the doctor makes them. */
function memoryStore(items: string[], fail = false): SecretStore {
  const have = new Set(items);
  return {
    kind: "keychain",
    label: "macOS Keychain",
    get: async () => {
      throw new Error("the doctor never reads a value");
    },
    has: async (s) => {
      if (fail) throw new Error("User interaction is not allowed.");
      return have.has(s);
    },
    set: async () => {
      throw new Error("the doctor never writes");
    },
    remove: async () => {
      throw new Error("the doctor never deletes");
    },
  };
}

describe("browser doctor: the vault's credentials in the secret store", () => {
  async function withVault() {
    addIdentity("client", sb.env);
    const store = memoryStore([]);
    // vault add reads the item before it writes it; the doctor's own stores below never read.
    const fake = { ...store, get: async () => undefined, set: async () => undefined, remove: async () => false };
    for (const site of ["canvas", "github"])
      await vaultAdd(
        "client",
        site,
        { urls: [`https://${site}.example.com/login`], username: "u", password: "p" },
        {
          env: sb.env,
          store: fake,
        },
      );
  }

  it("is quiet for an empty vault, ok when every item is there, fails for a missing one or no store, warns when locked", async () => {
    addIdentity("empty", sb.env);
    const none = await doctor({ secrets: memoryStore([]) });
    expect(none.checks.filter((c) => /vault/.test(c.text))).toEqual([]);
    await withVault();
    const all = await doctor({ secrets: memoryStore([vaultItem("client", "canvas"), vaultItem("client", "github")]) });
    expect(
      find(all.checks, "identity client", /^vault: macOS Keychain has the credentials of canvas, github$/)?.level,
    ).toBe("ok");
    const some = await doctor({ secrets: memoryStore([vaultItem("client", "canvas")]) });
    const missing = find(some.checks, "identity client", /no item for the credentials of github/);
    expect(missing).toMatchObject({ level: "fail", fix: expect.stringContaining("vault add client github") });
    const locked = await doctor({ secrets: memoryStore([], true) });
    expect(find(locked.checks, "identity client", /did not answer for the vault: User interaction/)?.level).toBe(
      "warn",
    );
    const linux = await doctor({ platform: "linux", env: { ...sb.env, PATH: "/nonexistent" } });
    expect(find(linux.checks, "identity client", /the vault has 2 credentials .* this machine has none/)?.level).toBe(
      "fail",
    );
  });
});

describe("browser doctor: the agents that have each identity", () => {
  const agents = () => browserEntries(sb.env);

  it("names each agent with the identity, and the ones without", async () => {
    addIdentity("client", sb.env);
    addIdentity("work", sb.env);
    sb.write(
      ".claude.json",
      JSON.stringify({
        mcpServers: { "browser-client": { command: "turno-browser-mcp", args: ["--identity", "client"] } },
      }),
    );
    const bin = join(sb.home, "bin");
    fakeProgram(bin, "turno-browser-mcp");
    const env = { ...sb.env, PATH: pathWith(sb.env.PATH, bin) };
    const { checks } = await doctor({ env, agents: browserEntries(env) });
    expect(find(checks, "identity client", /^Claude Code has it \(browser-client in ~\/\.claude\.json\)$/)?.level).toBe(
      "ok",
    );
    expect(find(checks, "identity work", /no agent here has browser-work/)?.level).toBe("info");
  });

  it("warns about a server whose command is gone, one whose identity is gone, and a broken config", async () => {
    addIdentity("client", sb.env);
    sb.write(
      ".claude.json",
      JSON.stringify({
        mcpServers: {
          "browser-client": { command: "/gone/turno-browser-mcp", args: ["--identity", "client"] },
          "browser-old": { command: "turno-browser-mcp", args: ["--identity", "old"] },
          "browser-use": { command: "uvx", args: ["browser-use"] },
        },
      }),
    );
    sb.write(".cursor/mcp.json", "{ not json");
    const { checks } = await doctor({ agents: agents() });
    expect(
      find(checks, "identity client", /runs browser-client with \/gone\/turno-browser-mcp, which is not there/),
    ).toMatchObject({
      level: "warn",
      fix: "turno-browser setup claude-code --identity client",
    });
    expect(find(checks, "agents", /still has the MCP server browser-old .* no identity "old"/)).toMatchObject({
      level: "warn",
      fix: "claude mcp remove --scope user browser-old",
    });
    expect(find(checks, "agents", /could not read Cursor's config ~\/\.cursor\/mcp\.json: not valid JSON/)?.level).toBe(
      "warn",
    );
    // browser-use is not turno's: no identity "use" is asked about.
    expect(checks.some((c) => /browser-use/.test(c.text))).toBe(false);
  });

  it("reads Antigravity CLI's file: missing, not valid JSON, and an entry disabled or on", async () => {
    addIdentity("client", sb.env);
    const bin = join(sb.home, "bin");
    fakeProgram(bin, "turno-browser-mcp");
    fakeProgram(bin, "agy");
    const env = { ...sb.env, PATH: pathWith(sb.env.PATH, bin) };
    const rows = async () => (await doctor({ env, agents: browserEntries(env) })).checks;
    const antigravity = (checks: Awaited<ReturnType<typeof rows>>) =>
      checks.filter((c) => /Antigravity CLI/.test(c.text)).map((c) => ({ ...c, text: slashes(c.text) }));
    expect(antigravity(await rows())).toEqual([]);
    sb.write(".gemini/config/mcp_config.json", "{ oops");
    expect(antigravity(await rows())).toMatchObject([
      {
        area: "agents",
        level: "warn",
        text: expect.stringMatching(/^could not read Antigravity CLI's config ~\/\.gemini\/config\/mcp_config\.json: /),
      },
    ]);
    for (const disabled of [true, false]) {
      sb.write(
        ".gemini/config/mcp_config.json",
        JSON.stringify({
          mcpServers: { "browser-client": { command: "turno-browser-mcp", args: ["--identity", "client"], disabled } },
        }),
      );
      expect(antigravity(await rows())).toEqual([
        disabled
          ? {
              area: "identity client",
              level: "warn",
              text: "Antigravity CLI has browser-client in ~/.gemini/config/mcp_config.json, but it is disabled there, so the agent does not start it",
              fix: "agy mcp enable browser-client",
            }
          : {
              area: "identity client",
              level: "ok",
              text: "Antigravity CLI has it (browser-client in ~/.gemini/config/mcp_config.json)",
            },
      ]);
    }
    // Gemini CLI is not known to read the key: its entry stays one it starts.
    sb.write(
      ".gemini/settings.json",
      JSON.stringify({
        mcpServers: {
          "browser-client": { command: "turno-browser-mcp", args: ["--identity", "client"], disabled: true },
        },
      }),
    );
    expect(find(await rows(), "identity client", /^Gemini CLI has it/)?.level).toBe("ok");
  });

  describe.each([
    ["claude-code", ".claude.json", "claude mcp remove --scope user browser-client"],
    ["codex", ".codex/config.toml", "codex mcp remove browser-client"],
    ["copilot", ".copilot/mcp-config.json", "copilot mcp remove browser-client"],
    ["gemini", ".gemini/settings.json", "gemini mcp remove -s user browser-client"],
    ["cursor", ".cursor/mcp.json", 'delete "browser-client" from ~/.cursor/mcp.json'],
  ] as const)("%s registration", (agent, file, remove) => {
    async function rows(entry?: Record<string, unknown>) {
      addIdentity("client", sb.env);
      recordRegistration("client", sb.env, {
        agent,
        server: "browser-client",
        file: join(sb.home, file),
        at: NOW.toISOString(),
      });
      const bin = join(sb.home, "bin");
      fakeProgram(bin, "turno-browser-mcp");
      fakeProgram(bin, "turno");
      if (process.platform === "win32") fakeProgram(bin, "cmd");
      const env = { ...sb.env, PATH: pathWith(sb.env.PATH, bin) };
      if (entry)
        sb.write(
          file,
          agent === "codex"
            ? "[mcp_servers.browser-client]\n" +
                Object.entries(entry)
                  .map(([k, v]) => k + " = " + JSON.stringify(v))
                  .join("\n")
            : JSON.stringify({ mcpServers: { "browser-client": entry } }),
        );
      const { checks } = await doctor({ env, agents: browserEntries(env) });
      const result = checks.filter((c) => c.text.includes("browser-client"));
      expect(result.map((c) => c.area)).toEqual(["identity client"]);
      return result.map((c) => ({ ...c, text: slashes(c.text), manual: c.manual && slashes(c.manual) }));
    }
    const local =
      process.platform === "win32"
        ? { command: "cmd", args: ["/c", "turno-browser-mcp", "--identity", "client"] }
        : { command: "turno-browser-mcp", args: ["--identity", "client"] };
    it.each(["direct", "node"])("accepts another installation (%s)", async (mode) => {
      const path = "old/turno-browser/bin/mcp.js";
      const script = sb.write(path, "", 0o755);
      const args = ["--identity", "client"];
      const entry =
        mode === "direct" ? { command: script, args } : { command: process.execPath, args: [script, ...args] };
      expect(await rows(entry)).toEqual([expect.objectContaining({ level: "ok" })]);
    });
    it("reports a missing registered command at its original path", async () => {
      const command = join(sb.home, "gone", "turno-browser", "bin", "mcp.js");
      expect(await rows({ command, args: ["--identity", "client"] })).toEqual([
        expect.objectContaining({ level: "warn", text: expect.stringContaining("which is not there") }),
      ]);
    });
    it("accepts extra arguments for the registered identity", async () => {
      expect(await rows({ ...local, args: [...local.args, "extra"] })).toEqual([
        expect.objectContaining({ level: "ok" }),
      ]);
    });
    it("accepts the current invocation", async () => {
      expect(await rows(local)).toEqual([
        expect.objectContaining({ level: "ok", text: expect.stringContaining("has it") }),
      ]);
    });
    it("names standalone setup for a missing registration under both hosts", async () => {
      const expected = [
        expect.objectContaining({
          level: "warn",
          text: expect.stringContaining("no longer has browser-client, which init registered"),
          fix: `turno-browser setup ${agent} --identity client`,
        }),
      ];
      expect(await rows()).toEqual(expected);
      useNames({ ...STANDALONE_NAMES, browser: "turno browser", subject: "browser " });
      try {
        expect(await rows()).toEqual(expected);
      } finally {
        useNames(STANDALONE_NAMES);
      }
    });
    it.each([
      ["other-server", ["--identity", "client"]],
      ["turno", ["--identity", "work"]],
      ["turno", ["status"]],
    ])("reports another command (%s %s)", async (command, args) => {
      expect(await rows({ command, args })).toEqual([
        expect.objectContaining({
          level: "warn",
          text: `browser-client in ~/${file} runs another command (${command})`,
          manual: expect.stringContaining(
            `${remove}, then run turno-browser setup ${agent} --identity client. Or leave it as it is.`,
          ),
        }),
      ]);
    });
    it("warns when the arguments name no identity", async () => {
      expect(await rows({ ...local, args: local.args.slice(0, -2) })).toEqual([
        expect.objectContaining({ level: "warn", text: expect.stringContaining("different arguments") }),
      ]);
    });
    it("warns when the arguments select another identity", async () => {
      const args = [...local.args.slice(0, -1), "work"];
      expect(await rows({ ...local, args })).toEqual([
        expect.objectContaining({
          level: "warn",
          text: expect.stringContaining("different arguments"),
          manual: `Run turno-browser init --agent ${agent} --identity client again to review the entry.`,
        }),
      ]);
    });
    it("leaves the gateway in place", async () => {
      const result = await rows({ url: "http://127.0.0.1:8765/mcp/browser-client" });
      expect(result).toEqual([
        expect.objectContaining({ level: "info", text: expect.stringContaining("turno's gateway") }),
      ]);
      expect(JSON.stringify(result)).not.toMatch(/delete|remove|setup/);
    });
    if (agent === "cursor") {
      it("ignores extra standalone environment keys", async () => {
        expect(await rows({ ...local, env: { EXTRA: "sample" } })).toEqual([expect.objectContaining({ level: "ok" })]);
      });
      it.each([{}, { TURNO_BROWSER_NAMES: "private-value" }])(
        "checks required environment keys privately",
        async (env) => {
          const command = vi.spyOn(setup, "mcpCommand").mockReturnValue({ command: "custom", args: [], onPath: true });
          useNames({ ...STANDALONE_NAMES, browser: "turno browser" });
          try {
            const result = await rows({ command: "custom", args: ["--identity", "client"], env });
            expect(result).toEqual([
              expect.objectContaining({ level: "warn", text: expect.stringContaining("environment") }),
            ]);
            expect(JSON.stringify(result)).not.toContain("private-value");
          } finally {
            command.mockRestore();
            useNames(STANDALONE_NAMES);
          }
        },
      );
      it("accepts the required environment keys and values", async () => {
        useNames({ ...STANDALONE_NAMES, browser: "turno browser" });
        try {
          expect(await rows({ ...local, env: namesEnv() })).toEqual([expect.objectContaining({ level: "ok" })]);
        } finally {
          useNames(STANDALONE_NAMES);
        }
      });
      it.each([
        [{ url: "https://example.com/mcp" }, "uses a remote server"],
        [{ command: "other-server", args: [42] }, "could not be read"],
      ] as const)("leaves %j alone (%s)", async (entry, detail) => {
        const result = await rows(entry);
        expect(result).toEqual([
          expect.objectContaining({ level: "info", text: `browser-client in ~/${file} ${detail}. Leave it as it is.` }),
        ]);
        expect(JSON.stringify(result)).not.toMatch(/delete|remove|setup|has it|no longer has/);
      });
    }
  });
});

it("doctor lists what the last exit lookup found, as show and status do: time zone, locale and distance", async () => {
  addIdentity("work", sb.env);
  const geolocation = { latitude: 48.86, longitude: 2.35 };
  writeIdentitySettings(
    "work",
    { timezone: "Europe/London", locale: "en-GB", proxy: { server: "http://127.0.0.1:9" }, geolocation },
    sb.env,
  );
  const exit = { country: "DE", timezone: "Europe/Berlin", latitude: 52.52, longitude: 13.4 };
  mkdirSync(identityStateDir("work", sb.env), { recursive: true });
  const file = join(identityStateDir("work", sb.env), "exit-geo.json");
  writeFileSync(file, JSON.stringify({ proxy: "http://127.0.0.1:9", ...exit, checkedAt: Date.now() }));
  const warned = (await doctor()).checks.filter((c) => c.area === "identity work" && c.level === "warn");
  expect(warned.map((c) => c.text)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/--timezone Europe\/Berlin/),
      expect.stringMatching(/500 to 1,000 km from/),
    ]),
  );
  // Each line's fix, in turno-browser's names and in turno's.
  const sets = ["--timezone Europe/Berlin", "--locale de-DE", "--geolocation exit"];
  expect(warned.map((c) => c.fix)).toEqual(expect.arrayContaining(sets.map((s) => `turno-browser set work ${s}`)));
  useNames({
    ...STANDALONE_NAMES,
    browser: "turno browser",
    identity: (sub, id) => `turno identity ${sub} browser:${id}`,
  });
  try {
    const fixes = (await doctor()).checks.map((c) => c.fix);
    expect(fixes).toEqual(expect.arrayContaining(sets.map((s) => `turno identity set browser:work ${s}`)));
  } finally {
    useNames(STANDALONE_NAMES);
  }
  writeIdentitySettings("work", { geolocation: "exit" }, sb.env);
  expect((await doctor()).checks.some((c) => /km from/.test(c.text))).toBe(false);
});

describe("browser doctor: driver patches", () => {
  const server = (args: string[], env: Record<string, string> = {}) => ({
    name: "browser-work",
    identity: "work",
    exclusive: false,
    scope: "shared",
    args,
    env,
  });
  const rows = (checks: DoctorCheck[]) => checks.filter((c) => c.text.startsWith("driver patch "));

  it("lists none while every patch is off, as they are by default", async () => {
    expect(rows((await doctor({ servers: [server(["--identity", "work"])] })).checks)).toEqual([]);
  });

  it("lists a patch an mcp.toml server or this shell turns on, and whether it applies", async () => {
    const env = { ...sb.env, TURNO_BROWSER_ROLE_PREFILTER: "on" };
    const servers = [
      server(["--identity", "work", "--role-prefilter=on"]),
      { ...server([], { TURNO_BROWSER_ROLE_PREFILTER: "on" }), name: "b" },
    ];
    expect(rows((await doctor({ env, servers })).checks)).toEqual([
      {
        area: "engines",
        level: "info",
        text: expect.stringMatching(
          /^driver patch role-prefilter is on \(--role-prefilter on\) in this shell \(TURNO_BROWSER_ROLE_PREFILTER\), \[server\.browser-work\], \[server\.b\]: /,
        ),
      },
    ]);
    // A server's flag wins over its environment; off is off.
    expect(
      rows(
        (await doctor({ servers: [server(["--role-prefilter", "off"], { TURNO_BROWSER_ROLE_PREFILTER: "on" })] }))
          .checks,
      ),
    ).toEqual([]);
  });

  it("warns when a patch that is on cannot apply to the installed driver", async () => {
    const { checks } = await doctor({
      servers: [server(["--role-prefilter", "on"])],
      driverSource: () => "not the pinned driver file",
    });
    expect(rows(checks)).toEqual([
      {
        area: "engines",
        level: "warn",
        text: "driver patch role-prefilter is on in [server.browser-work], but the installed patchright-core is not the version it is written for, so the driver runs as shipped there",
        manual: expect.stringContaining("npm-shrinkwrap.json"),
      },
    ]);
  });
});
