import { describe, expect, it } from "vitest";
import { type ProfileLockReads, profileInUse, profileLocked } from "../src/engine.js";
import type { ProfileChrome } from "../src/lifecycle.js";

const dir = "C:\\profiles\\work";
const identity = { id: "work", env: {} };
const ended: ProfileChrome = { pid: 4242, pgid: 4242, leaderAlive: false, owner: "orphan" };
const running: ProfileChrome = { ...ended, leaderAlive: true, owner: "other" };

/** Reads where the lock stays until `ending` says it went; counts the calls. */
function reads(over: Partial<ProfileLockReads> & { gone?: boolean } = {}) {
  let locked = true;
  const calls = { isLocked: 0, waitForEnding: 0 };
  const given: Partial<ProfileLockReads> = {
    isLocked: () => {
      calls.isLocked++;
      return locked;
    },
    waitForEnding: async () => {
      calls.waitForEnding++;
      if (over.gone) locked = false;
      return over.gone ?? false;
    },
    find: () => ended,
    platform: "win32",
    checkMs: 0,
    ...over,
  };
  return { given, calls };
}

describe("profileLocked", () => {
  it("waits for an ended Chrome after its five checks, and launches once the lock goes", async () => {
    const { given, calls } = reads({ gone: true });
    expect(await profileLocked(dir, given)).toBe(false);
    expect(calls).toEqual({ isLocked: 5, waitForEnding: 1 });
  });

  it("is still locked when the wait ends with the lock held", async () => {
    const { given, calls } = reads({ gone: false });
    expect(await profileLocked(dir, given)).toBe(true);
    expect(calls).toEqual({ isLocked: 6, waitForEnding: 1 });
  });

  it("does not wait when a check finds the profile free", async () => {
    const { given, calls } = reads({ isLocked: () => false });
    expect(await profileLocked(dir, given)).toBe(false);
    expect(calls.waitForEnding).toBe(0);
  });
});

describe("profileInUse", () => {
  it("names a Chrome that has ended on Windows as still shutting down", () => {
    expect(profileInUse(identity, dir, { find: () => ended, platform: "win32" }).message).toBe(
      'browser identity "work" is held by a Chrome that has ended and is still shutting down (pid 4242). Try again in a moment.',
    );
  });

  it("keeps the in-use message for a running Chrome, and off Windows", () => {
    for (const [chrome, platform] of [
      [running, "win32"],
      [ended, "linux"],
    ] as const)
      expect(profileInUse(identity, dir, { find: () => chrome, platform }).message).toMatch(
        /^browser identity "work" is in use by a Chrome that turno-browser-mcp did not start \(pid 4242\)/,
      );
  });
});
