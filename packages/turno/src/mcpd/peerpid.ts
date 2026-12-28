import { execFile } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface PeerOptions {
  platform?: NodeJS.Platform;
  /** Root of the proc filesystem (tests point it at a fake tree). */
  procRoot?: string;
  /** PATH used to find lsof, netstat and ps. */
  env?: NodeJS.ProcessEnv;
}

/** portOwner's options: a pid to check first, such as the one mcpd reports. */
export interface PortOwnerOptions extends PeerOptions {
  pid?: number;
  /** How long lsof may take before turno gives up on it (default 3 s). */
  lsofTimeoutMs?: number;
}

/** One row of /proc/net/tcp or tcp6. */
interface TcpRow {
  /** Local address in the file's hex form, such as 0100007F for 127.0.0.1. */
  localAddr: string;
  /** Remote address in the same form. */
  remoteAddr: string;
  localPort: number;
  remotePort: number;
  /** Hex state: 01 established, 0A listen. */
  state: string;
  uid: number;
  inode: string;
}

function hexPort(addr: string | undefined): number {
  const port = addr?.split(":").pop();
  return port ? Number.parseInt(port, 16) : Number.NaN;
}

/** Parse the rows of /proc/net/tcp and /proc/net/tcp6 (empty when they do not exist). */
function procTcpRows(procRoot = "/proc"): TcpRow[] {
  return procTcpTable(procRoot) ?? [];
}

/** The rows of /proc/net/tcp and tcp6, or undefined when neither can be read. */
export function procTcpTable(procRoot = "/proc"): TcpRow[] | undefined {
  const rows: TcpRow[] = [];
  let read = false;
  for (const name of ["tcp", "tcp6"]) {
    let text: string;
    try {
      text = readFileSync(join(procRoot, "net", name), "utf8");
      read = true;
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10) continue;
      rows.push({
        localAddr: (f[1] ?? "").split(":")[0]?.toUpperCase() ?? "",
        remoteAddr: (f[2] ?? "").split(":")[0]?.toUpperCase() ?? "",
        localPort: hexPort(f[1]),
        remotePort: hexPort(f[2]),
        state: f[3] ?? "",
        uid: Number(f[7]),
        inode: f[9] ?? "",
      });
    }
  }
  return read ? rows : undefined;
}

/** PID of the process holding socket `inode`, scanning the fds we are allowed to read. */
function pidOfInode(inode: string, procRoot = "/proc", skip?: number): number | undefined {
  if (!inode || inode === "0") return undefined;
  const want = `socket:[${inode}]`;
  let pids: string[];
  try {
    pids = readdirSync(procRoot).filter((n) => /^\d+$/.test(n));
  } catch {
    return undefined;
  }
  for (const pid of pids) {
    if (Number(pid) === skip) continue;
    let fds: string[];
    try {
      fds = readdirSync(join(procRoot, pid, "fd"));
    } catch {
      continue; // another user's process, or gone
    }
    for (const fd of fds) {
      try {
        if (readlinkSync(join(procRoot, pid, "fd", fd)) === want) return Number(pid);
      } catch {
        /* closed meanwhile */
      }
    }
  }
  return undefined;
}

async function lsofPeer(remotePort: number, self: number, env: NodeJS.ProcessEnv): Promise<number | undefined> {
  try {
    const { stdout } = await run("lsof", ["-nP", `-iTCP:${remotePort}`, "-sTCP:ESTABLISHED", "-Fpn"], {
      timeout: 3000,
      env,
    });
    let pid: number | undefined;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      // The client side is the socket whose local port is remotePort: "n127.0.0.1:<remotePort>->..."
      if (line.startsWith("n") && pid && pid !== self && line.slice(1).split("->")[0]?.endsWith(`:${remotePort}`))
        return pid;
    }
  } catch {
    // lsof missing or nothing found
  }
  return undefined;
}

/**
 * PID of the local process that owns the client side of a TCP connection to mcpd. Used when a
 * session did not send X-Turno-Pid (not started by a launcher). On Linux it reads
 * /proc/net/tcp(6) and /proc/<pid>/fd; elsewhere, or when that finds nothing, it asks lsof;
 * without either it gives up.
 */
export async function peerPid(
  remotePort: number,
  self = process.pid,
  opts: PeerOptions = {},
): Promise<number | undefined> {
  const platform = opts.platform ?? process.platform;
  if (platform === "linux") {
    const procRoot = opts.procRoot ?? "/proc";
    const row = procTcpRows(procRoot).find((r) => r.localPort === remotePort && r.state === "01");
    const pid = row ? pidOfInode(row.inode, procRoot, self) : undefined;
    if (pid) return pid;
  }
  return lsofPeer(remotePort, self, opts.env ?? process.env);
}

