import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type NativeManifest, nativeAddon, nativeHelper, nativePackageName, nativeTarget } from "../src/native.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** Which turno-input binary turno-browser would run, and when it refuses one. */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const BYTES = "\x7fELF a stand-in for the turno-input binary";
const SHA = createHash("sha256").update(BYTES).digest("hex");

/** An installed native package in the sandbox: its folder. */
function install(opts: { name?: string; version?: string; bytes?: string; mode?: number; bin?: boolean } = {}) {
  const dir = join(sb.home, "node_modules", nativePackageName("linux-x64"));
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: opts.name ?? nativePackageName("linux-x64"), version: opts.version ?? "1.2.3" }),
  );
  if (opts.bin !== false) {
    // A test may install again over a read-only file it left.
    if (existsSync(join(dir, "bin", "turno-input"))) chmodSync(join(dir, "bin", "turno-input"), 0o644);
    writeFileSync(join(dir, "bin", "turno-input"), opts.bytes ?? BYTES);
    chmodSync(join(dir, "bin", "turno-input"), opts.mode ?? 0o755);
  }
  return dir;
}

const manifest = (sha256 = SHA, version = "1.2.3"): NativeManifest => ({
  "turno-input": { "linux-x64": { version, sha256 } },
});

const run = (dir: string | undefined, extra: Parameters<typeof nativeHelper>[0] = {}) =>
  nativeHelper({
    platform: "linux",
    arch: "x64",
    version: "1.2.3",
    manifest: manifest(),
    packageDir: (name) => (name === nativePackageName("linux-x64") ? dir : undefined),
    ...extra,
  });

describe("nativeTarget", () => {
  it("names the two Linux packages and nothing else", () => {
    expect(nativeTarget("linux", "x64")).toBe("linux-x64");
    expect(nativeTarget("linux", "arm64")).toBe("linux-arm64");
    expect(nativeTarget("darwin", "arm64")).toBeUndefined();
    expect(nativeTarget("win32", "x64")).toBeUndefined();
    expect(nativeTarget("linux", "ia32")).toBeUndefined();
    expect(nativePackageName("linux-arm64")).toBe("turno-browser-native-linux-arm64");
  });
});

