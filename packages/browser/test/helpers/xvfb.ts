import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * A virtual X display of its own for a test that needs Chrome with a window (some code runs only
 * then), on Linux where `Xvfb` is installed; undefined elsewhere, and the test is skipped.
 */
export interface Display {
  /** The `DISPLAY` value, like `:91`. */
  display: string;
  stop(): void;
}

export function xvfbMissing(): string | undefined {
  if (process.platform !== "linux") return "a window needs Xvfb, on Linux only";
  if (spawnSync("Xvfb", ["-help"], { stdio: "ignore" }).error) {
    // CI's Linux runners have it: there, a missing Xvfb would drop these tests without a word.
    if (process.env.CI)
      throw new Error("Xvfb is not installed: the tests that need a window cannot run on this Linux CI");
    return "Xvfb is not installed";
  }
  return undefined;
}

export async function startXvfb(): Promise<Display> {
  for (let n = 90 + Math.floor(Math.random() * 400); ; n++) {
    if (existsSync(`/tmp/.X11-unix/X${n}`) || existsSync(`/tmp/.X${n}-lock`)) continue;
    const child: ChildProcess = spawn("Xvfb", [`:${n}`, "-screen", "0", "1280x800x24", "-nolisten", "tcp"], {
      stdio: "ignore",
    });
    let exited = false;
    child.once("exit", () => {
      exited = true;
    });
    // Ready once its socket exists; a display number taken meanwhile makes it exit: try the next.
    for (let i = 0; i < 100 && !exited && !existsSync(`/tmp/.X11-unix/X${n}`); i++)
      await new Promise((r) => setTimeout(r, 50));
    if (exited) continue;
    if (!existsSync(`/tmp/.X11-unix/X${n}`)) {
      child.kill("SIGKILL");
      throw new Error(`Xvfb :${n} did not start within 5 s`);
    }
    return { display: `:${n}`, stop: () => child.kill("SIGTERM") };
  }
}
