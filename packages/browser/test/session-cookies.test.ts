import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { chromium } from "patchright-core";
import { readProcTable } from "turno-core/process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  forgetLastSessionTabs,
  launchWithoutLastSessionTabs,
  loginSessionNote,
  readSessionCookieNote,
  sessionCookieArgs,
  sessionCookieHosts,
  signInHosts,
  signInOnSessionCookies,
  writeSessionCookieNote,
} from "../src/session-cookies.js";
import { checkIdentitySettings, chromeEnv, identitySettingsPath, writeIdentitySettings } from "../src/settings.js";
import { chromeExecutable, chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, expectMode, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

describe("keepSessionCookies in identity.json", () => {
  it("is written as format 15 and adds Chrome's session restore switch", () => {
    const s = writeIdentitySettings("school", { keepSessionCookies: true }, sb.env);
    expect(s).toMatchObject({ version: 15, keepSessionCookies: true });
    expect(sessionCookieArgs(s)).toEqual(["--restore-last-session"]);
    expect(sessionCookieArgs({ keepSessionCookies: false })).toEqual([]);
    expect(sessionCookieArgs(undefined)).toEqual([]);
  });

  it("removes the tabs Chrome saved of the last session before a launch, and only those, only with the setting", () => {
    const profile = join(sb.home, "profile");
    const saved = join(profile, "Default", "Sessions");
    const cookies = join(profile, "Default", "Cookies");
    const seed = () => {
      mkdirSync(saved, { recursive: true });
      writeFileSync(join(saved, "Session_1"), "tabs");
      writeFileSync(cookies, "store");
    };
    seed();
    forgetLastSessionTabs(profile, { keepSessionCookies: false });
    forgetLastSessionTabs(profile, undefined);
    expect(existsSync(join(saved, "Session_1"))).toBe(true);
    forgetLastSessionTabs(profile, { keepSessionCookies: true });
    expect(existsSync(saved)).toBe(false);
    expect(readFileSync(cookies, "utf8")).toBe("store");
    // A profile with nothing saved yet, or none at all, is fine.
    forgetLastSessionTabs(profile, { keepSessionCookies: true });
    forgetLastSessionTabs(join(sb.home, "none"), { keepSessionCookies: true });
  });

  it("removes the saved tabs of every profile folder, the one Chrome picked when it is not Default too", () => {
    const profile = join(sb.home, "profile");
    for (const p of ["Default", "Profile 1"]) {
      mkdirSync(join(profile, p, "Sessions"), { recursive: true });
      writeFileSync(join(profile, p, "Sessions", "Tabs_1"), "tabs");
    }
    writeFileSync(join(profile, "Local State"), "{}");
    forgetLastSessionTabs(profile, { keepSessionCookies: true });
    expect(existsSync(join(profile, "Default", "Sessions"))).toBe(false);
    expect(existsSync(join(profile, "Profile 1", "Sessions"))).toBe(false);
    expect(readFileSync(join(profile, "Local State"), "utf8")).toBe("{}");
  });

  it("launches each time without the saved tabs, a launch right after another on the profile too", async () => {
    const profile = join(sb.home, "profile");
    const saved = join(profile, "Default", "Sessions");
    const seen: boolean[] = [];
    // Each launch finds what is saved, then Chrome saves its own tab when it closes.
    const launch = async () => {
      seen.push(existsSync(saved));
      mkdirSync(saved, { recursive: true });
      writeFileSync(join(saved, "Session_1"), "tabs");
      return "context";
    };
    const kept = { keepSessionCookies: true };
    expect(await launchWithoutLastSessionTabs(profile, kept, "school", launch)).toBe("context");
    expect(await launchWithoutLastSessionTabs(profile, kept, "school", launch)).toBe("context");
    expect(seen).toEqual([false, false]);
    // Without the setting, Chrome's saved tabs are left as they are.
    await launchWithoutLastSessionTabs(profile, {}, "school", launch);
    expect(seen).toEqual([false, false, true]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails with the identity's name when the saved tabs cannot be removed, and does not launch",
    async () => {
      const profile = join(sb.home, "profile");
      mkdirSync(join(profile, "Default", "Sessions"), { recursive: true });
      writeFileSync(join(profile, "Default", "Sessions", "Tabs_1"), "tabs");
      chmodSync(join(profile, "Default"), 0o500);
      let launched = false;
      try {
        await expect(
          launchWithoutLastSessionTabs(profile, { keepSessionCookies: true }, "school", async () => {
            launched = true;
          }),
        ).rejects.toThrow(
          /^keepSessionCookies of identity "school": could not remove the tabs Chrome saved of the last session/,
        );
      } finally {
        chmodSync(join(profile, "Default"), 0o700);
      }
      expect(launched).toBe(false);
    },
  );

  it("is refused when it is not a boolean, and with attach or an engine that is not Chrome", () => {
    const write = (v: object) => {
      const at = "2026-12-10T08:00:00.000Z";
      const file = { version: 15, created: at, updated: at, ...v };
      sb.write(identitySettingsPath("school", sb.env).slice(sb.home.length + 1), JSON.stringify(file));
      return checkIdentitySettings("school", sb.env).problems;
    };
    expect(write({ keepSessionCookies: "yes" })).toContain("keepSessionCookies must be true or false");
    expect(write({ keepSessionCookies: true, attach: "auto" })).toContain(
      "keepSessionCookies does not go with attach: your own Chrome keeps its cookies as you set it",
    );
    expect(write({ keepSessionCookies: true, engine: "lightpanda" }).join("\n")).toMatch(
      /keepSessionCookies does not go with engine "lightpanda"/,
    );
    expect(write({ keepSessionCookies: false, engine: "lightpanda" })).toEqual([]);
  });
});

describe("the note of session cookies", () => {
  it("from a sign-in window, names only the sign-in sites, never a third party, and nothing while kept", () => {
    const cookies = [
      { domain: ".portal.example", expires: -1 },
      { domain: "tracker.example", expires: -1 },
      { domain: "sso.other.example", expires: -1 },
      { domain: "portal.example", expires: 1_900_000_000 },
    ];
    const signIns = signInHosts(["portal.example"], [], undefined);
    expect(loginSessionNote(cookies, signIns, false)).toEqual(["portal.example"]);
    expect(loginSessionNote(cookies, signIns, true)).toBeUndefined();
  });

  it("keeps host names only, from the cookies without an expiry", () => {
    const hosts = sessionCookieHosts([
      { domain: ".example.com", expires: -1 },
      { domain: "login.example.org", expires: -1 },
      { domain: ".tracker.example.net", expires: 1_900_000_000 },
    ]);
    expect(hosts).toEqual(["example.com", "login.example.org"]);
    // Only the sites the identity signs in to: no list of the sites it visited, trackers included.
    expect(
      sessionCookieHosts(
        [
          { domain: ".example.com", expires: -1 },
          { domain: ".ads.example.net", expires: -1 },
        ],
        ["portal.example.com"],
      ),
    ).toEqual(["example.com"]);
    writeSessionCookieNote("school", sb.env, hosts);
    const note = readSessionCookieNote("school", sb.env);
    expect(note?.hosts).toEqual(hosts);
    expectMode(join(sb.home, ".local/state/turno/browser/identities/school/session-cookies.json"), 0o600);
  });

  it("names the sign-in sites whose cookies end with Chrome, by host or parent domain either way", () => {
    // Sign-ins by hand are kept without "www.", so example.org stands for the site whose
    // login.example.org cookie ended.
    const note = { at: "2026-12-10T08:00:00.000Z", hosts: ["example.com", "login.example.org"] };
    expect(
      signInOnSessionCookies(note, ["www.example.com", "login.example.org", "example.org", "other.example.net"]),
    ).toEqual(["example.org", "login.example.org", "www.example.com"]);
    expect(signInOnSessionCookies(undefined, ["www.example.com"])).toEqual([]);
  });
});

/**
 * The server's stdio as an MCP client transport that leaves the ending to the server: `close`
 * only closes its stdin, as a client that goes away does, and the server closes Chrome and exits
 * on its own. The SDK's own transport ends the server 2 seconds after that (on Windows at once,
 * with no exit handler), which can end Chrome before it has written the session to disk.
 */
class ServerStdio implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  private readonly buffer = new ReadBuffer();
  constructor(private readonly child: ChildProcess) {}
  async start(): Promise<void> {
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      try {
        for (let m = this.buffer.readMessage(); m; m = this.buffer.readMessage()) this.onmessage?.(m);
      } catch (error) {
        this.onerror?.(error as Error);
      }
    });
    this.child.on("error", (error) => this.onerror?.(error));
    this.child.on("close", () => this.onclose?.());
  }
  async send(message: JSONRPCMessage): Promise<void> {
    this.child.stdin?.write(serializeMessage(message));
  }
  async close(): Promise<void> {
    this.child.stdin?.end();
  }
}

