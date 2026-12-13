import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxProcesses, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";

/**
 * The cleanup every Chrome test ends with. A browser being killed can start a process after the
 * cleanup read the process table: here a parent that names the sandbox starts a child that names
 * it every 20 ms, so a child starts between the table read and the parent's kill.
 */

let home: string | undefined;
let parent: ChildProcess | undefined;

afterEach(() => {
  parent?.kill("SIGKILL");
  // Whatever is left, so a failing run does not leave processes behind.
  if (home)
    for (const p of sandboxProcesses(home))
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {}
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

describe("stopSandboxProcesses", () => {
  it("kills a process the sandbox's processes start while they are being killed", async () => {
    home = mkdtempSync(join(tmpdir(), "turno-cleanup-"));
    // Each child runs until it is killed; it is detached, so it does not end with its parent.
    const child = `setInterval(() => {}, 1000)`;
    const starter = `const { spawn } = require("node:child_process");
setInterval(() => spawn(process.execPath, ["-e", ${JSON.stringify(child)}, process.argv[1]], { detached: true, stdio: "ignore", windowsHide: true }).unref(), 20);`;
    parent = spawn(process.execPath, ["-e", starter, home], { stdio: "ignore", windowsHide: true });
    expect(await waitFor(() => sandboxProcesses(home!).length >= 3, 10_000)).toBe(true);
    await stopSandboxProcesses(home, 5_000);
    expect(sandboxProcesses(home)).toEqual([]);
  }, 30_000);
});
