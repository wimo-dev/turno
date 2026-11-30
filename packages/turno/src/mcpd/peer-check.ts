/**
 * Which user a connection to mcpd comes from, so mcpd can refuse other users' processes before
 * it reads a token. The system is asked for the whole socket list at once, never per
 * connection: one run at a time, spaced out, and every connection waiting on it shares the
 * answer. A burst of connections therefore costs a handful of runs, not one per connection.
 *
 * - Linux: /proc/net/tcp(6) names the uid of every socket.
 * - macOS: netstat names the pid of every socket and ps the uid of every pid. netstat can come
 *   back without the row (macOS filters the list for some processes); then lsof, limited to
 *   this user's own processes, decides: a client it lists is this user's, one it does not list
 *   is someone else's.
 * - When nothing can be read, the connection is let in and the tokens alone protect mcpd.
 *
 * mcpd runs `selfTest` once it listens: if its own test connection cannot be told apart, the
 * check turns itself off rather than refuse this user's agents, and /status and doctor say so.
 */
import { execFile } from "node:child_process";
import { connect } from "node:net";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { MACOS_LSOF, MACOS_PS, netstatAddr, netstatRows, procTcpRows } from "./peerpid.js";

const run = promisify(execFile);

export type PeerVerdict = "allow" | "refuse" | "unknown";

/** How mcpd tells a connection's user: the full list, this user's list only, or not at all. */
export type PeerCheckMode = "proc" | "netstat" | "lsof" | "off";

/** The client side of a TCP connection: its port, the server's port, and its uid when known. */
export interface PeerSocket {
  clientPort: number;
  serverPort: number;
  uid?: number;
}

/** Where the socket lists come from; undefined from a source means it could not be read. */
interface PeerSources {
  /** Every user's established TCP sockets. */
  all?: () => Promise<PeerSocket[] | undefined>;
  /** Only this user's established TCP sockets, asked when `all` has no row for a connection. */
  own?: () => Promise<PeerSocket[] | undefined>;
  /** The mode `all` stands for when it answers. */
  allMode?: "proc" | "netstat";
}

/**
 * At most one run of `load` at a time, starting no sooner than `gapMs` after the previous one.
 * A caller gets the result of a run that started after it asked (`since`), so a socket that
 * existed when it asked is in the list.
 */
class Coalesced<T> {
  private last?: { started: number; result: Promise<T> };
  private queued?: Promise<T>;

  constructor(
    private readonly load: () => Promise<T>,
    private readonly gapMs: number,
  ) {}

  get(since: number): Promise<T> {
    if (this.last && this.last.started >= since) return this.last.result;
    if (!this.queued) this.queued = this.next();
    return this.queued;
  }

  private async next(): Promise<T> {
    const prev = this.last;
    await prev?.result.catch(() => undefined);
    const wait = prev ? prev.started + this.gapMs - performance.now() : 0;
    await new Promise((r) => setTimeout(r, Math.max(0, wait)));
    const started = performance.now();
    const result = this.load();
    this.last = { started, result };
    this.queued = undefined;
    return result;
  }
}

function procSockets(procRoot: string): PeerSocket[] {
  return procTcpRows(procRoot)
    .filter((r) => r.state === "01" && Number.isInteger(r.uid))
    .map((r) => ({ clientPort: r.localPort, serverPort: r.remotePort, uid: r.uid }));
}

/** netstat for the sockets, one ps for the uid of every pid. */
async function netstatSockets(env: NodeJS.ProcessEnv): Promise<PeerSocket[] | undefined> {
  const rows = await netstatRows(env);
  if (!rows) return undefined;
  const uids = new Map<number, number>();
  try {
    const { stdout } = await run(MACOS_PS, ["-ax", "-o", "pid=", "-o", "uid="], {
      timeout: 3000,
      env,
      maxBuffer: 16 << 20,
    });
    for (const line of stdout.split("\n")) {
      const [pid, uid] = line.trim().split(/\s+/).map(Number);
      if (Number.isInteger(pid) && Number.isInteger(uid)) uids.set(pid as number, uid as number);
    }
  } catch {
    /* no uids: the rows still say which sockets exist */
  }
  return rows
    .filter((r) => r.state === "ESTABLISHED")
    .map((r) => {
      const uid = r.pid !== undefined ? uids.get(r.pid) : undefined;
      return {
        clientPort: netstatAddr(r.local).port,
        serverPort: netstatAddr(r.foreign).port,
        ...(uid !== undefined ? { uid } : {}),
      };
    });
}

