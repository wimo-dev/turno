import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { replaceFileSync } from "turno-core/paths";
import { type ProcTable, pidAlive, readProcTable } from "turno-core/process";
import { identityStateDir } from "./ids.js";

/**
 * What a running server of an identity says about its browser, for `status`, `show` and
 * `background status`: `<state>/browser/identities/<id>/servers/<pid>.json`, mode 600, one file
 * per server process (read mode lets several servers run one identity at once).
 *
 * The server writes what only it knows: the engine, the browser's pid, when the browser launched
 * and how long the launch took, the pages the tab governor counts (open, and parked on
 * about:blank) and when a page last navigated. It writes when one of them changes, and removes
 * the file when it exits. The reader measures memory itself (`treeMemory`), at the moment it
 * asks, so a server never spends a call on it; a file whose process is gone (a server killed with
 * SIGKILL) is removed by the next reader.
 */

export interface BrowserStats {
  engine: string;
  /** The browser process turno started, when the engine names it (not in attach mode). */
  pid: number | null;
  launchedAt: string;
  /** From the launch request to a browser ready for the first call. */
  launchMs: number;
  /** The pages the tab governor counts (in attach mode, the agent's), and how many are parked. */
  pages: { open: number; parked: number };
  /** When a page last navigated, parking and restoring left out; null before the first. */
  lastNavigationAt: string | null;
}

/** This package's package.json: its version, and when it was written (installed). */
export const PACKAGE_JSON = fileURLToPath(new URL("../package.json", import.meta.url));
export const PACKAGE_VERSION = (JSON.parse(readFileSync(PACKAGE_JSON, "utf8")) as { version: string }).version;

export interface ServerStats {
  v: 1;
  pid: number;
  /** turno-browser's version; absent in servers of versions before it was written here. */
  version?: string;
  /** When the server process started. */
  startedAt: string;
  updatedAt: string;
  /** One per open browser; empty while none is open (before the first call, after the idle limit). */
  browsers: BrowserStats[];
  /** The server's own options that are on (`--nearest on` is `nearest`); absent when none is. */
  on?: string[];
}

function serversDir(id: string, env: NodeJS.ProcessEnv): string {
  return join(identityStateDir(id, env), "servers");
}

/**
 * This process's report for one identity. Each session backend that opens a browser sets its
 * entry (keyed by the backend) and deletes it when the browser closes; every change writes the
 * file at once, and only when its content changed.
 */
export class RuntimeReport {
  private readonly browsers = new Map<object, BrowserStats>();
  private readonly file: string;
  private readonly startedAt: string;
  private last = "";
  private on: string[] = [];

  constructor(
    private readonly id: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly pid = process.pid,
    private readonly now: () => number = Date.now,
  ) {
    this.file = join(serversDir(id, env), `${pid}.json`);
    this.startedAt = new Date(now() - process.uptime() * 1000).toISOString();
  }

  set(key: object, stats: BrowserStats): void {
    this.browsers.set(key, stats);
    this.write();
  }

  /** The server's own options that are on, as `show` lists them. */
  options(on: readonly string[]): void {
    this.on = [...on];
    this.write();
  }

  delete(key: object): void {
    if (this.browsers.delete(key)) this.write();
  }

  /** Removes the file (the server exits). */
  remove(): void {
    rmSync(this.file, { force: true });
    this.last = "";
  }

  private write(): void {
    const body: Omit<ServerStats, "updatedAt"> = {
      v: 1,
      pid: this.pid,
      version: PACKAGE_VERSION,
      startedAt: this.startedAt,
      browsers: [...this.browsers.values()],
      ...(this.on.length ? { on: this.on } : {}),
    };
    const key = JSON.stringify(body);
    if (key === this.last) return;
    this.last = key;
    try {
      mkdirSync(serversDir(this.id, this.env), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      const stats: ServerStats = { ...body, updatedAt: new Date(this.now()).toISOString() };
      writeFileSync(tmp, `${JSON.stringify(stats)}\n`, { mode: 0o600 });
      replaceFileSync(tmp, this.file);
    } catch {
      // A report for status only: a call never fails because it could not be written.
      this.last = "";
    }
  }
}

const reports = new Map<string, RuntimeReport>();
let exitHook = false;

/** This process's report for the identity, removed when the process exits. */
export function runtimeReport(id: string, env: NodeJS.ProcessEnv = process.env): RuntimeReport {
  const key = serversDir(id, env);
  let report = reports.get(key);
  if (!report) {
    report = new RuntimeReport(id, env);
    reports.set(key, report);
  }
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      for (const r of reports.values()) r.remove();
    });
  }
  return report;
}

