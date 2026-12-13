import { spawn } from "node:child_process";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ProcTableCommand,
  parentIsInit,
  parseProcTable,
  parseWindowsProcTable,
  pidAlive,
  readProcTableWithReason,
  signalProcess,
  treeKillCommand,
} from "../src/process.js";
import { windowsPowerShellEnv } from "../src/secrets.js";

describe("process helpers", () => {
  it("parses ps output with process groups and skips other lines", () => {
    const t = parseProcTable(
      "  1     0     1 /sbin/launchd\n 42     1    42 /Applications/Chrome --user-data-dir=/a b\ngarbage\n",
    );
    expect([...t.keys()]).toEqual([1, 42]);
    expect(t.get(42)).toEqual({ pid: 42, ppid: 1, pgid: 42, command: "/Applications/Chrome --user-data-dir=/a b" });
    expect(parentIsInit(1, t)).toBe(true);
    expect(parentIsInit(42, t)).toBe(false);
    expect(parentIsInit(999, t)).toBe(true);
  });

  it("parses the Windows table, where every process leads its own group", () => {
    const t = parseWindowsProcTable(
      '4\t0\t\r\n900\t12\t"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=C:\\p q\r\nnoise\r\n',
    );
    expect([...t.keys()]).toEqual([4, 900]);
    expect(t.get(900)).toEqual({
      pid: 900,
      ppid: 12,
      pgid: 900,
      command: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=C:\\p q',
    });
    expect(t.get(4)?.command).toBe("");
    expect(parentIsInit(12, t)).toBe(true);
  });

  it("ends a tree with taskkill /T on Windows only", () => {
    expect(treeKillCommand(900, true, "win32")).toEqual({ file: "taskkill.exe", args: ["/PID", "900", "/T", "/F"] });
    expect(treeKillCommand(900, false, "win32")?.args).toEqual(["/PID", "900", "/T"]);
    expect(treeKillCommand(900, true, "darwin")).toBeUndefined();
  });

  it("reads this process from the real process table", () => {
    const read = readProcTableWithReason();
    // No ps here; Windows always has PowerShell.
    if (read.error?.endsWith("was not found") && process.platform !== "win32") return;
    // A failed read says why: a timeout, a missing command, or its exit code and stderr.
    expect(read.error, "the process table could not be read").toBeUndefined();
    expect(read.table?.get(process.pid)?.ppid).toBe(process.ppid);
    expect(read.table?.get(process.pid)?.command).toMatch(/node/i);
  });

  it("says why the process table could not be read", () => {
    const node = (code: string, timeoutMs = 10_000): ProcTableCommand => ({
      file: process.execPath,
      args: ["-e", code],
      env: process.env,
      timeoutMs,
      parse: parseProcTable,
    });
    const name = basename(process.execPath);
    expect(readProcTableWithReason(process.platform, node("setTimeout(() => {}, 30000)", 300)).error).toBe(
      `${name} timed out after 0.3 s`,
    );
    const failing = node(`process.stderr.write("\\nps: illegal option -- w\\nusage: ps"); process.exit(3)`);
    expect(readProcTableWithReason(process.platform, failing).error).toBe(
      `${name} exited with code 3: ps: illegal option -- w`,
    );
    const missing = { ...node(""), file: "turno-no-such-command" };
    expect(readProcTableWithReason(process.platform, missing).error).toBe("turno-no-such-command was not found");
    const read = readProcTableWithReason(process.platform, node(`process.stdout.write("  1  0  1 init\\n")`));
    expect(read.error).toBeUndefined();
    expect(read.table?.get(1)?.command).toBe("init");
  });

  it("tells a live process from a gone one, and signals without throwing", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const pid = child.pid!;
    expect(pidAlive(pid)).toBe(true);
    const exited = new Promise((r) => child.once("exit", r));
    signalProcess(pid, "SIGTERM");
    await exited;
    expect(pidAlive(pid)).toBe(false);
    expect(() => signalProcess(pid, "SIGTERM")).not.toThrow();
  });
});

describe("Windows PowerShell's environment", () => {
  it("fills in SystemRoot that a trimmed environment leaves out, and keeps the caller's", () => {
    expect(windowsPowerShellEnv({ SystemRoot: "D:\\Win", PATH: "x" })).toEqual({ SystemRoot: "D:\\Win", PATH: "x" });
    expect(windowsPowerShellEnv({ SYSTEMROOT: "E:\\W" }).SystemRoot).toBe("E:\\W");
  });
});
