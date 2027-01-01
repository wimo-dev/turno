import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CBOR_PIPE_MIN_MAJOR } from "../src/driver-patches/cbor-pipe.js";
import { chromeExecutable, chromeUnavailable } from "./helpers/chrome.js";

/**
 * The cbor-pipe patch in a real Google Chrome: the same protocol traffic gives the same results
 * over the CBOR pipe as over JSON; a Chrome older than the first checked major keeps JSON and says
 * so; a browser that answers in JSON ends the launch at once, with one line naming the setting.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const probe = join(pkg, "test", "fixtures", "cbor-pipe-probe.mjs");
const reason = chromeUnavailable() ?? (process.platform === "win32" ? "the wrappers are shell scripts" : undefined);

type ProbeOutput = { patch: unknown[]; argument?: string; results: unknown[]; error?: string; failMs?: number };

function run(patched: boolean, executable?: string): { out: ProbeOutput; stderr: string } {
  // A HOME and XDG folders of its own, for what Chrome writes there (profile, font cache, NSS).
  const home = mkdtempSync(join(tmpdir(), "turno-cbor-pipe-home-"));
  try {
    const r = spawnSync(process.execPath, [probe, join(pkg, "dist"), ...(executable ? [executable] : [])], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        PROBE_PATCHED: patched ? "1" : "0",
      },
      encoding: "utf8",
      timeout: 240_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { out: JSON.parse(r.stdout) as ProbeOutput, stderr: r.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** A shell script in front of Chrome: one --version answer, and arguments passed through a filter. */
function wrapper(dir: string, name: string, version: string | undefined, filter: string): string {
  const chrome = chromeExecutable()!;
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then ${version ? `echo "${version}"` : `exec "${chrome}" --version`}; exit 0; fi
args=()
for a in "$@"; do ${filter}; args+=("$a"); done
exec "${chrome}" "\${args[@]}"
`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe.skipIf(reason !== undefined)(reason ? `cbor pipe (skipped: ${reason})` : "cbor pipe", () => {
  it("gives the same results over CBOR as over JSON", () => {
    const plain = run(false);
    const patched = run(true);
    expect(plain.out.error).toBeUndefined();
    expect(plain.out.patch).toEqual([]);
    expect(patched.out.patch).toEqual([{ id: "cbor-pipe", applied: true }]);
    expect(patched.out.argument).toBe("--remote-debugging-pipe=cbor");
    expect(patched.out.error).toBeUndefined();
    expect(patched.out.results).toEqual(plain.out.results);
    expect(patched.stderr).not.toMatch(/turno-browser:/);
  }, 600_000);

  it("keeps JSON for a Chrome older than the first checked major, and says so", () => {
    const dir = mkdtempSync(join(tmpdir(), "turno-cbor-pipe-"));
    try {
      const old = wrapper(dir, "chrome", `Google Chrome ${CBOR_PIPE_MIN_MAJOR - 1}.0.1.2`, ":");
      const { out, stderr } = run(true, old);
      expect(out.argument).toBe("--remote-debugging-pipe");
      expect(out.error).toBeUndefined();
      expect(out.results.length).toBeGreaterThan(5);
      expect(stderr).toContain(
        `turno-browser: the CBOR pipe is on (--cbor-pipe on), but Google Chrome ${CBOR_PIPE_MIN_MAJOR - 1} is older than ${CBOR_PIPE_MIN_MAJOR}, the first release it was checked with, so this browser runs over JSON`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  it("ends the launch with one line when the browser answers in JSON, without trying JSON again", () => {
    const dir = mkdtempSync(join(tmpdir(), "turno-cbor-pipe-"));
    try {
      // The browser gets the plain pipe argument while the driver speaks CBOR, as a Chrome that
      // ignores "=cbor" would.
      const json = wrapper(
        dir,
        "chrome",
        undefined,
        '[ "$a" = --remote-debugging-pipe=cbor ] && a=--remote-debugging-pipe',
      );
      const { out, stderr } = run(true, json);
      expect(out.argument).toBe("--remote-debugging-pipe=cbor");
      expect(out.error).toBeDefined();
      expect(out.failMs).toBeLessThan(60_000);
      expect(stderr.match(/turno-browser: .*\n/g)).toEqual([
        "turno-browser: the browser answered in something else than CBOR over the CBOR pipe, so the connection to the browser ends; turn it off with --cbor-pipe off\n",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});
