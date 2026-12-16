import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { findOnPath } from "turno-core/paths";
import { type ProcTable, parentIsInit, readProcTable } from "turno-core/process";
import { type StopOptions, stopChrome } from "./lifecycle.js";

/**
 * A virtual display of the server's own, for a headed Chrome on a Linux machine with no display
 * (a server, a container, a CI runner). `TURNO_BROWSER_VIRTUAL_DISPLAY=auto` (the default) starts
 * one where Xvfb is installed, `on` (or `--virtual-display`) stops the server without Xvfb, `off`
 * never starts one. Some sites tell a headless Chrome from a headed one, which needs a display.
 *
 * When it is wanted, the platform is Linux, DISPLAY and WAYLAND_DISPLAY are unset, and the server
 * was not asked for `--headless`, the server starts `Xvfb` before anything reads DISPLAY: on a
 * free display number Xvfb picks itself (`-displayfd`), with no TCP listener, and with a
 * MIT-MAGIC-COOKIE in a file only the user can read (`-auth`), so another user of the machine
 * cannot connect to it. The server then sets DISPLAY and XAUTHORITY for itself and the Chrome it
 * starts, and Playwright's own default (headless on Linux without DISPLAY) becomes headed. The
 * server owns the Xvfb: it stops it when it exits, and an Xvfb a killed server left behind is
 * stopped by the next server that starts one, or by `turno-browser doctor --fix`.
 *
 * Xvfb is not installed by turno: `turno-browser doctor` says how to install it. On macOS and
 * Windows, and where a display exists, the setting does nothing.
 */

/** The screen Xvfb gives Chrome: the most common desktop screen. */
const SCREEN = "1920x1080x24";
/** How long Xvfb has to say it is ready. */
const READY_MS = 10_000;
/** The prefix of the private folder of each Xvfb's cookie file; it marks an Xvfb as turno's. */
const DIR_PREFIX = "turno-xvfb-";
const OWNER_FILE = "owner";
const AUTH_FILE = "auth";
/** The `-auth` argument of an Xvfb a server started, as `ps` joins its arguments. */
const AUTH_ARG = new RegExp(` -auth (.*?/${DIR_PREFIX}[^/]*/${AUTH_FILE})(?: |$)`);

/** `on` by the server flag or the environment, `off` by the environment (or a value it does not know), else `auto`. */
export function virtualDisplayMode(env: NodeJS.ProcessEnv, flag = false): "on" | "auto" | "off" {
  if (flag) return "on";
  const v = env.TURNO_BROWSER_VIRTUAL_DISPLAY?.trim().toLowerCase();
  if (!v || v === "auto") return "auto";
  return v === "on" || v === "1" || v === "true" ? "on" : "off";
}

/** Why the server starts no virtual display even though it is wanted, or undefined when it starts one. */
export function virtualDisplaySkip(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  headless: boolean,
): string | undefined {
  if (platform !== "linux") return "only Linux needs one";
  if (env.DISPLAY) return `DISPLAY is ${env.DISPLAY}`;
  if (env.WAYLAND_DISPLAY) return `WAYLAND_DISPLAY is ${env.WAYLAND_DISPLAY}`;
  if (headless) return "the server runs headless";
  return undefined;
}

/** The Xvfb turno would run: `TURNO_XVFB_PATH`, else `Xvfb` on PATH. */
export function findXvfb(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env.TURNO_XVFB_PATH?.trim();
  if (!configured) return findOnPath("Xvfb", env);
  try {
    return isAbsolute(configured) && statSync(configured).isFile() ? configured : undefined;
  } catch {
    return undefined;
  }
}

/** How to install Xvfb, for errors and doctor. */
export const XVFB_INSTALL_HINT =
  "install Xvfb with the system's package manager: apt install xvfb (Debian, Ubuntu), dnf install xorg-x11-server-Xvfb (Fedora), apk add xvfb (Alpine)";

/**
 * One Xauthority entry that matches every display on every host (family FamilyWild, no address,
 * no display number), as `xauth` writes it: each field a big-endian 16-bit length and its bytes.
 */
export function xauthorityEntry(cookie: Buffer): Buffer {
  const u16 = (n: number) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(n);
    return b;
  };
  const field = (b: Buffer) => Buffer.concat([u16(b.length), b]);
  return Buffer.concat([
    u16(0xffff),
    field(Buffer.alloc(0)),
    field(Buffer.alloc(0)),
    field(Buffer.from("MIT-MAGIC-COOKIE-1")),
    field(cookie),
  ]);
}

export interface VirtualDisplay {
  /** `:<n>`, for DISPLAY. */
  display: string;
  /** The cookie file, for XAUTHORITY. */
  xauthority: string;
  pid: number;
  /** Stops Xvfb and removes its cookie folder; synchronous, so an exit handler can call it. */
  stop(): void;
}

export interface StartOptions {
  xvfb: string;
  env?: NodeJS.ProcessEnv;
  readyMs?: number;
}