export interface PortOwner {
  pid?: number;
  uid?: number;
  command?: string;
  /**
   * Why nothing could name the owner, as a clause for messages ("lsof did not answer within
   * 3 s"). Set only on an owner turno knows nothing about, so callers can say turno cannot tell
   * instead of calling it another user's.
   */
  unknown?: string;
}

/** Whether something accepts TCP connections on 127.0.0.1:`port`, the address mcpd binds. */
function listensOn(port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (yes: boolean) => {
      socket.destroy();
      resolve(yes);
    };
    socket.setTimeout(timeoutMs, () => done(true)); // accepted the SYN but slow to finish: busy
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function parseLsof(stdout: string): PortOwner | undefined {
  const owner: PortOwner = {};
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p") && owner.pid === undefined) owner.pid = Number(line.slice(1));
    else if (line.startsWith("c") && owner.command === undefined) owner.command = line.slice(1);
    else if (line.startsWith("u") && owner.uid === undefined) owner.uid = Number(line.slice(1));
  }
  return owner.pid !== undefined ? owner : undefined;
}

/** One row of macOS `netstat -anv -p tcp`: addresses as `127.0.0.1.47821` or `*.47821`. */
interface NetstatRow {
  local: string;
  foreign: string;
  state: string;
  pid?: number;
}

/**
 * Parse macOS `netstat -anv -p tcp`. Unlike lsof, it lists the sockets of every user with the
 * owning pid, so a port held by another user is seen. The columns past `(state)` differ by
 * release, so the header says where the pid is:
 * - older releases: `rhiwat shiwat pid epid state options`, options as 0x hex;
 * - macOS 14 and 15: `rxbytes txbytes rhiwat shiwat pid epid state options`;
 * - macOS 26: `rxbytes txbytes rhiwat shiwat process:pid state options` (the name may contain
 *   spaces and colons, so the pid is the last `:<digits>` past the state column).
 * The pid is never read from a fixed place: in the newer layouts the older pid's place holds a
 * buffer size (often 131072). Without a header, only a `name:pid` field or the older layout's
 * 0x options say where it is; otherwise the row gets no pid, and portOwner asks lsof instead.
 */
export function parseNetstat(stdout: string): NetstatRow[] {
  const rows: NetstatRow[] = [];
  const lines = stdout.split("\n");
  const header = lines.find((l) => l.includes("(state)"));
  const columns = header
    ? header
        .slice(header.indexOf("(state)") + "(state)".length)
        .trim()
        .split(/\s+/)
    : [];
  const named = columns.includes("process:pid");
  const pidColumn = columns.indexOf("pid");
  for (const line of lines) {
    const f = line.trim().split(/\s+/);
    if (!/^tcp[46]*$/.test(f[0] ?? "") || f.length < 6) continue;
    const rest = f.slice(6);
    const colonPid = rest
      .map((x) => /:(\d+)$/.exec(x)?.[1])
      .filter((x) => x !== undefined)
      .pop();
    let pid = Number.NaN;
    if (named) pid = Number(colonPid);
    else if (pidColumn >= 0) pid = Number(rest[pidColumn]);
    else if (!header && colonPid !== undefined) pid = Number(colonPid);
    else if (!header && /\s0x[0-9a-f]+/i.test(line)) pid = Number(f[8]);
    rows.push({
      local: f[3] ?? "",
      foreign: f[4] ?? "",
      state: f[5] ?? "",
      ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}),
    });
  }
  return rows;
}

/** Split `127.0.0.1.47821` (netstat's form) into address and port. */
export function netstatAddr(a: string): { host: string; port: number } {
  const i = a.lastIndexOf(".");
  return { host: a.slice(0, i), port: Number(a.slice(i + 1)) };
}

/**
 * macOS system tools by absolute path: always there, and found even when PATH lacks /usr/sbin.
 * An owner turno cannot name counts as another user, so a missing tool would refuse mcpd.
 * netstat can come back empty for a process macOS does not let see the network (it then
 * filters the list); lsof still names this user's own processes.
 */
const MACOS_NETSTAT = "/usr/sbin/netstat";
export const MACOS_LSOF = "/usr/sbin/lsof";
export const MACOS_PS = "/bin/ps";

export async function netstatRows(env: NodeJS.ProcessEnv): Promise<NetstatRow[] | undefined> {
  try {
    const { stdout } = await run(MACOS_NETSTAT, ["-anv", "-p", "tcp"], { timeout: 3000, env, maxBuffer: 16 << 20 });
    return parseNetstat(stdout);
  } catch {
    return undefined;
  }
}

