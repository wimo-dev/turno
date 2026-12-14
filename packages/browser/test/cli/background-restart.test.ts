import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import type { BackgroundState } from "../../src/background-state.js";
import { backgroundCommand } from "../../src/cli/background.js";
import { ctx, fakeIo, real } from "./helpers.js";

afterEach(() => void vi.useRealTimers());

const old = { v: 1, pid: 3131, identity: "school", version: "0.0.0", startedAt: "2026-12-13T10:00:00.000Z" };
const state = { ...old, idleMs: 420_000, headless: true, transport: "socket", socket: "s" } as BackgroundState;

/**
 * `background restart` against fake server functions. The first start finds `startedAgain` (the
 * stopped server, as right after a SIGKILL, or another one); the stopped server stays found until
 * `goneAfter` ms, or for good when it is undefined.
 */
async function restartWith(startedAgain: (old: BackgroundState) => BackgroundState, goneAfter?: number) {
  let gone = false;
  const starts: string[][] = [];
  const api: BrowserFunctions = {
    ...(await real()),
    backgroundStatus: () => (gone ? undefined : state),
    stopBackground: async () => true,
    startBackground: async (_id, options) => {
      starts.push(options?.args ?? []);
      if (starts.length > 1) return { state: { ...state, pid: 4242, version: "9.9.9" }, started: true };
      if (goneAfter !== undefined) setTimeout(() => void (gone = true), goneAfter);
      return { state: startedAgain(state), started: false };
    },
  };
  const io = fakeIo({});
  return { run: backgroundCommand(ctx(api)).run(["restart", "school"], io), io, starts };
}

describe("background restart", () => {
  it("waits for an old server still found after its stop, then starts with the same settings", async () => {
    const { run, io, starts } = await restartWith((s) => s, 200);
    expect(await run).toBe(0);
    expect(starts).toEqual([
      ["--background-idle", "420s", "--headless"],
      ["--background-idle", "420s", "--headless"],
    ]);
    expect(io.lines.join("\n")).toContain(
      `pid ${old.pid} (turno-browser 0.0.0) stopped, pid 4242 (turno-browser 9.9.9) runs`,
    );
  });

  it("takes a server with the old pid and another start time for another one", async () => {
    const { run, io, starts } = await restartWith((s) => ({ ...s, startedAt: "2026-12-13T10:05:00.000Z" }));
    expect(await run).toBe(0);
    expect(starts).toHaveLength(1);
    expect(io.lines.join("\n")).toMatch(/stopped, and another one, .* started meanwhile/);
  });

  it("fails when the stopped server is still found 10 s later, and starts no other", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { run, starts } = await restartWith((s) => s);
    const failed = expect(run).rejects.toThrow(
      `the background server of "school" (pid ${old.pid}) was stopped and has not exited 10 s later`,
    );
    await vi.advanceTimersByTimeAsync(10_100);
    await failed;
    expect(starts).toHaveLength(1);
  });
});
