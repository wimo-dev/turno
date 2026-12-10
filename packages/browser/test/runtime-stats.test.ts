import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ProcTable } from "turno-core/process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { identityStateDir } from "../src/ids.js";
import {
  type BrowserStats,
  RuntimeReport,
  parsePsRss,
  procKb,
  processTree,
  readServerStats,
  serverViews,
  treeMemory,
} from "../src/runtime-stats.js";
import { expectMode, type Sandbox, sandbox } from "./helpers/sandbox.js";

/** What a running server reports for `status`, and the memory of its process tree. */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const table = (rows: [pid: number, ppid: number][]): ProcTable =>
  new Map(rows.map(([pid, ppid]) => [pid, { pid, ppid, pgid: pid, command: "x" }]));

// A server (10) with a Chrome (20) and its zygote (21) and renderer (22); 30 is another program.
const TREE = table([
  [1, 0],
  [10, 1],
  [20, 10],
  [21, 20],
  [22, 21],
  [30, 1],
]);

const browser = (over: Partial<BrowserStats> = {}): BrowserStats => ({
  engine: "chrome",
  pid: 20,
  launchedAt: "2026-12-01T10:00:00.000Z",
  launchMs: 1200,
  pages: { open: 1, parked: 0 },
  lastNavigationAt: null,
  ...over,
});

describe("process tree memory", () => {
  it("walks the tree under a pid, the pid first", () => {
    expect(processTree(10, TREE)).toEqual([10, 20, 21, 22]);
    expect(processTree(22, TREE)).toEqual([22]);
  });

  it("reads kB lines of /proc files and ps rss output", () => {
    expect(procKb("Rss:  2048 kB\nPss:     1024 kB\n", "Pss")).toBe(1024 * 1024);
    expect(procKb("VmRSS:\t  300 kB\n", "VmRSS")).toBe(300 * 1024);
    expect(procKb("Rss: 1 kB\n", "Pss")).toBeUndefined();
    expect(parsePsRss("   10  1000\n 20 2000\nbad\n")).toEqual(
      new Map([
        [10, 1000 * 1024],
        [20, 2000 * 1024],
      ]),
    );
  });

  it("sums PSS on Linux, server apart from the browser", () => {
    const pss: Record<number, number> = { 10: 100, 20: 300, 21: 50, 22: 200 };
    const readProc = (path: string) => {
      const pid = Number(path.split("/")[2]);
      if (path.endsWith("smaps_rollup")) return `Rss: 1 kB\nPss: ${pss[pid]! * 1024} kB\n`;
      throw new Error("not read");
    };
    expect(treeMemory(10, { platform: "linux", table: TREE, readProc })).toEqual({
      metric: "pss",
      totalBytes: 650 * 1024 ** 2,
      serverBytes: 100 * 1024 ** 2,
      browserBytes: 550 * 1024 ** 2,
      processes: 4,
    });
  });

  it("leaves out a process that exited or is a zombie", () => {
    const readProc = (path: string) => {
      const pid = Number(path.split("/")[2]);
      if (pid === 21) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return pid === 22 ? "" : `Pss: ${pid * 1024} kB\n`;
    };
    expect(treeMemory(10, { platform: "linux", table: TREE, readProc })).toMatchObject({
      metric: "pss",
      totalBytes: 30 * 1024 ** 2,
      processes: 2,
    });
  });

  it("falls back to RSS on Linux when a process does not give PSS", () => {
    const readProc = (path: string) => {
      const pid = Number(path.split("/")[2]);
      if (path.endsWith("smaps_rollup")) {
        if (pid === 21) throw Object.assign(new Error("not allowed"), { code: "EACCES" });
        return "Pss: 1 kB\n";
      }
      if (pid === 22) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return `VmRSS: ${pid * 1024} kB\n`;
    };
    expect(treeMemory(10, { platform: "linux", table: TREE, readProc })).toMatchObject({
      metric: "rss",
      totalBytes: (10 + 20 + 21) * 1024 ** 2,
      processes: 3,
    });
  });

  it("uses ps RSS on macOS, keeps what ps printed when a pid is gone, and measures nothing on Windows", () => {
    const psRss = (pids: number[]) => pids.map((p) => `${p} ${p * 1024}`).join("\n");
    expect(treeMemory(10, { platform: "darwin", table: TREE, psRss })).toMatchObject({
      metric: "rss",
      totalBytes: (10 + 20 + 21 + 22) * 1024 ** 2,
      serverBytes: 10 * 1024 ** 2,
      processes: 4,
    });
    const partial = () => {
      throw Object.assign(new Error("exit 1"), { stdout: "10 1024\n20 2048\n" });
    };
    expect(treeMemory(10, { platform: "darwin", table: TREE, psRss: partial })).toMatchObject({
      totalBytes: 3 * 1024 ** 2,
      processes: 2,
    });
    expect(treeMemory(10, { platform: "win32", table: TREE })).toBeUndefined();
    expect(treeMemory(99, { platform: "linux", table: TREE, readProc: () => "" })).toBeUndefined();
  });
});