function isStats(v: unknown): v is ServerStats {
  const s = v as Partial<ServerStats> | null;
  return (
    typeof s === "object" &&
    s !== null &&
    s.v === 1 &&
    typeof s.pid === "number" &&
    Number.isSafeInteger(s.pid) &&
    s.pid > 0 &&
    typeof s.startedAt === "string" &&
    Array.isArray(s.browsers)
  );
}

/** How far after a report's `startedAt` its process may have started (clock rounding, slow start). */
const START_SLACK_MS = 5_000;

/**
 * When process `pid` started, in epoch milliseconds, where the system says (Linux, macOS); else
 * undefined.
 */
function processStartMs(pid: number, platform: NodeJS.Platform = process.platform): number | undefined {
  try {
    if (platform === "linux") {
      // Field 22 of /proc/<pid>/stat: clock ticks (USER_HZ, 100) after boot; the name in field 2 may hold spaces.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      const btime = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      const ms = (btime + ticks / 100) * 1000;
      return Number.isFinite(ms) ? ms : undefined;
    }
    if (platform === "darwin") {
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C" },
      });
      const ms = Date.parse(out.trim());
      return Number.isFinite(ms) ? ms : undefined;
    }
  } catch {
    /* gone, or not readable */
  }
  return undefined;
}

/**
 * True when the server that wrote a report started at `startedAt` still runs as `pid`: the pid is
 * alive and its process did not start after the server did (a pid the system gave to another
 * process since). Where the start is not known (Windows), alive is enough.
 */
export function serverAlive(pid: number, startedAt: string): boolean {
  if (!pidAlive(pid)) return false;
  const started = processStartMs(pid);
  return started === undefined || started <= Date.parse(startedAt) + START_SLACK_MS;
}

/**
 * The reports of the identity's running servers, oldest first. A report whose server is gone (its
 * process exited, or its pid now belongs to a process that started later) is removed; one that
 * cannot be read is left out.
 */
export function readServerStats(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
  alive: (pid: number, startedAt: string) => boolean = serverAlive,
): ServerStats[] {
  const dir = serversDir(id, env);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return [];
  }
  const out: ServerStats[] = [];
  for (const name of names) {
    const pid = Number(name.slice(0, -".json".length));
    let v: unknown;
    try {
      v = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      // Being replaced, or not a report: left out, and removed once its pid is gone.
      if (!pidAlive(pid)) rmSync(join(dir, name), { force: true });
      continue;
    }
    if (!isStats(v) || v.pid !== pid) continue;
    if (!alive(pid, v.startedAt)) {
      rmSync(join(dir, name), { force: true });
      continue;
    }
    out.push(v);
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export interface TreeMemory {
  /** `pss` where the system gives it (Linux), else `rss`, which counts shared pages in each process. */
  metric: "pss" | "rss";
  /** The server and every process under it (the browser it started and the browser's own). */
  totalBytes: number;
  /** The server process alone. */
  serverBytes: number;
  /** `totalBytes` less `serverBytes`: the browser and its processes. */
  browserBytes: number;
  processes: number;
}

/** The pid and every process under it in the table, the pid first. */
export function processTree(root: number, table: ProcTable): number[] {
  const children = new Map<number, number[]>();
  for (const p of table.values()) {
    if (p.pid === p.ppid) continue;
    const list = children.get(p.ppid) ?? [];
    list.push(p.pid);
    children.set(p.ppid, list);
  }
  const out: number[] = [];
  const queue = [root];
  const seen = new Set<number>();
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** The kB value of a `Name:   123 kB` line of a /proc file, in bytes. */
export function procKb(text: string, name: string): number | undefined {
  const m = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text);
  return m ? Number(m[1]) * 1024 : undefined;
}

/** `ps -o pid=,rss=` output (rss in KiB), in bytes per pid. */
export function parsePsRss(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), Number(m[2]) * 1024);
  }
  return out;
}

