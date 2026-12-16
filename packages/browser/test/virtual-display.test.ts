import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ProcTable } from "turno-core/process";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type VirtualDisplay,
  findTurnoXvfbs,
  findXvfb,
  startVirtualDisplay,
  sweepOrphanXvfbs,
  virtualDisplaySkip,
  virtualDisplayMode,
  xauthorityEntry,
} from "../src/virtual-display.js";
import { htmlPages } from "./helpers/html-pages.js";
import { alive, chromeUnavailable, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

// Pages with given markup, each on an origin of its own.
const pages = await htmlPages();
afterAll(() => pages.close());

/** The virtual display a server starts for a headed Chrome on a Linux machine without one. */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

describe("virtual display: when", () => {
  it("is auto by default, on with the flag or TURNO_BROWSER_VIRTUAL_DISPLAY, off when it says so", () => {
    for (const v of [undefined, "", "auto"])
      expect(virtualDisplayMode({ TURNO_BROWSER_VIRTUAL_DISPLAY: v })).toBe("auto");
    expect(virtualDisplayMode({ TURNO_BROWSER_VIRTUAL_DISPLAY: "off" }, true)).toBe("on");
    for (const v of ["on", "1", "true", " ON "])
      expect(virtualDisplayMode({ TURNO_BROWSER_VIRTUAL_DISPLAY: v })).toBe("on");
    for (const v of ["off", "0", "false"]) expect(virtualDisplayMode({ TURNO_BROWSER_VIRTUAL_DISPLAY: v })).toBe("off");
  });

  it("starts only on Linux, without a display, for a headed server", () => {
    expect(virtualDisplaySkip("linux", {}, false)).toBeUndefined();
    expect(virtualDisplaySkip("darwin", {}, false)).toMatch(/only Linux/);
    expect(virtualDisplaySkip("linux", { DISPLAY: ":0" }, false)).toBe("DISPLAY is :0");
    expect(virtualDisplaySkip("linux", { WAYLAND_DISPLAY: "wayland-0" }, false)).toMatch(/WAYLAND_DISPLAY/);
    expect(virtualDisplaySkip("linux", {}, true)).toMatch(/headless/);
  });

  // Xvfb is a Linux and macOS (XQuartz) binary; Windows has no user ids to own a folder either.
  const posix = process.platform !== "win32";

  it.skipIf(!posix)("finds Xvfb on PATH or at TURNO_XVFB_PATH, an absolute path only", () => {
    sb.write("bin/Xvfb", "#!/bin/sh\n");
    execFileSync("chmod", ["+x", join(sb.home, "bin", "Xvfb")]);
    expect(findXvfb({ PATH: join(sb.home, "bin") })).toBe(join(sb.home, "bin", "Xvfb"));
    expect(findXvfb({ PATH: "", TURNO_XVFB_PATH: join(sb.home, "bin", "Xvfb") })).toBe(join(sb.home, "bin", "Xvfb"));
    expect(findXvfb({ PATH: join(sb.home, "bin"), TURNO_XVFB_PATH: "bin/Xvfb" })).toBeUndefined();
    expect(findXvfb({ PATH: "" })).toBeUndefined();
  });

  it("writes a cookie that matches every display, as xauth does", () => {
    const cookie = Buffer.alloc(16, 0xab);
    const entry = xauthorityEntry(cookie);
    expect(entry.readUInt16BE(0)).toBe(0xffff);
    expect(entry.subarray(2, 6)).toEqual(Buffer.from([0, 0, 0, 0]));
    expect(entry.subarray(6, 8).readUInt16BE(0)).toBe(18);
    expect(entry.subarray(8, 26).toString()).toBe("MIT-MAGIC-COOKIE-1");
    expect(entry.subarray(26, 28).readUInt16BE(0)).toBe(16);
    expect(entry.subarray(28)).toEqual(cookie);
  });

  it("tells turno's Xvfb apart, and one whose server is gone", () => {
    const table: ProcTable = new Map(
      [
        { pid: 1, ppid: 0, command: "/sbin/init" },
        { pid: 10, ppid: 1, command: "node turno-browser-mcp" },
        {
          pid: 11,
          ppid: 10,
          command: "/usr/bin/Xvfb -displayfd 3 -auth /tmp/turno-xvfb-a1/auth -nolisten tcp -screen 0 1920x1080x24",
        },
        {
          pid: 12,
          ppid: 1,
          command: "/usr/bin/Xvfb -displayfd 3 -auth /tmp/turno-xvfb-b2/auth -nolisten tcp -screen 0 1920x1080x24",
        },
        { pid: 13, ppid: 1, command: "Xvfb :99 -auth /home/me/.Xauthority -screen 0 1280x800x24" },
        // A TMPDIR with a space in it.
        {
          pid: 14,
          ppid: 1,
          command:
            "/usr/bin/Xvfb -displayfd 3 -auth /tmp/my temp/turno-xvfb-c3/auth -nolisten tcp -screen 0 1920x1080x24",
        },
      ].map((p) => [p.pid, { ...p, pgid: p.pid }]),
    );
    expect(findTurnoXvfbs(table, () => undefined)).toEqual([
      { pid: 11, orphan: false, dir: "/tmp/turno-xvfb-a1" },
      { pid: 12, orphan: true, dir: "/tmp/turno-xvfb-b2" },
      { pid: 14, orphan: true, dir: "/tmp/my temp/turno-xvfb-c3" },
    ]);
    // The owner file: a server that is PID 1 (a container) keeps its Xvfb (b2). A live parent keeps it
    // whatever the owner says (a1: a container's server seen from the host); a reused owner pid (10,
    // alive) does not keep an Xvfb whose parent is init (c3).
    const owners: Record<string, number> = {
      "/tmp/turno-xvfb-a1": 99,
      "/tmp/turno-xvfb-b2": 1,
      "/tmp/my temp/turno-xvfb-c3": 10,
    };
    expect(findTurnoXvfbs(table, (dir) => owners[dir]).map((x) => x.orphan)).toEqual([false, false, true]);
  });

  it.skipIf(!posix)("stops only an orphan of this user's, and removes its folder", async () => {
    sb.write("tmp/turno-xvfb-mine/auth", "");
    // An unreadable owner file is ignored; a server that is PID 1 keeps its Xvfb.
    sb.write("tmp/turno-xvfb-mine/owner", "1x");
    sb.write("tmp/turno-xvfb-init/auth", "");
    sb.write("tmp/turno-xvfb-init/owner", "1");
    const cmd = (dir: string) =>
      `Xvfb -displayfd 3 -auth ${sb.home}/tmp/${dir}/auth -nolisten tcp -screen 0 1920x1080x24`;
    const table: ProcTable = new Map(
      [
        { pid: 1, ppid: 0, command: "/sbin/init" },
        { pid: 21, ppid: 1, command: cmd("turno-xvfb-mine") },
        { pid: 22, ppid: 1, command: cmd("turno-xvfb-theirs") },
        { pid: 23, ppid: 1, command: cmd("turno-xvfb-init") },
      ].map((p) => [p.pid, { ...p, pgid: p.pid }]),
    );
    const signalled: number[] = [];
    const swept = await sweepOrphanXvfbs({
      table,
      signal: (pid) => signalled.push(pid),
      alive: () => false,
      platform: "linux",
    });
    expect(swept).toEqual([{ pid: 21, action: "exited" }]);
    expect(signalled).toEqual([21]);
    expect(existsSync(join(sb.home, "tmp", "turno-xvfb-mine"))).toBe(false);
  });
});

const xvfb = process.platform === "linux" && process.env.TURNO_SKIP_XVFB !== "1" ? findXvfb() : undefined;
const xdpyinfo = (env: NodeJS.ProcessEnv) =>
  spawnSync("xdpyinfo", [], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 10_000 });

