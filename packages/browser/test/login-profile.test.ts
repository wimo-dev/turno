import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addIdentity, identityDir } from "../src/identities.js";
import type { ProcTable } from "../src/lifecycle.js";
import { loginIdentity } from "../src/login.js";
import { writeIdentitySettings } from "../src/settings.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `loginIdentity` checks the profile with `ensureProfileFree`, read here as on Windows through a
 * process table and a lockfile given to it, so it runs on every system.
 */
const windows = vi.hoisted(() => ({ reads: undefined as Record<string, unknown> | undefined }));
vi.mock("../src/lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lifecycle.js")>();
  return {
    ...actual,
    ensureProfileFree: (...[id, env, opts]: Parameters<typeof actual.ensureProfileFree>) =>
      actual.ensureProfileFree(id, env, { ...opts, ...windows.reads }),
  };
});

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  addIdentity("work", sb.env);
  // A Camoufox identity is refused right after the check, before any Chrome starts.
  writeIdentitySettings("work", { engine: "camoufox" }, sb.env);
});
afterEach(() => {
  windows.reads = undefined;
  sb.cleanup();
});

function chromeOn(dir: string, locked: () => boolean, alive: boolean) {
  const table: ProcTable = new Map([
    [900, { pid: 900, ppid: 4444, pgid: 900, command: `chrome.exe --user-data-dir=${dir} --remote-debugging-pipe` }],
  ]);
  return { platform: "win32" as const, table, locked, alive: () => alive, selfPid: 7, waitMs: 5_000 };
}

describe("signing in by hand on a profile a Chrome holds", () => {
  it("sets Chrome's password preferences first, and stops on a preferences file it cannot use", async () => {
    writeIdentitySettings("work", { engine: "chrome" }, sb.env);
    mkdirSync(join(identityDir("work", sb.env), "Default"), { recursive: true });
    writeFileSync(join(identityDir("work", sb.env), "Default", "Preferences"), "[]");
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow(/it holds an array, not an object\): move/);
  });

  it("waits for a Chrome that has ended and still holds the lockfile, then goes on", async () => {
    let checks = 0;
    windows.reads = chromeOn(identityDir("work", sb.env), () => ++checks <= 3, false);
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow(/runs on Camoufox/);
    expect(checks).toBeGreaterThan(3);
  });

  it("refuses a running Chrome with its own message", async () => {
    windows.reads = chromeOn(identityDir("work", sb.env), () => true, true);
    await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow(
      'identity "work" is in use (an MCP session holds its Chrome); close it first',
    );
  });
});