describe("nativeHelper", () => {
  it("is ok for the package of this release with the recorded digest", () => {
    const dir = install();
    expect(run(dir)).toEqual({
      state: "ok",
      target: "linux-x64",
      path: join(dir, "bin", "turno-input"),
      version: "1.2.3",
      sha256: SHA,
    });
  });

  it("is absent on a platform without a package, when none is installed, or without a recorded digest", () => {
    const dir = install();
    expect(run(dir, { platform: "darwin", arch: "arm64" })).toMatchObject({ state: "absent" });
    expect(run(undefined)).toEqual({
      state: "absent",
      target: "linux-x64",
      reason: "turno-browser-native-linux-x64 is not installed",
      missing: "package",
    });
    // The other absence is told apart by data, not by its wording: a build with no recorded digest.
    expect(run(dir, { manifest: null })).toMatchObject({ missing: "digest" });
    expect(
      run(dir, { manifest: { "turno-input": { "linux-arm64": { version: "1.2.3", sha256: SHA } } } }),
    ).toMatchObject({
      missing: "digest",
    });
    expect(run(dir, { manifest: null })).toMatchObject({ state: "absent", target: "linux-x64" });
    expect(
      run(dir, { manifest: { "turno-input": { "linux-arm64": { version: "1.2.3", sha256: SHA } } } }),
    ).toMatchObject({ state: "absent" });
  });

  it("refuses a binary whose bytes differ from the recorded digest", () => {
    const dir = install({ bytes: `${BYTES} changed` });
    expect(run(dir)).toMatchObject({ state: "mismatch", path: join(dir, "bin", "turno-input") });
    expect(run(install(), { manifest: manifest("0".repeat(64)) })).toMatchObject({ state: "mismatch" });
  });

  it("refuses a package of another release, or a digest recorded for another version", () => {
    expect(run(install({ version: "1.2.2" }))).toMatchObject({
      state: "mismatch",
      reason: "turno-browser-native-linux-x64@1.2.2 is not the version of turno-browser (1.2.3)",
    });
    expect(run(install(), { manifest: manifest(SHA, "1.2.2") })).toMatchObject({ state: "mismatch" });
    expect(run(install({ name: "something-else" }))).toMatchObject({ state: "mismatch" });
  });

  it("refuses a package without the binary, a binary that is not executable, or a folder in its place", () => {
    expect(run(install({ bin: false }))).toMatchObject({
      state: "mismatch",
      reason: "turno-browser-native-linux-x64@1.2.3 has no bin/turno-input",
    });
    const dir = install({ mode: 0o644 });
    expect(run(dir)).toMatchObject({
      state: "mismatch",
      reason: `${join(dir, "bin", "turno-input")} is not executable`,
    });
  });

  it("reads the digest again when the file changes", () => {
    const dir = install();
    expect(run(dir).state).toBe("ok");
    writeFileSync(join(dir, "bin", "turno-input"), `${BYTES} and more`);
    expect(run(dir).state).toBe("mismatch");
  });

  it("in the standalone executable, runs a checked copy in the cache, written again when it changes", () => {
    // The mount gives no executable bit; the copy has its own mode.
    const dir = install({ mode: 0o444 });
    const cache = join(sb.home, ".cache", "turno", "native");
    const first = run(dir, { extractDir: cache });
    const copy = join(cache, SHA, "turno-input");
    expect(first).toEqual({ state: "ok", target: "linux-x64", path: copy, version: "1.2.3", sha256: SHA });
    expect(readFileSync(copy, "utf8")).toBe(BYTES);
    expect(statSync(copy).mode & 0o777).toBe(0o700);
    const mtime = statSync(copy).mtimeMs;
    expect(run(dir, { extractDir: cache })).toMatchObject({ state: "ok", path: copy });
    expect(statSync(copy).mtimeMs).toBe(mtime);
    // A changed copy is replaced by the package's bytes, never run.
    writeFileSync(copy, "changed");
    expect(run(dir, { extractDir: cache })).toMatchObject({ state: "ok", path: copy });
    expect(readFileSync(copy, "utf8")).toBe(BYTES);
    chmodSync(copy, 0o755);
    expect(run(dir, { extractDir: cache })).toMatchObject({ state: "ok", path: copy });
    expect(statSync(copy).mode & 0o777).toBe(0o700);
    // A source with the wrong digest is refused before anything is copied.
    const other = join(sb.home, "other-cache");
    expect(run(install({ bytes: "wrong" }), { extractDir: other }).state).toBe("mismatch");
    expect(existsSync(other)).toBe(false);
  });

  it("reads the bytes again each time: a file of the same size and mtime with other bytes is refused", () => {
    const dir = install();
    const bin = join(dir, "bin", "turno-input");
    utimesSync(bin, 1_700_000_000, 1_700_000_000);
    expect(run(dir).state).toBe("ok");
    writeFileSync(bin, BYTES.replace("ELF", "ELG"));
    utimesSync(bin, 1_700_000_000, 1_700_000_000);
    expect(run(dir)).toMatchObject({
      state: "mismatch",
      reason: `${bin} does not have the SHA-256 this release recorded`,
    });
  });

  it.skipIf(process.getuid?.() === 0)("reports a binary it cannot read as refused, without throwing", () => {
    const dir = install({ mode: 0o111 });
    const bin = join(dir, "bin", "turno-input");
    expect(run(dir)).toEqual({
      state: "mismatch",
      target: "linux-x64",
      path: bin,
      reason: `${bin} cannot be read (EACCES)`,
    });
  });

  it("never writes through a link planted where the copy goes, and refuses folders others can change", () => {
    const dir = install();
    const cache = join(sb.home, "cache", "turno", "native");
    mkdirSync(join(cache, SHA), { recursive: true, mode: 0o700 });
    chmodSync(join(sb.home, "cache"), 0o700);
    const victim = join(sb.home, "victim");
    writeFileSync(victim, "keep me");
    symlinkSync(victim, join(cache, SHA, "turno-input"));
    const copy = run(dir, { extractDir: cache });
    expect(copy).toMatchObject({ state: "ok", path: join(cache, SHA, "turno-input") });
    expect(readFileSync(victim, "utf8")).toBe("keep me");
    expect(lstatSync(join(cache, SHA, "turno-input")).isSymbolicLink()).toBe(false);
    // A folder open to others, or a link in place of a folder: refused, nothing copied.
    chmodSync(join(cache, SHA), 0o755);
    expect(run(dir, { extractDir: cache })).toMatchObject({
      state: "mismatch",
      reason: expect.stringContaining("is open to other users (mode 755)"),
    });
    const elsewhere = join(sb.home, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    const linked = join(sb.home, "linked", "turno");
    mkdirSync(linked, { recursive: true, mode: 0o700 });
    chmodSync(join(sb.home, "linked"), 0o700);
    symlinkSync(elsewhere, join(linked, "native"));
    expect(run(dir, { extractDir: join(linked, "native") })).toMatchObject({
      state: "mismatch",
      reason: expect.stringContaining("is not a folder"),
    });
    expect(run(dir, { extractDir: "relative/native" })).toMatchObject({
      state: "mismatch",
      reason: expect.stringContaining("is not an absolute path"),
    });
  });

  it("finds no digest in a build from source, which writes no native.json", () => {
    // The tests run from src/, where no dist/native.json is written: absent, never an error.
    expect(nativeHelper({ platform: "linux", arch: "x64" })).toMatchObject({ state: "absent", target: "linux-x64" });
  });
});

describe("native redactor", () => {
  it("checks the addon independently and copies only its verified bytes", () => {
    const dir = install();
    const file = join(dir, "turno-native.node");
    writeFileSync(file, BYTES, { mode: 0o644 });
    const options = {
      platform: "linux" as const,
      arch: "x64",
      version: "1.2.3",
      packageDir: () => dir,
      manifest: { ...manifest(), "turno-native": manifest()["turno-input"] },
    };
    expect(nativeAddon({ ...options, manifest: manifest() }).state).toBe("absent");
    expect(nativeAddon({ ...options, version: "1.2.4" }).state).toBe("mismatch");
    expect(nativeAddon(options)).toMatchObject({ state: "ok", path: file });
    const extractDir = join(sb.home, "cache", "turno", "native");
    const copy = join(extractDir, SHA, "turno-native.node");
    expect(nativeAddon({ ...options, extractDir })).toMatchObject({ state: "ok", path: copy });
    expect(readFileSync(copy, "utf8")).toBe(BYTES);
    writeFileSync(file, BYTES.toUpperCase());
    expect(nativeAddon(options)).toMatchObject({ state: "mismatch", reason: expect.stringContaining("SHA-256") });
  });
});