describe.skipIf(!xvfb)(
  `virtual display with a real Xvfb${xvfb ? "" : " (skipped: Xvfb not found or not Linux)"}`,
  () => {
    let vd: VirtualDisplay | undefined;
    afterEach(() => vd?.stop());

    it("starts on a free display that only the cookie opens, and stops with its folder", async () => {
      vd = await startVirtualDisplay({ xvfb: xvfb!, env: sb.env });
      expect(vd.display).toMatch(/^:\d+$/);
      expect(statSync(vd.xauthority).mode & 0o777).toBe(0o600);
      expect(statSync(join(vd.xauthority, "..")).mode & 0o077).toBe(0);
      expect(readFileSync(join(vd.xauthority, "..", "owner"), "utf8")).toBe(String(process.pid));
      expect(readFileSync(`/proc/${vd.pid}/cmdline`, "utf8")).toContain("tcp");
      const withCookie = xdpyinfo({ DISPLAY: vd.display, XAUTHORITY: vd.xauthority });
      if (withCookie.error === undefined) {
        expect(withCookie.status, withCookie.stderr).toBe(0);
        expect(withCookie.stdout).toMatch(/dimensions:\s+1920x1080/);
        const without = xdpyinfo({ DISPLAY: vd.display, XAUTHORITY: join(sb.home, "none") });
        expect(without.status).not.toBe(0);
      }
      const { pid, xauthority } = vd;
      vd.stop();
      expect(await waitFor(() => !alive(pid), 10_000)).toBe(true);
      expect(existsSync(xauthority)).toBe(false);
    }, 30_000);

    it("fails loudly when Xvfb cannot start", async () => {
      await expect(startVirtualDisplay({ xvfb: "/bin/false", env: sb.env })).rejects.toThrow(
        /Xvfb exited before it was ready/,
      );
    });
  },
);

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const chrome = xvfb ? chromeUnavailable() : "Xvfb not found or not Linux";

