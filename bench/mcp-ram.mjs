#!/usr/bin/env node
// Measures the memory of MCP servers with and without the turno gateway.
//
//   pnpm bench:mcp-ram [--sessions 4] [--npx] [--out bench/results.json]
//   node bench/mcp-ram.mjs --show bench/results/<file>.json   print a saved result as a table
//
// Direct: every "session" starts every server itself over stdio, the way an agent does with a
// plain mcpServers entry, then runs initialize and tools/list. --npx starts them through
// `npx -y <package>`, as most server READMEs suggest. Gateway: the same sessions connect to one
// turno mcpd (shared scope) in a throwaway HOME, first with an empty tool cache (each server
// starts once to learn its tools) and then with a warm cache (nothing starts until a tool runs).
// Each session authenticates the way a synced agent config does: with the token of its own
// profile, derived from the master token in mcpd.token (mcpd refuses the master token itself).
// Memory is the sum of resident set sizes of every process involved, read from `ps`, and is
// also split by process: mcpd itself and each server with its child processes.
//
// It installs the servers into a temporary folder and never touches your own config.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/turno/dist/cli/main.js");
const TOKENS = join(ROOT, "packages/turno/dist/mcpd/tokens.js");
const require = createRequire(join(ROOT, "packages/turno/package.json"));
const sdk = (p) => import(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${p}`)).href);

/** Popular local servers that start without an API key. Versions are pinned for repeatable runs. */
const SERVERS = [
  { name: "playwright", pkg: "@playwright/mcp", version: "0.0.85", bin: "playwright-mcp" },
  { name: "devtools", pkg: "chrome-devtools-mcp", version: "1.13.0", bin: "chrome-devtools-mcp" },
  {
    name: "filesystem",
    pkg: "@modelcontextprotocol/server-filesystem",
    version: "2.3.0",
    bin: "mcp-server-filesystem",
    args: ["/tmp"],
  },
  { name: "memory", pkg: "@modelcontextprotocol/server-memory", version: "2.1.1", bin: "mcp-server-memory" },
  {
    name: "thinking",
    pkg: "@modelcontextprotocol/server-sequential-thinking",
    version: "2.1.1",
    bin: "mcp-server-sequential-thinking",
  },
  { name: "context7", pkg: "@upstash/context7-mcp", version: "4.7.0", bin: "context7-mcp" },
];

const { values } = parseArgs({
  options: {
    sessions: { type: "string", default: "4" },
    npx: { type: "boolean", default: false },
    out: { type: "string" },
    keep: { type: "boolean", default: false },
    show: { type: "string" },
  },
});
const SESSIONS = Number(values.sessions);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** What a signal handler must clean up: the running mcpd and the temp folder (it holds the master token). */
const live = { daemon: undefined, work: undefined, signal: undefined };
const mib = (kib) => Math.round(kib / 1024);

/** Every process: pid, parent, RSS in KiB and command line. */
function processTable() {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss=,args="], { encoding: "utf8", maxBuffer: 1 << 26 })
    .trim()
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map(([, pid, ppid, rss, args]) => ({ pid: Number(pid), ppid: Number(ppid), rss: Number(rss), args }));
  const kids = new Map();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r.pid]);
  return { byPid: new Map(rows.map((r) => [r.pid, r])), kids };
}

/** The pids of a process and all its descendants. */
function subtree(table, root) {
  const seen = new Set();
  const stack = [root];
  while (stack.length) {
    const p = stack.pop();
    if (seen.has(p) || !table.byPid.has(p)) continue;
    seen.add(p);
    stack.push(...(table.kids.get(p) ?? []));
  }
  return [...seen];
}

/** Which server a command line runs, by its bin or package name (some servers set their process title). */
function serverOf(args) {
  const s = SERVERS.find((x) => args.includes(x.bin) || args.includes(x.pkg));
  return s?.name ?? args.split(" ")[0].split("/").pop();
}

/** Adds a subtree's memory to `into[label]`. */
function addTo(into, label, table, pids) {
  into[label] ??= { kib: 0, processes: 0 };
  const e = into[label];
  for (const p of pids) e.kib += table.byPid.get(p).rss;
  e.processes += pids.length;
}

function finish(groups) {
  return Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, { mib: mib(v.kib), processes: v.processes }]));
}

const total = (groups) => ({
  mib: mib(Object.values(groups).reduce((a, v) => a + v.kib, 0)),
  processes: Object.values(groups).reduce((a, v) => a + v.processes, 0),
});

/** Direct mode: each root pid is one server started by one session; groups them by server. */
function measureDirect(roots) {
  const table = processTable();
  const groups = {};
  for (const [name, pid] of roots) addTo(groups, name, table, subtree(table, pid));
  return { ...total(groups), byServer: finish(groups) };
}

/** Gateway mode: mcpd's own RSS, then each child of mcpd with its descendants. */
function measureGateway(daemonPid) {
  const table = processTable();
  if (!table.byPid.has(daemonPid)) throw new Error(`mcpd (pid ${daemonPid}) is not running`);
  const groups = {};
  addTo(groups, "mcpd", table, [daemonPid]);
  for (const kid of table.kids.get(daemonPid) ?? [])
    addTo(groups, serverOf(table.byPid.get(kid).args), table, subtree(table, kid));
  const { mcpd, ...servers } = finish(groups);
  return { ...total(groups), mcpd, servers };
}

function install(dir) {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "bench", private: true }));
  const specs = SERVERS.map((s) => `${s.pkg}@${s.version}`);
  process.stderr.write(`installing ${specs.length} servers into ${dir}\n`);
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--silent", ...specs], { cwd: dir, stdio: "inherit" });
}

const binPath = (dir, s) => join(dir, "node_modules/.bin", s.bin);

/** initialize and tools/list; any HTTP or protocol error, or a server with no tools, ends the run. */
async function listOver(transport, label) {
  const { Client } = await sdk("client/index.js");
  const client = new Client({ name: "bench", version: "1" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    if (!tools.length) throw new Error("listed no tools");
    return client;
  } catch (err) {
    await client.close().catch(() => {});
    throw new Error(`${label}: ${err.message}`, { cause: err });
  }
}

async function direct(dir) {
  const { StdioClientTransport } = await sdk("client/stdio.js");
  const clients = [];
  const roots = [];
  try {
    for (let i = 0; i < SESSIONS; i++) {
      for (const s of SERVERS) {
        const t = values.npx
          ? new StdioClientTransport({
              command: "npx",
              args: ["-y", `${s.pkg}@${s.version}`, ...(s.args ?? [])],
              cwd: dir,
              stderr: "ignore",
            })
          : new StdioClientTransport({ command: binPath(dir, s), args: s.args ?? [], stderr: "ignore" });
        clients.push(await listOver(t, `direct ${s.name} session ${i}`));
        roots.push([s.name, t.pid]);
      }
    }
    await sleep(3000);
    return measureDirect(roots);
  } finally {
    for (const c of clients) await c.close().catch(() => {});
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Starts mcpd and resolves once it listens; rejects if it exits first. */
function startDaemon(env) {
  const child = spawn(process.execPath, [CLI, "mcp", "daemon", "run"], { env, stdio: ["ignore", "ignore", "pipe"] });
  live.daemon = child;
  let err = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`mcpd did not start in 15 s: ${err.trim()}`));
    }, 15_000);
    child.stderr.on("data", (b) => {
      err += b;
      if (/mcpd listening on/.test(err)) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`mcpd exited (${code}) before it listened: ${err.trim()}`));
    });
  });
}

async function stopDaemon(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await Promise.race([gone, sleep(5000).then(() => child.kill("SIGKILL"))]);
}

async function gateway(dir, home) {
  const port = await freePort();
  const toml = SERVERS.map(
    (s) =>
      `[server.${s.name}]\ncommand = ${JSON.stringify(binPath(dir, s))}\nargs = ${JSON.stringify(s.args ?? [])}\nscope = "shared"\n`,
  ).join("\n");
  const config = join(home, ".config/turno");
  const state = join(home, ".local/state/turno");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "mcp.toml"), toml);
  writeFileSync(join(config, "config.toml"), `[mcpd]\nport = ${port}\n`);
  // Every turno and XDG root points into the throwaway HOME, whatever the caller's environment says.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("TURNO_") && !k.startsWith("XDG_")),
  );
  const env = {
    ...inherited,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TURNO_CONFIG_DIR: config,
    TURNO_STATE_DIR: state,
    TURNO_DATA_DIR: join(home, ".local/share/turno"),
  };
  const { profileToken } = await import(pathToFileURL(TOKENS).href);
  const { StreamableHTTPClientTransport } = await sdk("client/streamableHttp.js");

  const round = async (daemon) => {
    const master = readFileSync(join(state, "mcpd.token"), "utf8").trim();
    const clients = [];
    try {
      for (let i = 0; i < SESSIONS; i++) {
        for (const s of SERVERS) {
          const t = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/${s.name}`), {
            requestInit: {
              headers: {
                Authorization: `Bearer ${profileToken(master, `p${i}`)}`,
                "X-Turno-Pid": String(process.pid),
              },
            },
          });
          clients.push(await listOver(t, `gateway ${s.name} session ${i}`));
        }
      }
      await sleep(3000);
      return measureGateway(daemon.pid);
    } finally {
      for (const c of clients) await c.close().catch(() => {});
    }
  };

  let daemon = await startDaemon(env);
  try {
    const cold = await round(daemon);
    const missing = SERVERS.filter((s) => !cold.servers[s.name]).map((s) => s.name);
    if (missing.length)
      throw new Error(
        `with an empty cache mcpd should run every server; not running: ${missing}; running: ${Object.keys(cold.servers)}`,
      );
    await stopDaemon(daemon);
    // Restart with the tool cache the first round wrote: nothing starts until a tool is called.
    daemon = await startDaemon(env);
    const warm = await round(daemon);
    return { cold, warm };
  } finally {
    await stopDaemon(daemon);
    live.daemon = undefined;
  }
}

