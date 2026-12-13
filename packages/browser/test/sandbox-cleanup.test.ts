import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxProcesses, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";

/**
 * The cleanup every Chrome test ends with. A browser being killed can start a process after the
 * cleanup read the process table. The cleanup's first look runs before it first waits, so a
 * process started right after the call is one that look did not see.
 */

let home: string | undefined;
const started: ChildProcess[] = [];

/** A process that names the sandbox on its command line and runs until it is killed. */
function sandboxProcess(dir: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", dir], {
    stdio: "ignore",
    windowsHide: true,
  });
  started.push(child);
  return child;
}

afterEach(() => {
  // Whatever is left, so a failing run does not leave processes behind.
  for (const child of started.splice(0)) child.kill("SIGKILL");
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

describe("stopSandboxProcesses", () => {
  it("kills a process that starts after its first look at the process table", async () => {
    home = mkdtempSync(join(tmpdir(), "turno-cleanup-"));
    const first = sandboxProcess(home);
    expect(await waitFor(() => sandboxProcesses(home!).some((p) => p.pid === first.pid), 10_000)).toBe(true);
    const stopping = stopSandboxProcesses(home);
    const late = sandboxProcess(home);
    await stopping;
    expect(sandboxProcesses(home)).toEqual([]);
    expect(late.pid).toBeDefined();
  }, 30_000);
});