/** Starts Xvfb on a free display and resolves once it accepts connections. */
export async function startVirtualDisplay(opts: StartOptions): Promise<VirtualDisplay> {
  const env = opts.env ?? process.env;
  const dir = mkdtempSync(join(env.TMPDIR || tmpdir(), DIR_PREFIX));
  chmodSync(dir, 0o700);
  const xauthority = join(dir, AUTH_FILE);
  writeFileSync(xauthority, xauthorityEntry(randomBytes(16)), { mode: 0o600 });
  // The server that owns it: in a container it may be PID 1, the parent init gives an orphan.
  writeFileSync(join(dir, OWNER_FILE), String(process.pid), { mode: 0o600 });
  // fd 3 carries the display number Xvfb picked, once it is ready.
  const child = spawn(opts.xvfb, ["-displayfd", "3", "-auth", xauthority, "-nolisten", "tcp", "-screen", "0", SCREEN], {
    stdio: ["ignore", "ignore", "pipe", "pipe"],
    env,
  });
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  const remove = () => rmSync(dir, { recursive: true, force: true });
  let number: string;
  try {
    number = await displayNumber(child, () => stderr, opts.readyMs ?? READY_MS);
  } catch (error) {
    child.kill("SIGKILL");
    remove();
    throw error;
  }
  child.stdio[3]?.destroy();
  child.stderr?.destroy();
  let stopped = false;
  return {
    display: `:${number}`,
    xauthority,
    pid: child.pid!,
    stop() {
      if (stopped) return;
      stopped = true;
      child.kill("SIGTERM");
      remove();
    },
  };
}

function displayNumber(child: ChildProcess, stderr: () => string, ms: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    const lastLine = () => stderr().trim().split("\n").pop() ?? "";
    const timer = setTimeout(() => done(new Error(`Xvfb did not start within ${ms / 1000}s: ${lastLine()}`)), ms);
    const onData = (d: Buffer) => {
      out += d.toString();
      const m = /^(\d+)\n/.exec(out);
      if (m) done(undefined, m[1]);
    };
    const onExit = () => done(new Error(`Xvfb exited before it was ready: ${lastLine()}`));
    const onError = (error: Error) => done(new Error(`Xvfb could not start: ${error.message}`));
    function done(error: Error | undefined, value?: string) {
      clearTimeout(timer);
      child.stdio[3]?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
      if (error) reject(error);
      else resolve(value!);
    }
    child.stdio[3]?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

export interface OwnedXvfb {
  pid: number;
  /** Whether the server that started it is gone. */
  orphan: boolean;
  /** Its private cookie folder (`turno-xvfb-*`), removed once it is stopped. */
  dir: string;
}

/** The pid in a folder's `owner` file, or undefined (none: a server from before it was written). */
function ownerPid(dir: string): number | undefined {
  try {
    const text = readFileSync(join(dir, OWNER_FILE), "utf8");
    return /^\d+$/.test(text) ? Number(text) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Xvfb processes a turno-browser-mcp started: their `-auth` file is in a `turno-xvfb-*` folder.
 * An orphan's parent is init, unless init is the server that started it (its pid in `owner`: a
 * server that is PID 1 in a container). A reused or unreadable pid changes nothing else.
 */
export function findTurnoXvfbs(table: ProcTable, owner = ownerPid): OwnedXvfb[] {
  const out: OwnedXvfb[] = [];
  for (const p of table.values()) {
    // The path may hold spaces (a TMPDIR with one): it runs to the cookie file in our folder.
    const m = AUTH_ARG.exec(p.command);
    if (!m || !/(^|\/)Xvfb\s/.test(p.command)) continue;
    const auth = m[1]!;
    const dir = dirname(auth);
    if (basename(auth) !== AUTH_FILE || !basename(dir).startsWith(DIR_PREFIX)) continue;
    out.push({ pid: p.pid, orphan: parentIsInit(p.ppid, table) && p.ppid !== owner(dir), dir });
  }
  return out;
}

export interface XvfbSweep {
  pid: number;
  action: "exited" | "killed" | "survived";
}

/** True when this user owns the folder: an Xvfb of another user of the machine is not ours to stop. */
export function ownXvfbFolder(dir: string): boolean {
  try {
    return statSync(dir).uid === process.getuid?.();
  } catch {
    return false;
  }
}

/** Stops every Xvfb a turno-browser-mcp of this user started and outlived (SIGKILL gave it no chance). */
export async function sweepOrphanXvfbs(
  opts: StopOptions & { table?: ProcTable; mine?: (dir: string) => boolean } = {},
): Promise<XvfbSweep[]> {
  const table = opts.table ?? readProcTable();
  if (!table) return [];
  const mine = opts.mine ?? ownXvfbFolder;
  const done: XvfbSweep[] = [];
  for (const x of findTurnoXvfbs(table)) {
    if (!x.orphan || !mine(x.dir)) continue;
    const action = await stopChrome({ pid: x.pid, pgid: -1, leaderAlive: true, owner: "orphan" }, opts);
    if (action !== "survived") rmSync(x.dir, { recursive: true, force: true });
    done.push({ pid: x.pid, action });
  }
  return done;
}