function show(file) {
  const r = JSON.parse(readFileSync(file, "utf8"));
  const n = (x) => x.toLocaleString("en-US").padStart(6);
  const row = (label, m) =>
    `  ${label.padEnd(30)}${n(m.mib)} MiB  ${String(m.processes).padStart(2)} ${m.processes === 1 ? "process" : "processes"}`;
  console.log(`${r.sessions} sessions x ${r.servers.length} MCP servers (${r.machine})`);
  console.log(row(`each session starts its own`, r.direct));
  console.log(row("turno, all servers running", r.gatewayColdCache));
  if (r.gatewayColdCache.mcpd) console.log(row("  mcpd", r.gatewayColdCache.mcpd));
  for (const [k, v] of Object.entries(r.gatewayColdCache.servers ?? {})) console.log(row(`  ${k}`, v));
  console.log(row("turno, idle", r.gatewayWarmCache));
}

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

function runInfo() {
  const now = new Date();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" }).format(now);
  const os = process.platform === "darwin" ? `macOS ${sh("sw_vers", ["-productVersion"])}` : process.platform;
  return {
    date: now.toISOString(),
    startedLocal: `${local} ${timeZone}`,
    command: `node bench/mcp-ram.mjs ${process.argv.slice(2).join(" ")}`.trim(),
    machine: `${sh("sysctl", ["-n", "machdep.cpu.brand_string"])}, ${Math.round(Number(sh("sysctl", ["-n", "hw.memsize"])) / 2 ** 30)} GB, ${os}`,
    loadAverage: loadavg().map((x) => Math.round(x * 100) / 100),
    node: process.version,
    turno: JSON.parse(readFileSync(join(ROOT, "packages/turno/package.json"), "utf8")).version,
  };
}