/** Owner uid and command of `pid` (ps sees every user's processes). */
async function processOwner(pid: number, env: NodeJS.ProcessEnv): Promise<PortOwner> {
  try {
    const { stdout } = await run(MACOS_PS, ["-o", "uid=", "-o", "comm=", "-p", String(pid)], { timeout: 3000, env });
    const m = /^\s*(\d+)\s+(.*)$/.exec(stdout.trim());
    if (m) {
      const command = m[2]!.trim().split("/").pop();
      return { pid, uid: Number(m[1]), ...(command ? { command } : {}) };
    }
  } catch {
    /* gone, or no ps */
  }
  return { pid };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "*", "::ffff:127.0.0.1"]);

/** /proc/net/tcp(6) local addresses that receive connections to 127.0.0.1. */
const PROC_LOOPBACK = new Set([
  "0100007F", // 127.0.0.1
  "00000000", // 0.0.0.0
  "00000000000000000000000000000000", // ::
  "0000000000000000FFFF00000100007F", // ::ffff:127.0.0.1
]);

/**
 * Which process listens on 127.0.0.1:`port`, as far as this user can tell. Undefined when the
 * port is free; an empty object when something listens but the system cannot say what. A
 * result without `uid` means the owner is unknown, which callers treat as another user.
 *
 * On Linux /proc/net/tcp carries the uid of every socket. On macOS netstat names the pid of
 * any user's socket and ps its uid; lsof is the fallback, but as a normal user it sees only
 * that user's processes. A free port is told by a refused connection without running anything.
 */
export async function portOwner(port: number, opts: PortOwnerOptions = {}): Promise<PortOwner | undefined> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform === "linux") {
    const procRoot = opts.procRoot ?? "/proc";
    const row = procTcpRows(procRoot).find(
      (r) => r.localPort === port && r.state === "0A" && PROC_LOOPBACK.has(r.localAddr),
    );
    if (row) {
      const pid = pidOfInode(row.inode, procRoot);
      let command: string | undefined;
      try {
        if (pid) command = readFileSync(join(procRoot, String(pid), "comm"), "utf8").trim();
      } catch {
        /* gone */
      }
      return { uid: row.uid, ...(pid ? { pid } : {}), ...(command ? { command } : {}) };
    }
  }
  if (!(await listensOn(port))) return undefined;
  if (platform === "darwin") {
    const row = (await netstatRows(env))?.find((r) => {
      const a = netstatAddr(r.local);
      return r.state === "LISTEN" && a.port === port && LOOPBACK_HOSTS.has(a.host) && r.pid !== undefined;
    });
    if (row?.pid !== undefined) return processOwner(row.pid, env);
  }
  const lsofTimeoutMs = opts.lsofTimeoutMs ?? 3000;
  const bin = platform === "darwin" ? MACOS_LSOF : "lsof";
  const lsof = async (args: string[]): Promise<{ owner: PortOwner } | { reason: string }> => {
    try {
      const { stdout } = await run(bin, ["-nP", ...args, `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpcu"], {
        timeout: lsofTimeoutMs,
        env,
      });
      const owner = parseLsof(stdout);
      return owner ? { owner } : { reason: `${bin} lists no listener on it` };
    } catch (err) {
      const e = err as { code?: string | number; killed?: boolean; stdout?: string; message?: string };
      if (e.code === "ENOENT") return { reason: `${bin} is not installed or not on PATH` };
      if (e.killed) return { reason: `${bin} did not answer within ${lsofTimeoutMs / 1000} s` };
      // lsof exits 1 when it finds nothing.
      if (e.code === 1 && !e.stdout?.trim()) return { reason: `${bin} lists no listener on it` };
      return { reason: `${bin} failed (${e.code ?? e.message})` };
    }
  };
  if (opts.pid !== undefined) {
    const own = await lsof(["-a", "-p", String(opts.pid)]);
    if ("owner" in own) return own.owner;
  }
  const any = await lsof([]);
  if ("owner" in any) return any.owner;
  return { unknown: platform === "darwin" ? `netstat names no pid for it and ${any.reason}` : any.reason };
}

/** "node (pid 123, uid 501)" for messages. */
export function describeOwner(o: PortOwner | undefined): string {
  if (!o) return "another process";
  const bits = [o.pid !== undefined ? `pid ${o.pid}` : "", o.uid !== undefined ? `uid ${o.uid}` : ""].filter(Boolean);
  return `${o.command ?? "a process"}${bits.length ? ` (${bits.join(", ")})` : ""}`;
}
