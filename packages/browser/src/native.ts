// The Linux helper comes from the native package of this platform
// (turno-browser-native-linux-x64 or -arm64), which npm installs only on a matching machine. The release workflow builds the binary, stages it in that package, and records its
// SHA-256 in turno-browser's own dist/native.json, in the same run that packs both. A binary is
// used only when its package has turno-browser's version and its bytes have the recorded digest.
// That catches a partial install, a package from another release, or a corrupted file. It is not
// a defense against someone who can write to node_modules: they could change turno-browser too.
// The standalone executable holds the package in a read-only mount nothing can execute from, so
// there the binary is copied to the user's cache, named by its digest, and that copy is checked
// the same way each time.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";

/** The platforms that have a turno-input package: `${process.platform}-${process.arch}`. */
const NATIVE_TARGETS = ["linux-x64", "linux-arm64"] as const;
export type NativeTarget = (typeof NATIVE_TARGETS)[number];

/** dist/native.json: per target, the version and digest of the binary packed with this release. */
export interface NativeManifest {
  "turno-native"?: Partial<Record<NativeTarget, { version: string; sha256: string }>>;
  "turno-input"?: Partial<Record<NativeTarget, { version: string; sha256: string }>>;
}

export type NativeHelper =
  | { state: "ok"; target: NativeTarget; path: string; version: string; sha256: string }
  /** No package for this platform, none installed, or a build that recorded no digest. */
  | { state: "absent"; target?: NativeTarget; reason: string; missing?: "package" | "digest" }
  /** A binary is there but must not run: wrong version, wrong digest, or not a file. */
  | { state: "mismatch"; target: NativeTarget; path?: string; reason: string };

export interface NativeOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  /** turno-browser's version; read from its package.json by default. */
  version?: string;
  /** dist/native.json; read beside this module by default (undefined when there is none). */
  manifest?: NativeManifest | null;
  /** The folder of an installed package by name, or undefined; Node's resolution by default. */
  packageDir?: (name: string) => string | undefined;
  /**
   * The folder the binary is copied to before it runs, or undefined to run it where it is.
   * Default: in the standalone executable, $XDG_CACHE_HOME/turno/native (else ~/.cache).
   */
  extractDir?: string;
}

/** Where the standalone executable copies turno-input: beside turno's compile cache. */
function nativeCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "turno", "native");
}

const HERE = dirname(fileURLToPath(import.meta.url));

export function nativePackageName(target: NativeTarget): string {
  return `turno-browser-native-${target}`;
}