async function main() {
  if (values.show) return show(values.show);
  if (!existsSync(CLI) || !existsSync(TOKENS)) throw new Error("build first: pnpm build");
  const info = runInfo();
  const work = mkdtempSync(join(tmpdir(), "turno-bench-"));
  live.work = work;
  try {
    install(work);
    const d = await direct(work);
    const g = await gateway(work, join(work, "home"));
    const result = {
      ...info,
      sessions: SESSIONS,
      servers: SERVERS.map((s) => `${s.pkg}@${s.version}`),
      direct: { mode: values.npx ? "npx -y" : "installed binaries", ...d },
      gatewayColdCache: g.cold,
      gatewayWarmCache: g.warm,
    };
    const text = JSON.stringify(result, null, 2);
    console.log(text);
    if (values.out) writeFileSync(values.out, `${text}\n`);
  } finally {
    removeWork();
  }
}

/** Removes the temp folder unless --keep; a failure is reported on its own and never replaces the run's error. */
function removeWork() {
  const work = live.work;
  live.work = undefined;
  if (!work || values.keep) return;
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    console.error(`cleanup failed, remove ${work} by hand (it holds the bench's mcpd token): ${err.message}`);
  }
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, async () => {
    live.signal = signal;
    console.error(`bench interrupted (${signal}): stopping mcpd and removing the temp folder`);
    if (live.daemon) await stopDaemon(live.daemon).catch(() => {});
    removeWork();
    process.exit(code);
  });
}

try {
  await main();
} catch (err) {
  // Stopping mcpd on a signal makes the run fail too; the signal handler sets the exit code then.
  if (!live.signal) {
    console.error(`bench failed: ${err.message}`);
    process.exit(1);
  }
}
