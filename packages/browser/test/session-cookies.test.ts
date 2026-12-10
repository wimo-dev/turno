import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "patchright-core";
import { readProcTable } from "turno-core/process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  loginSessionNote,
  readSessionCookieNote,
  sessionCookieArgs,
  sessionCookieHosts,
  signInHosts,
  signInOnSessionCookies,
  tidyRestoredTabs,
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

    /** Three launches of one profile; in each the page signs in again, then Chrome closes cleanly. */
    async function restarts(name: string, args: string[]): Promise<{ cookies: string[]; tabs: number }[]> {
      const dir = join(sb.home, name);
      const seen = [];
      for (let i = 0; i < 3; i++) {
        const ctx = await chromium.launchPersistentContext(dir, {
          executablePath: chromeExecutable(),
          headless: true,
          args,
          env: chromeEnv(sb.env),
        });
        await tidyRestoredTabs(ctx);
        seen.push({ cookies: (await ctx.cookies(url)).map((c) => c.name), tabs: ctx.pages().length });
        const page = await ctx.newPage();
        await page.goto(`${url}/sign-in`);
        await ctx.close();
      }
      return seen;
    }

    it("loses a session cookie at a restart by default", async () => {
      const seen = await restarts("default", []);
      expect(seen.map((s) => s.cookies)).toEqual([[], [], []]);
    }, 90_000);

    /** One agent session on the identity's own server: open a page, read its title, close. */
    async function session(path: string): Promise<string | undefined> {
      const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "--identity", "work", "--headless"],
        env: sb.env as Record<string, string>,
        cwd: sb.home,
        stderr: "pipe",
      });
      // The server's own account, for the failure message: what it wrote, and which processes of
      // this sandbox were alive when the call failed.
      let stderr = "";
      transport.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      const explain = (step: string, error: unknown) => {
        const left = [...(readProcTable()?.values() ?? [])]
          .filter((p) => p.command.includes(sb.home))
          .map((p) => `${p.pid} ${p.command.slice(0, 160)}`);
        return new Error(
          `${step} ${path}: ${(error as Error).message}\nsandbox processes:\n${left.join("\n")}\nserver stderr (last 8000 characters):\n${stderr.slice(-8000)}`,
        );
      };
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
        return /- Page Title: (.*)/.exec(text)?.[1]?.trim();
      } finally {
        await transport.close();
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

    it("keeps it with keepSessionCookies, and the restored blank tabs do not pile up", async () => {
      const seen = await restarts("kept", sessionCookieArgs({ keepSessionCookies: true }));
      expect(seen.map((s) => s.cookies)).toEqual([[], ["sid"], ["sid"]]);
      // The restored pages stay, as in a person's Chrome; the blank tab each launch opens does not come back.
      expect(seen.map((s) => s.tabs)).toEqual([1, 1, 2]);
    }, 90_000);
  },
);