export function nativeTarget(platform: string, arch: string): NativeTarget | undefined {
  const t = `${platform}-${arch}`;
  return (NATIVE_TARGETS as readonly string[]).includes(t) ? (t as NativeTarget) : undefined;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function defaultPackageDir(name: string): string | undefined {
  try {
    return dirname(createRequire(import.meta.url).resolve(`${name}/package.json`));
  } catch {
    return undefined;
  }
}

const sha256Of = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * The bytes of a file, or why they could not be read (gone, or unreadable to this user). Read
 * each time with no cache: a file replaced by one of the same size and mtime must not pass.
 */
function readBytes(file: string): Buffer | string {
  try {
    return readFileSync(file);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? (err as Error).message;
  }
}

/** Where turno-input is for this machine, and whether turno-browser may run it. */
export function nativeHelper(opts: NativeOptions = {}): NativeHelper {
  return checkedBinary("turno-input", opts);
}

export function nativeAddon(opts: NativeOptions = {}): NativeHelper {
  return checkedBinary("turno-native", opts);
}

function checkedBinary(key: keyof NativeManifest, opts: NativeOptions): NativeHelper {
  const helper = key === "turno-input";
  const file = helper ? "bin/turno-input" : "turno-native.node";
  const target = nativeTarget(opts.platform ?? process.platform, opts.arch ?? process.arch);
  if (!target) return { state: "absent", reason: `no ${key} package for this platform` };
  const manifest =
    opts.manifest === undefined
      ? readJson<NativeManifest>(join(HERE, "..", "dist", "native.json"))
      : (opts.manifest ?? undefined);
  const want = manifest?.[key]?.[target];
  if (!want)
    return {
      state: "absent",
      target,
      reason: `this turno-browser build records no ${key} digest`,
      missing: "digest",
    };
  const name = nativePackageName(target);
  const dir = (opts.packageDir ?? defaultPackageDir)(name);
  if (!dir) return { state: "absent", target, reason: `${name} is not installed`, missing: "package" };
  const version = opts.version ?? readJson<{ version: string }>(join(HERE, "..", "package.json"))?.version;
  const pkg = readJson<{ name?: string; version?: string }>(join(dir, "package.json"));
  if (pkg?.name !== name || !pkg.version || pkg.version !== version || want.version !== version)
    return {
      state: "mismatch",
      target,
      reason: `${name}@${pkg?.version ?? "?"} is not the version of turno-browser (${version ?? "?"})`,
    };
  const path = join(dir, file);
  let st: ReturnType<typeof statSync>;
  try {
    st = helper ? statSync(path) : lstatSync(path);
  } catch {
    return { state: "mismatch", target, reason: `${name}@${pkg.version} has no ${file}` };
  }
  if (!st.isFile()) return { state: "mismatch", target, path, reason: `${path} is not a file` };
  const extractDir = "extractDir" in opts ? opts.extractDir : isSea() ? nativeCacheDir() : undefined;
  // npm keeps the mode the tarball records, and the release workflow packs the binary as 755. A
  // copy gets its own mode, so the source's does not matter then.
  if (helper && !extractDir && (st.mode & 0o111) === 0)
    return { state: "mismatch", target, path, reason: `${path} is not executable` };
  const bytes = readBytes(path);
  if (typeof bytes === "string")
    return { state: "mismatch", target, path, reason: `${path} cannot be read (${bytes})` };
  const sha256 = sha256Of(bytes);
  if (sha256 !== want.sha256)
    return { state: "mismatch", target, path, reason: `${path} does not have the SHA-256 this release recorded` };
  if (!extractDir) return { state: "ok", target, path, version: pkg.version, sha256 };
  try {
    return {
      state: "ok",
      target,
      path: extract(bytes, sha256, extractDir, helper ? key : file),
      version: pkg.version,
      sha256,
    };
  } catch (err) {
    return {
      state: "mismatch",
      target,
      path,
      reason: `could not copy ${key} to ${extractDir}: ${(err as Error).message}`,
    };
  }
}

/**
 * A folder only this user can change: a real folder (not a link), owned by this user, with no
 * group or other permission. Created with mode 700 when missing.
 */
function privateFolder(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new Error(`${dir} belongs to another user`);
  if (st.mode & 0o077) throw new Error(`${dir} is open to other users (mode ${(st.mode & 0o777).toString(8)})`);
}

/**
 * The folder above `dir` that turno does not create (the cache root): a folder that another
 * user cannot write to, unless it is sticky like /tmp, so the folders under it stay in place.
 */
function safeRoot(dir: string): void {
  const st = statSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid && st.uid !== 0) throw new Error(`${dir} belongs to another user`);
  if (st.mode & 0o022 && !(st.mode & 0o1000)) throw new Error(`${dir} can be written by other users`);
}

/** Whether `file` is this user's regular file (not a link), mode 700, holding `sha256`. */
function goodCopy(file: string, sha256: string): boolean {
  try {
    const st = lstatSync(file);
    const uid = process.getuid?.();
    if (!st.isFile() || (st.mode & 0o777) !== 0o700 || (uid !== undefined && st.uid !== uid)) return false;
  } catch {
    return false;
  }
  const bytes = readBytes(file);
  return typeof bytes !== "string" && sha256Of(bytes) === sha256;
}

/**
 * The checked copy of `bytes` (whose digest is `sha256`) at `dir`/<sha256>/<name>, mode 700:
 * kept when it still is this user's file with that digest, written again otherwise. `dir`, its
 * parent and the digest's folder must be private to this user (turno creates them so), and the
 * folder above them must not be writable by others. The copy is written to a new file of a random
 * name, opened exclusively without following links, then renamed into place, so a reader never
 * sees half a file and a link planted there is never written through.
 */
function extract(bytes: Buffer, sha256: string, dir: string, name: string): string {
  if (!isAbsolute(dir)) throw new Error(`${dir} is not an absolute path`);
  const folder = join(dir, sha256);
  const file = join(folder, name);
  // The cache root may not exist yet on a new account: created private, like turno's own folders.
  mkdirSync(dirname(dirname(dir)), { recursive: true, mode: 0o700 });
  safeRoot(dirname(dirname(dir)));
  for (const d of [dirname(dir), dir, folder]) privateFolder(d);
  if (goodCopy(file, sha256)) return file;
  const tmp = join(folder, `.${name}-${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o700,
  );
  try {
    try {
      writeFileSync(fd, bytes);
      fchmodSync(fd, 0o700);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  if (!goodCopy(file, sha256)) throw new Error(`${file} does not hold what was written`);
  return file;
}