describe.skipIf(chrome !== undefined)(
  `a server's own virtual display with a real Chrome${chrome ? ` (skipped: ${chrome})` : ""}`,
  () => {
    const running: StdioClientTransport[] = [];
    afterEach(async () => {
      for (const t of running.splice(0)) await t.close().catch(() => {});
      await stopSandboxProcesses(sb.home);
    });

    it("runs a headed Chrome without DISPLAY by default, and stops its Xvfb when the server exits", async () => {
      const { DISPLAY: _d, WAYLAND_DISPLAY: _w, XAUTHORITY: _x, ...env } = sb.env as Record<string, string>;
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin],
        env: { ...env, TMPDIR: sb.home, TURNO_BROWSER_VIRTUAL_DISPLAY: "auto" },
        cwd: sb.home,
        stderr: "pipe",
      });
      running.push(transport);
      let stderr = "";
      transport.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      const client = new Client({ name: "virtual-display-test", version: "0.0.0" });
      await client.connect(transport);
      await client.callTool({ name: "browser_navigate", arguments: { url: pages.url("<title>v</title>") } });
      const res = await client.callTool({
        name: "browser_evaluate",
        arguments: { function: "() => navigator.userAgent + ' ' + screen.width + 'x' + screen.height" },
      });
      const text = ((res.content as { text?: string }[])[0]?.text ?? "") as string;
      expect(text).not.toContain("HeadlessChrome");
      expect(text).toContain("1920x1080");
      const pid = Number(/virtual display :\d+ \(Xvfb pid (\d+)\)/.exec(stderr)?.[1]);
      expect(pid, stderr).toBeGreaterThan(0);
      expect(alive(pid)).toBe(true);
      await running.pop()!.close();
      expect(await waitFor(() => !alive(pid), 15_000)).toBe(true);
    }, 90_000);

    it("runs headless by default where Xvfb is missing, and says so", async () => {
      const { DISPLAY: _d, WAYLAND_DISPLAY: _w, ...env } = sb.env as Record<string, string>;
      const missing = { ...env, TURNO_BROWSER_VIRTUAL_DISPLAY: "auto", TURNO_XVFB_PATH: join(sb.home, "no-xvfb") };
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin],
        env: missing,
        stderr: "pipe",
      });
      running.push(transport);
      const stderr: Buffer[] = [];
      transport.stderr?.on("data", (d: Buffer) => stderr.push(d));
      const client = new Client({ name: "virtual-display-test", version: "0.0.0" });
      await client.connect(transport);
      const url = pages.url("<title>h</title>");
      expect((await client.callTool({ name: "browser_navigate", arguments: { url } })).isError).toBeFalsy();
      expect(Buffer.concat(stderr).toString()).toContain("no display and no Xvfb, so Chrome runs headless");
    }, 90_000);
  },
);