describe("runtime report", () => {
  const dir = () => join(identityStateDir("work", sb.env), "servers");

  it("writes one private file per server, rewrites it only on a change, and removes it", () => {
    const report = new RuntimeReport("work", sb.env, 4242, () => Date.parse("2026-12-01T10:05:00.000Z"));
    const key = {};
    report.set(key, browser());
    const file = join(dir(), "4242.json");
    expectMode(file, 0o600);
    expectMode(dir(), 0o700);
    const alive = (pid: number) => pid === 4242;
    expect(readServerStats("work", sb.env, alive)).toEqual([
      expect.objectContaining({ v: 1, pid: 4242, browsers: [browser()], updatedAt: "2026-12-01T10:05:00.000Z" }),
    ]);
    const before = statSync(file).mtimeMs;
    report.set(key, browser());
    expect(statSync(file).mtimeMs).toBe(before);
    report.set(key, browser({ pages: { open: 2, parked: 1 }, lastNavigationAt: "2026-12-01T10:04:00.000Z" }));
    expect(readServerStats("work", sb.env, alive)[0]!.browsers[0]).toMatchObject({
      pages: { open: 2, parked: 1 },
      lastNavigationAt: "2026-12-01T10:04:00.000Z",
    });
    report.delete(key);
    expect(readServerStats("work", sb.env, alive)[0]!.browsers).toEqual([]);
    report.remove();
    expect(existsSync(file)).toBe(false);
  });

  it("drops the report of a server that is gone", () => {
    new RuntimeReport("work", sb.env, 4242).set({}, browser());
    new RuntimeReport("work", sb.env, 4343).set({}, browser({ engine: "lightpanda" }));
    expect(readServerStats("work", sb.env, (pid) => pid === 4343).map((s) => s.pid)).toEqual([4343]);
    expect(readdirSync(dir())).toEqual(["4343.json"]);
    expect(readServerStats("nobody", sb.env)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "drops a report whose pid now belongs to a process that started after the server",
    () => {
      // This test's own process, alive, but started long after a server of 2001 wrote the report.
      new RuntimeReport("work", sb.env, process.pid, () => Date.parse("2001-01-01T00:00:00.000Z")).set({}, browser());
      expect(readServerStats("work", sb.env)).toEqual([]);
      expect(readdirSync(dir())).toEqual([]);
      // The same pid with its real start is the server.
      new RuntimeReport("work", sb.env, process.pid).set({}, browser());
      expect(readServerStats("work", sb.env).map((s) => s.pid)).toEqual([process.pid]);
    },
  );

  it("measures each server's memory when it is read", () => {
    new RuntimeReport("work", sb.env, process.pid).set({}, browser({ pid: null }));
    const [view] = serverViews("work", sb.env);
    expect(view!.pid).toBe(process.pid);
    if (process.platform === "linux" || process.platform === "darwin") {
      expect(view!.memory!.serverBytes).toBeGreaterThan(0);
      expect(view!.memory!.metric).toBe(process.platform === "linux" ? "pss" : "rss");
    } else expect(view!.memory).toBeNull();
  });
});