/**
 * The processes still running whose command line names the sandbox at `home`: its Chromes. The
 * server's command line does not name it, so the server is not among them.
 */
function sandboxChromeLines(home: string): string[] {
  const table = readProcTable();
  if (!table) throw new Error("could not read the process table");
  return [...table.values()].filter((p) => p.command.includes(home)).map((p) => `${p.pid} ${p.command.slice(0, 160)}`);
}

const reason = chromeUnavailable();
describe.skipIf(reason !== undefined)(
  reason ? `session cookies in a real Chrome (skipped: ${reason})` : "session cookies in a real Chrome",
  () => {
    let server: Server;
    let url: string;
    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.url?.startsWith("/sign-in")) res.setHeader("Set-Cookie", "sid=opaque; Path=/; HttpOnly");
        const signedIn = req.url?.startsWith("/sign-in") || /(^|; )sid=opaque/.test(req.headers.cookie ?? "");
        res.end(`<title>${signedIn ? "signed in" : "signed out"}</title>ok`);
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => {
      server.close();
    });

    /**
     * Three launches of one profile, as turno launches it; in each the page signs in again, then
     * Chrome closes cleanly.
     */
    async function restarts(
      name: string,
      settings: { keepSessionCookies?: boolean },
    ): Promise<{ cookies: string[]; tabs: number }[]> {
      const dir = join(sb.home, name);
      const seen = [];
      for (let i = 0; i < 3; i++) {
        forgetLastSessionTabs(dir, settings);
        const ctx = await chromium.launchPersistentContext(dir, {
          executablePath: chromeExecutable(),
          headless: true,
          args: sessionCookieArgs(settings),
          env: chromeEnv(sb.env),
        });
        seen.push({ cookies: (await ctx.cookies(url)).map((c) => c.name), tabs: ctx.pages().length });
        const page = await ctx.newPage();
        await page.goto(`${url}/sign-in`);
        await ctx.close();
      }
      return seen;
    }

    it("loses a session cookie at a restart by default", async () => {
      const seen = await restarts("default", {});
      expect(seen.map((s) => s.cookies)).toEqual([[], [], []]);
    }, 90_000);

    /**
     * The sandbox's processes once they are gone, or those still there after 15 seconds: a
     * process the server ended can stay listed for a moment while the system reaps it.
     */
    async function gone(home: string): Promise<string[]> {
      const until = performance.now() + 15_000;
      for (;;) {
        const left = sandboxChromeLines(home);
        if (!left.length || performance.now() > until) return left;
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    /** One agent session on the identity's own server: open a page, read its title, close. */
    async function session(path: string): Promise<string | undefined> {
      const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
      const child = spawn(process.execPath, [bin, "--identity", "work", "--headless"], {
        env: sb.env,
        cwd: sb.home,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      const transport = new ServerStdio(child);
      // The server's own account, for the failure message: what it wrote, and which processes of
      // this sandbox were alive when the call failed.
      let stderr = "";
      child.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      const explain = (step: string, error: unknown) =>
        new Error(
          `${step} ${path}: ${(error as Error).message}\nsandbox Chromes:\n${sandboxChromeLines(sb.home).join("\n")}\nserver stderr (last 8000 characters):\n${stderr.slice(-8000)}`,
        );
      const client = new Client({ name: "agent", version: "0.0.0" });
      try {
        await client.connect(transport).catch((error: unknown) => {
          throw explain("initialize", error);
        });
        const res = await client
          .callTool({ name: "browser_navigate", arguments: { url: `${url}${path}` } })
          .catch((error: unknown) => {
            throw explain("browser_navigate", error);
          });
        const text = (res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
        // The client goes away: the server closes Chrome and exits by itself, and leaves no Chrome.
        await client.close();
        // The server bounds its own exit at 2.5 s; well past that, it is stuck.
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(explain("the server did not exit 15 s after", new Error("still running"))),
              15_000,
            );
          }),
        ]).finally(() => clearTimeout(timer));
        const left = await gone(sb.home);
        if (left.length) throw explain("Chrome outlived its server after", new Error(left.join("\n")));
        return /- Page Title: (.*)/.exec(text)?.[1]?.trim();
      } finally {
        child.stdin?.end();
        // Its command line does not name the sandbox, so stopSandboxProcesses would not find it.
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await stopSandboxProcesses(sb.home);
      }
    }

    it("notes the session cookies when the server closes Chrome, and keeps the sign-in with the setting", async () => {
      writeIdentitySettings("work", { health: false }, sb.env);
      // A sign-in by hand on this site, as `turno-browser login` records it.
      const state = join(sb.home, ".local/state/turno/browser/identities/work");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "login.json"), JSON.stringify({ at: new Date().toISOString(), sites: ["127.0.0.1"] }));
      expect(await session("/sign-in")).toBe("signed in");
      expect(readSessionCookieNote("work", sb.env)?.hosts).toEqual(["127.0.0.1"]);
      expect(await session("/")).toBe("signed out");

      // With the setting on, there is nothing to warn about: no note is taken.
      rmSync(join(state, "session-cookies.json"));
      writeIdentitySettings("work", { keepSessionCookies: true }, sb.env);
      expect(await session("/sign-in")).toBe("signed in");
      expect(await session("/")).toBe("signed in");
      expect(readSessionCookieNote("work", sb.env)).toBeUndefined();
    }, 180_000);

    it("keeps it with keepSessionCookies, and no tab of the last session comes back", async () => {
      const seen = await restarts("kept", { keepSessionCookies: true });
      expect(seen.map((s) => s.cookies)).toEqual([[], ["sid"], ["sid"]]);
      // Each launch opens only its own first tab: the signed-in page of the launch before is not reopened.
      expect(seen.map((s) => s.tabs)).toEqual([1, 1, 1]);
    }, 90_000);
  },
);
