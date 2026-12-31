import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, vi } from "vitest";

/** A throwaway HOME with the env turno reads. Never touches the real home. */
export interface Sandbox {
  home: string;
  env: NodeJS.ProcessEnv;
  write(rel: string, content: string, mode?: number): string;
  cleanup(): void;
}

/**
 * Windows: what programs there need to start (SystemRoot, PATHEXT, the temp folder, where
 * browsers are installed), the profile folders inside the sandbox, and turno's folders in the
 * XDG layout, so a test reads the same relative paths on every OS. The Windows defaults
 * (APPDATA, LOCALAPPDATA) have their own unit test in turno-core.
 */
function windowsEnv(home: string): NodeJS.ProcessEnv {
  const keep = ["SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "ProgramFiles", "ProgramFiles(x86)"];
  return { ...Object.fromEntries(keep.map((k) => [k, process.env[k]])), ...homeFolders(home) };
}

/** The profile folders of Windows and turno's XDG folders, all inside the sandbox. */
function homeFolders(home: string): Record<string, string> {
  return {
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_DATA_HOME: join(home, ".local", "share"),
  };
}

/**
 * Points this process's own home at the sandbox, for a test that runs Chrome or a host in process:
 * HOME, the XDG folders (caches included) and, on every OS, USERPROFILE, APPDATA and LOCALAPPDATA,
 * which Node's homedir(), Chrome and the secret store read on Windows. The test's afterEach must
 * call `vi.unstubAllEnvs()`.
 */
export function stubHomeEnv(sb: Sandbox): void {
  const folders = { HOME: sb.home, XDG_CACHE_HOME: join(sb.home, ".cache"), ...homeFolders(sb.home) };
  for (const [key, value] of Object.entries(folders)) vi.stubEnv(key, value);
}

/** Every sandbox made by this worker, removed when the process exits if a test never called cleanup. */
const live = new Set<string>();
let sweeping = false;
function sweepOnExit(): void {
  if (sweeping) return;
  sweeping = true;
  process.once("exit", () => {
    for (const home of live) {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        /* best effort: the OS reclaims /tmp */
      }
    }
  });
}

export function sandbox(): Sandbox {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "turno-test-")));
  sweepOnExit();
  live.add(home);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    // The fake or refusing `security` on PATH, never /usr/bin/security (global-setup.ts).
    TURNO_SECURITY_FROM_PATH: "1",
    TMPDIR: process.env.TMPDIR,
    // A Claude Code CLI or Codex on this machine's PATH must not change what a test's server
    // lists, nor answer its calls: the tests of the provider chain set their own CLIs.
    TURNO_BROWSER_ACT_CLI: "off",
    // A test run shows no notification of the system (`notify.ts`).
    TURNO_BROWSER_NOTIFY: "off",
    // Below the 60 s the MCP SDK's client waits for a call by default: a call that hangs answers
    // with its tool and what it still waited on, not with the client's bare timeout (-32001).
    // A first call may leave up to 30 s of its browser start uncounted (OPENING_UNCOUNTED_MS),
    // and then the client's 60 s can still run out first.
    TURNO_BROWSER_CALL_TIMEOUT: "50s",
    TURNO_BROWSER_VIRTUAL_DISPLAY: "off", // no Xvfb per test server (`auto`); virtual-display.test.ts sets its own
    ...(process.platform === "win32" ? windowsEnv(home) : {}),
  };
  return {
    home,
    env,
    write(rel, content, mode) {
      const file = join(home, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, mode !== undefined ? { mode } : undefined);
      return file;
    },
    cleanup() {
      // Windows keeps a file busy for a moment after the Chrome that had it open exits.
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      live.delete(home);
    },
  };
}

/**
 * Expects `path` to have exactly the permission bits `mode`. Windows has no POSIX modes (the
 * user's profile folder keeps turno's files private there by its access list), so it checks
 * nothing on Windows.
 */
export function expectMode(path: string, mode: number): void {
  if (process.platform === "win32") return;
  expect(statSync(path).mode & 0o777).toBe(mode);
}
