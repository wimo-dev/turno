import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { BackgroundError } from "./background-protocol.js";

/**
 * Playwright keeps the Unix socket of each browser it launches at
 * `<tmpdir>/pw-<8 chars>/browser/<16 chars>.sock` and refuses a path of more than 103 bytes
 * ("browser.bind: Socket directory path is too long"). With a long TMPDIR (a CI runner's, a
 * sandbox's) the background server cannot launch Chrome. `PWTEST_SOCKETS_DIR` moves that folder:
 * the server starts with a short one of the user's own, `/tmp/turno-<uid>`.
 */

/** The tail Playwright adds to the temporary folder, with names of the length it gives them. */
const SOCKET_TAIL = join("pw-xxxxxxxx", "browser", "xxxxxxxxxxxxxxxx.sock");

/** Playwright's own limit is 103 bytes; this leaves a little room. */
const MAX_SOCKET_BYTES = 100;

export interface SocketsDirOptions {
  /** Default: this machine's. */
  platform?: NodeJS.Platform;
  /** The user whose folder it is (default: this process's effective user). */
  uid?: number;
  /** Where the folder is made (default `/tmp`). */
  root?: string;
}

/** The temporary folder a program started with `env` finds: Node's `os.tmpdir()`. */
function tmpdirOf(env: NodeJS.ProcessEnv): string {
  return env.TMPDIR || env.TMP || env.TEMP || "/tmp";
}

/**
 * The `PWTEST_SOCKETS_DIR` a background server needs, or undefined when it needs none: the
 * socket path under the temporary folder of `env` fits, nobody chose a folder, or the system has
 * no Unix sockets (Windows uses named pipes). The folder is `/tmp/turno-<uid>`, made with mode
 * 0700 when it is missing. One that is not a folder, is another user's or is not private is
 * refused, never changed: another user could read the browser's socket there.
 */
export function playwrightSocketsDir(env: NodeJS.ProcessEnv, options: SocketsDirOptions = {}): string | undefined {
  if ((options.platform ?? process.platform) === "win32" || env.PWTEST_SOCKETS_DIR) return undefined;
  if (Buffer.byteLength(join(tmpdirOf(env), SOCKET_TAIL)) <= MAX_SOCKET_BYTES) return undefined;
  const uid = options.uid ?? process.geteuid?.();
  if (uid === undefined) return undefined;
  const dir = join(options.root ?? "/tmp", `turno-${uid}`);
  const way = "set PWTEST_SOCKETS_DIR to a short folder only you can use, or use a shorter TMPDIR";
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST")
      throw new BackgroundError(
        `cannot make ${dir}, where the browser's socket goes (${(err as Error).message}); ${way}`,
      );
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory())
    throw new BackgroundError(`${dir} is not a folder, so the browser's socket cannot go there; ${way}`);
  if (stat.uid !== uid)
    throw new BackgroundError(
      `${dir} belongs to another user (uid ${stat.uid}), so the browser's socket cannot go there; ${way}`,
    );
  const mode = stat.mode & 0o777;
  if (mode !== 0o700)
    throw new BackgroundError(
      `${dir} is not private (its mode is ${mode.toString(8).padStart(4, "0")}, not 0700), so the browser's socket cannot go there; ${way}`,
    );
  return dir;
}

/**
 * What the background server's environment changes when the temporary folder of `env` is too
 * long: Playwright's socket folder (`PWTEST_SOCKETS_DIR`), unless someone chose one, and the
 * temporary folder itself, where Chrome on Linux keeps its own socket (`SingletonSocket`, and it
 * stops when that path is too long). Both go to the short private folder of
 * `playwrightSocketsDir`. Empty when the temporary folder is short enough, or on Windows.
 */
export function serverTempEnv(
  env: NodeJS.ProcessEnv,
  options: SocketsDirOptions = {},
): { PWTEST_SOCKETS_DIR?: string; TMPDIR?: string } {
  const { PWTEST_SOCKETS_DIR: chosen, ...rest } = env;
  const dir = playwrightSocketsDir(rest, options);
  if (!dir) return {};
  return chosen ? { TMPDIR: dir } : { PWTEST_SOCKETS_DIR: dir, TMPDIR: dir };
}