export interface MemoryOptions {
  platform?: NodeJS.Platform;
  table?: ProcTable;
  /** Reads a /proc file (Linux); throws when it cannot. */
  readProc?: (path: string) => string;
  /** Runs `ps -o pid=,rss= -p <pids>` (macOS). */
  psRss?: (pids: number[]) => string;
}

/** True for the error of a /proc file whose process exited since the table was read. */
const gone = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
};

/**
 * Memory per pid on Linux: PSS from smaps_rollup when every process gives it, else RSS. A process
 * that exited meanwhile is left out, and so is a zombie (its smaps_rollup is empty: it holds no
 * memory).
 */
function linuxMemory(
  pids: number[],
  read: (path: string) => string,
): { metric: "pss" | "rss"; bytes: Map<number, number> } {
  const pss = new Map<number, number>();
  let all = true;
  for (const pid of pids) {
    let text: string;
    try {
      text = read(`/proc/${pid}/smaps_rollup`);
    } catch (error) {
      if (gone(error)) continue;
      all = false;
      break;
    }
    const v = procKb(text, "Pss");
    if (v !== undefined) pss.set(pid, v);
    else if (text.trim()) {
      all = false;
      break;
    }
  }
  if (all) return { metric: "pss", bytes: pss };
  const rss = new Map<number, number>();
  for (const pid of pids) {
    try {
      const v = procKb(read(`/proc/${pid}/status`), "VmRSS");
      if (v !== undefined) rss.set(pid, v);
    } catch {
      /* gone since the table was read */
    }
  }
  return { metric: "rss", bytes: rss };
}

/**
 * The memory of a server and every process under it, measured now. PSS on Linux (each shared page
 * split among the processes that map it, so the sum is what the tree costs), RSS on macOS (PSS is
 * not exposed there, so pages shared between Chrome's processes count once per process and the sum
 * runs high). Undefined on Windows, or when the process table cannot be read.
 */
export function treeMemory(root: number, opts: MemoryOptions = {}): TreeMemory | undefined {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin") return undefined;
  const table = opts.table ?? readProcTable(platform);
  if (!table?.has(root)) return undefined;
  const pids = processTree(root, table);
  let metric: "pss" | "rss";
  let bytes: Map<number, number>;
  if (platform === "linux") ({ metric, bytes } = linuxMemory(pids, opts.readProc ?? ((p) => readFileSync(p, "utf8"))));
  else {
    metric = "rss";
    const ps =
      opts.psRss ??
      ((list: number[]) =>
        execFileSync("ps", ["-o", "pid=,rss=", "-p", list.join(",")], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          env: { PATH: process.env.PATH || "/bin:/usr/bin", LC_ALL: "C" },
          timeout: 5000,
        }));
    try {
      bytes = parsePsRss(ps(pids));
    } catch (error) {
      // ps exits 1 when one of the pids is gone; what it printed still counts.
      const out = (error as { stdout?: string }).stdout;
      if (typeof out !== "string") return undefined;
      bytes = parsePsRss(out);
    }
  }
  if (!bytes.has(root)) return undefined;
  let total = 0;
  for (const v of bytes.values()) total += v;
  const server = bytes.get(root)!;
  return { metric, totalBytes: total, serverBytes: server, browserBytes: total - server, processes: bytes.size };
}

/** A byte count for a person: "462 MB". */
export function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2).toLocaleString("en-US")} MB`;
}

/** A running server as `status`, `show` and `background status` report it. */
export interface ServerView extends ServerStats {
  /** Null where it is not measured (Windows) or the process table cannot be read. */
  memory: TreeMemory | null;
}

/** The identity's running servers with their memory measured now; the process table is read once. */
export function serverViews(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: MemoryOptions & { alive?: (pid: number, startedAt: string) => boolean } = {},
): ServerView[] {
  const servers = readServerStats(id, env, opts.alive);
  if (!servers.length) return [];
  const platform = opts.platform ?? process.platform;
  const table = opts.table ?? (platform === "linux" || platform === "darwin" ? readProcTable(platform) : undefined);
  return servers.map((s) => ({ ...s, memory: (table && treeMemory(s.pid, { ...opts, table })) ?? null }));
}
