import { homedir } from "node:os";
import { join } from "node:path";
import { turnoRoots } from "turno-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Sandbox, sandbox, stubHomeEnv } from "./helpers/sandbox.js";

/**
 * A test that runs Chrome or a host in this process points the process's own home at its sandbox.
 * On a Windows runner, Node's homedir(), Chrome and the secret store read USERPROFILE, APPDATA and
 * LOCALAPPDATA, not HOME, so those move too: nothing such a test writes lands in the runner's
 * real profile.
 */

const OUTSIDE = join("runner", "profile");
const KEYS = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

let sb: Sandbox | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  sb?.cleanup();
  sb = undefined;
});

describe("stubHomeEnv", () => {
  it("points HOME, the XDG folders and the Windows profile folders inside the sandbox", () => {
    // What a Windows runner has before the test: its own profile.
    for (const key of KEYS) vi.stubEnv(key, OUTSIDE);
    const box = sandbox();
    sb = box;
    stubHomeEnv(box);
    for (const key of KEYS) expect(process.env[key]?.startsWith(box.home), key).toBe(true);
    expect(process.env.USERPROFILE).toBe(box.home);
    expect(process.env.APPDATA).toBe(join(box.home, "AppData", "Roaming"));
    expect(process.env.LOCALAPPDATA).toBe(join(box.home, "AppData", "Local"));
    expect(homedir()).toBe(box.home);
  });

  it("keeps turno's folders inside the sandbox, whichever OS reads the env", () => {
    for (const key of KEYS) vi.stubEnv(key, OUTSIDE);
    const box = sandbox();
    sb = box;
    stubHomeEnv(box);
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const roots = turnoRoots(process.env, platform);
      expect(roots.home, platform).toBe(box.home);
      // A win32 join writes backslashes: compare with one separator.
      const slash = (p: string) => p.replaceAll("\\", "/");
      for (const dir of [roots.config, roots.state, roots.data])
        expect(slash(dir).startsWith(`${slash(box.home)}/`), dir).toBe(true);
    }
  });

  it("is undone by vi.unstubAllEnvs", () => {
    vi.stubEnv("LOCALAPPDATA", OUTSIDE);
    const box = sandbox();
    sb = box;
    stubHomeEnv(box);
    vi.unstubAllEnvs();
    expect(process.env.HOME).not.toBe(box.home);
    expect(process.env.USERPROFILE).not.toBe(box.home);
  });
});