/** This user's established TCP sockets, from lsof (exit 1 with no output means there are none). */
async function lsofOwnSockets(uid: number, env: NodeJS.ProcessEnv): Promise<PeerSocket[] | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await run(MACOS_LSOF, ["-nP", "-a", "-u", String(uid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"], {
      timeout: 3000,
      env,
      maxBuffer: 16 << 20,
    }));
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown };
    if (e.code !== 1 || typeof e.stdout !== "string") return undefined;
    stdout = e.stdout;
  }
  const out: PeerSocket[] = [];
  for (const line of stdout.split("\n")) {
    // "n127.0.0.1:50000->127.0.0.1:47821"
    const m = /^n.*:(\d+)->.*:(\d+)$/.exec(line);
    if (m) out.push({ clientPort: Number(m[1]), serverPort: Number(m[2]), uid });
  }
  return out;
}

function defaultSources(platform: NodeJS.Platform, uid: number, env: NodeJS.ProcessEnv, procRoot: string): PeerSources {
  if (platform === "linux") return { all: async () => procSockets(procRoot), allMode: "proc" };
  if (platform === "darwin")
    return { all: () => netstatSockets(env), own: () => lsofOwnSockets(uid, env), allMode: "netstat" };
  return {};
}

export interface PeerCheckOptions {
  /** mcpd's uid: its own connections and root's are let in. */
  uid: number;
  platform?: NodeJS.Platform;
  procRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** Replaces the system's socket lists (tests). */
  sources?: PeerSources;
  /** Least time between two runs of the same list, in ms (default 200). */
  gapMs?: number;
}

export class PeerCheck {
  private readonly all?: Coalesced<PeerSocket[] | undefined>;
  private readonly own?: Coalesced<PeerSocket[] | undefined>;
  private readonly allMode: "proc" | "netstat";
  /** Off after a failed self-test; checks wait for a self-test that is running. */
  private active = true;
  private testing?: Promise<unknown>;

  constructor(private readonly opts: PeerCheckOptions) {
    const sources =
      opts.sources ??
      defaultSources(opts.platform ?? process.platform, opts.uid, opts.env ?? process.env, opts.procRoot ?? "/proc");
    const gap = opts.gapMs ?? 200;
    const safe = (f: () => Promise<PeerSocket[] | undefined>) => () => f().catch(() => undefined);
    if (sources.all) this.all = new Coalesced(safe(sources.all), gap);
    if (sources.own) this.own = new Coalesced(safe(sources.own), gap);
    this.allMode = sources.allMode ?? "proc";
  }

  /** Whether the client of a connection (its port, mcpd's port) is this user, root, or someone else. */
  async check(clientPort: number, serverPort: number): Promise<PeerVerdict> {
    await this.testing;
    if (!this.active) return "unknown";
    return (await this.resolve(clientPort, serverPort)).verdict;
  }

  private async resolve(
    clientPort: number,
    serverPort: number,
  ): Promise<{ verdict: PeerVerdict; mode: PeerCheckMode }> {
    const since = performance.now();
    const match = (s: PeerSocket) => s.clientPort === clientPort && s.serverPort === serverPort;
    const row = (await this.all?.get(since))?.find((s) => match(s) && s.uid !== undefined);
    if (row?.uid !== undefined)
      return {
        verdict: row.uid === this.opts.uid || row.uid === 0 ? "allow" : "refuse",
        mode: this.allMode,
      };
    const own = await this.own?.get(since);
    if (!own) return { verdict: "unknown", mode: "off" };
    return { verdict: own.some(match) ? "allow" : "refuse", mode: "lsof" };
  }

  /**
   * Connect to mcpd's own port and see whether the connection's user can be told, and how.
   * "off" means every connection is let in on its token alone.
   */
  async selfTest(serverPort: number, timeoutMs = 5000): Promise<{ mode: PeerCheckMode; detail?: string }> {
    const test = this.runSelfTest(serverPort, timeoutMs);
    this.testing = test.catch(() => undefined);
    const result = await test;
    this.active = result.mode !== "off";
    this.testing = undefined;
    return result;
  }

  private async runSelfTest(serverPort: number, timeoutMs: number): Promise<{ mode: PeerCheckMode; detail?: string }> {
    const socket = connect({ host: "127.0.0.1", port: serverPort });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
        socket.setTimeout(timeoutMs, () => reject(new Error("timed out")));
      });
      const r = await this.resolve(socket.localPort ?? 0, serverPort);
      if (r.verdict === "allow") return { mode: r.mode };
      return {
        mode: "off",
        detail:
          r.verdict === "unknown"
            ? "the system did not list mcpd's own test connection"
            : "the system named another user for mcpd's own test connection",
      };
    } catch (err) {
      return { mode: "off", detail: `the test connection failed: ${(err as Error).message}` };
    } finally {
      socket.destroy();
    }
  }
}
