import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { identityStateDir } from "../src/ids.js";
import { parsePermissions, permissionProblems, permissionsEngineClash } from "../src/permissions.js";
import { readIdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * identity.json `permissions`: what the identity's sites may use without asking. The rules, and
 * against a real Google Chrome (headless) through the built server, what a page reads.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

describe("permissions in identity.json", () => {
  it("takes deny or ask for every site and a grant for named sites, and writes format 15", () => {
    expect(
      permissionProblems({ notifications: "deny", clipboard: { grant: ["https://docs.example"] }, camera: "ask" }),
    ).toEqual([]);
    expect(permissionProblems({ usb: "deny" })[0]).toMatch(/permissions\.usb is not a permission turno sets/);
    expect(permissionProblems({ geolocation: "allow" })).toEqual([
      'permissions.geolocation must be "deny", "ask" or { "grant": ["https://maps.example"] }',
    ]);
    // A grant for every site would let any page the agent opens read the clipboard.
    expect(permissionProblems({ clipboard: "grant" })[0]).toMatch(/"grant" must name its sites/);
    expect(permissionProblems({ geolocation: { grant: ["maps.example"] } })[0]).toMatch(
      /"maps.example" is not a site like https:\/\/maps.example/,
    );
    expect(permissionProblems({ geolocation: { grant: [] } })[0]).toMatch(/must be "deny", "ask" or/);
    expect(permissionProblems(["notifications"])[0]).toMatch(/permissions must be an object/);
    writeIdentitySettings("app", { permissions: { notifications: "deny" } }, sb.env);
    expect(readIdentitySettings("app", sb.env)).toMatchObject({ version: 15, permissions: { notifications: "deny" } });
    expect(() => writeIdentitySettings("app", { attach: "auto" }, sb.env)).toThrow(
      /permissions does not go with attach/,
    );
    expect(() => writeIdentitySettings("app", { engine: "lightpanda" }, sb.env)).toThrow(
      /permissions does not go with engine "lightpanda"/,
    );
  });

  it("merges name=state pairs into the current ones; default gives a name back to the profile", () => {
    expect(parsePermissions("notifications=deny, geolocation=grant@https://maps.example", undefined)).toEqual({
      notifications: "deny",
      geolocation: { grant: ["https://maps.example"] },
    });
    // Another grant adds its site.
    expect(
      parsePermissions("geolocation=grant@https://b.example:8443/", {
        geolocation: { grant: ["https://maps.example"] },
      }),
    ).toEqual({ geolocation: { grant: ["https://maps.example", "https://b.example:8443"] } });
    expect(
      parsePermissions("geolocation=default", {
        notifications: "deny",
        geolocation: { grant: ["https://maps.example"] },
      }),
    ).toEqual({ notifications: "deny" });
    expect(() => parsePermissions("clipboard=grant", undefined)).toThrow(/must name its site/);
    expect(() => parsePermissions("clipboard=grant@maps", undefined)).toThrow(/not a site like/);
    expect(parsePermissions("notifications=default", { notifications: "deny" })).toBeNull();
    expect(parsePermissions("default", { notifications: "deny" })).toBeNull();
    expect(() => parsePermissions("notifications", undefined)).toThrow(/takes name=state pairs/);
  });

  it("refuses to start an engine that would leave them unset", () => {
    const set = { notifications: "deny" as const };
    expect(permissionsEngineClash("chrome", set)).toBeUndefined();
    expect(permissionsEngineClash("lightpanda", undefined)).toBeUndefined();
    expect(permissionsEngineClash("lightpanda", set)).toMatch(/does not go with the lightpanda engine/);
    expect(permissionsEngineClash("attach", set)).toMatch(/does not go with attach mode/);
    expect(permissionsEngineClash("upstream", set)).toMatch(/a browser turno does not launch itself/);
  });
});

async function site(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<title>app</title><p>app</p>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  // localhost: a secure context, where the permission APIs exist.
  return { url: `http://localhost:${port}/`, close: () => new Promise((r) => server.close(() => r())) };
}

const STATES =
  "async () => [await navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state), await Promise.race([Notification.requestPermission(), new Promise((r) => setTimeout(() => r('waiting'), 3000))])].join(' ')";
/** Where the page is told it is (identity.json `geolocation`), or the error's code. */
const LOCATED =
  "() => new Promise((done) => navigator.geolocation.getCurrentPosition((p) => done('at ' + p.coords.latitude + ',' + p.coords.longitude), (e) => done('error ' + e.code), { timeout: 5000 }))";

async function states(url: string, function_ = STATES): Promise<string> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "app", "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "permissions", version: "0.0.0" });
  await client.connect(transport);
  try {
    await client.callTool({ name: "browser_navigate", arguments: { url } });
    const res = await client.callTool(
      {
        name: "browser_evaluate",
        arguments: { function: function_ },
      },
      undefined,
      { timeout: 60_000 },
    );
    return (res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
  } finally {
    await transport.close();
    await stopSandboxProcesses(sb.home);
  }
}

describe.skipIf(reason !== undefined)(
  reason ? `permissions on a real Chrome (skipped: ${reason})` : "permissions on a real Chrome",
  () => {
    it("gives the sites what identity.json says, a grant only to the sites it names, and ask takes it back", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const origin = new URL(web.url).origin;
      writeIdentitySettings(
        "app",
        { permissions: { geolocation: "deny", notifications: { grant: [origin] } } },
        sb.env,
      );
      expect(await states(web.url)).toContain('"denied granted"');
      writeIdentitySettings(
        "app",
        { permissions: { geolocation: { grant: [origin] }, notifications: "deny" } },
        sb.env,
      );
      expect(await states(web.url)).toContain('"granted denied"');
      // The same page on another host name is another site: the grant does not reach it.
      writeIdentitySettings("app", { permissions: { geolocation: { grant: ["http://localhost:1"] } } }, sb.env);
      expect(await states(web.url)).toMatch(/"prompt /);
      writeIdentitySettings("app", { permissions: { geolocation: "ask" } }, sb.env);
      expect(await states(web.url)).toMatch(/"prompt /);
    }, 180_000);

    it("tells a granted site the identity's geolocation or the proxy's exit, and denies it with no exit point", async () => {
      // The site is the identity's proxy too: it answers every page and closes a CONNECT, so an
      // exit lookup through it fails without going online.
      const web = await site();
      onTestFinished(() => web.close());
      const origin = new URL(web.url).origin;
      const permissions = { geolocation: { grant: [origin] } };
      writeIdentitySettings("app", { permissions, geolocation: { latitude: 10.5, longitude: 20.25 } }, sb.env);
      expect(await states(web.url, LOCATED)).toContain("at 10.5,20.25");
      writeIdentitySettings("app", { geolocation: "exit", proxy: { server: origin } }, sb.env);
      const dir = identityStateDir("app", sb.env);
      mkdirSync(dir, { recursive: true });
      const exit = {
        proxy: origin,
        country: "MX",
        timezone: "America/Mexico_City",
        latitude: 19.43,
        longitude: -99.13,
      };
      writeFileSync(join(dir, "exit-geo.json"), JSON.stringify({ ...exit, checkedAt: Date.now() }));
      expect(await states(web.url, LOCATED)).toContain("at 19.43,-99.13");
      rmSync(join(dir, "exit-geo.json"));
      expect(await states(web.url, LOCATED)).toContain("error 1");
    }, 180_000);

    it("opens no Chrome with a geolocation in a server where browser_run_code_unsafe already ran", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      // One session's browser: browser_close closes it, and the next call launches another.
      writeIdentitySettings("app", { sharing: "session" }, sb.env);
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "--identity", "app", "--headless"],
        env: sb.env as Record<string, string>,
        cwd: sb.home,
        stderr: "pipe",
      });
      running.push(transport);
      const client = new Client({ name: "permissions", version: "0.0.0" });
      await client.connect(transport);
      const text = async (name: string, args: Record<string, unknown>) =>
        ((await client.callTool({ name, arguments: args })).content as { text?: string }[]).map((c) => c.text).join();
      await text("browser_navigate", { url: web.url });
      expect(await text("browser_run_code_unsafe", { code: "async (page) => page.title()" })).toContain("app");
      // Set after the code ran: that code's changes would reach the next Chrome this server opens.
      writeIdentitySettings("app", { geolocation: "exit" }, sb.env);
      await text("browser_close", {});
      expect(await text("browser_navigate", { url: web.url })).toMatch(
        /has a geolocation, and browser_run_code_unsafe ran earlier in this server: .* Restart the server/,
      );
    }, 120_000);
  },
);
