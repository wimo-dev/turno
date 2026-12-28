import {
  type WriteStream,
  createWriteStream,
  existsSync,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type Config, loadConfig } from "../core/config.js";
import { atomicWrite } from "../core/journal.js";
import { type Manifest, parseManifest } from "../core/manifest.js";
import { PRIVATE_FILE_MODE, ensurePrivateDir, paths } from "../core/paths.js";
import { keychainResolver } from "../core/secrets.js";
import { packageInfo } from "../core/version.js";
import { DescriptionCache } from "./cache.js";
import { createCallLog } from "./calllog.js";
import { type BuiltinFactory, DefaultConnector, SDK_STEP_MS } from "./connectors.js";
import { Gateway, type GatewayOptions } from "./gateway.js";
import { ClientNames } from "./client-names.js";
import { InstanceManager, descriptionFingerprint } from "./instances.js";
import { connectMcpd, holderProblem } from "./hello.js";
import { PeerCheck, type PeerCheckMode } from "./peer-check.js";
import { describeOwner, peerPid } from "./peerpid.js";
import { flushBeforeExit } from "./oauth.js";
import { memoryPressureProbe } from "./pressure.js";
import { RssSampler } from "./rss.js";
import { pidAlive } from "../core/fsutil.js";
import {
  type StartError,
  daemonFiles,
  ensureToken,
  isMcpdProcess,
  loadConfigSafe,
  readLock,
  readToken,
} from "./state.js";

export { daemonFiles, loadConfigSafe, masterToken, mcpdPort, readStartError, readToken, rotateToken } from "./state.js";

/*
 * How mcpd stops, well under the 90 s systemd waits before SIGKILL: it takes no new call and starts
 * no server; calls in flight get STOP_DRAIN_MS; each stdio server gets its own stop (stdin closed,
 * its stop_grace, SIGTERM, 2 s, SIGKILL), one already under way included, so mcpd waits the longest
 * stop_grace among those running plus SERVER_STEPS_MS; a server process still there gets SIGTERM,
 * STOP_KILL_MS later SIGKILL, and STOP_KILL_MS more to be gone. `turno mcp daemon run` gives up
 * ABORT_MS before the bound (SIGKILL, ABORT_MS to be gone, exit): 15 s with no stop_grace, 73 s
 * with the 60 s maximum. launchd waits 20 s (ExitTimeOut, the plist sets none for mcpd) before its
 * SIGKILL, so there a stop_grace over 7 s can be cut short, as it could before.
 */
const STOP_DRAIN_MS = 3000;
const SERVER_STEPS_MS = 2 * SDK_STEP_MS;
const STOP_KILL_MS = 2000;
const STOP_MARGIN_MS = 2000;
const ABORT_MS = 1000;

/** How long a stop may take when the longest stop_grace among the running servers is `graceMs`. */
export function stopBound(graceMs: number): number {
  return STOP_DRAIN_MS + graceMs + SERVER_STEPS_MS + 2 * STOP_KILL_MS + STOP_MARGIN_MS;
}

/** Resolves true once `done()` holds, false after `ms`. The timer is not unref'd: a stop ends its steps. */
async function waitUntil(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

/** Another mcpd already holds the lock or answers on the port. Not a failure for a supervisor. */
export class AlreadyRunningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlreadyRunningError";
  }
}

/** The configured port belongs to some other process. */
export class PortBusyError extends Error {
  constructor(
    message: string,
    readonly port: number,
  ) {
    super(message);
    this.name = "PortBusyError";
  }
}

/** Take the single-instance lock (O_EXCL), clearing a stale one once. */
function acquireLock(env: NodeJS.ProcessEnv): void {
  const file = daemonFiles(env).lock;
  ensurePrivateDir(dirname(file), env);
  const body = JSON.stringify({ pid: process.pid, port: 0, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, `${body}\n`, { flag: "wx", mode: PRIVATE_FILE_MODE });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue; // removed meanwhile: try again
    }
    const held = readLock(env);
    if (held && isMcpdProcess(held.pid)) {
      throw new AlreadyRunningError(
        `mcpd is already running (pid ${held.pid}${held.port ? `, port ${held.port}` : ""}); stop it with: turno mcp daemon stop`,
      );
    }
    // Stale: remove it only if nobody replaced it since we read it.
    try {
      if (readFileSync(file, "utf8") === text) rmSync(file, { force: true });
    } catch {
      /* gone already */
    }
  }
  throw new AlreadyRunningError("another mcpd is starting right now");
}

function releaseLock(env: NodeJS.ProcessEnv, port: number): void {
  const f = daemonFiles(env);
  if (readLock(env)?.pid !== process.pid) return;
  rmSync(f.lock, { force: true });
  try {
    if (Number.parseInt(readFileSync(paths(env).mcpdPort, "utf8"), 10) === port)
      rmSync(paths(env).mcpdPort, { force: true });
  } catch {
    /* no port file */
  }
}

function writeStartError(env: NodeJS.ProcessEnv, e: StartError | undefined): void {
  const file = daemonFiles(env).error;
  try {
    if (!e) rmSync(file, { force: true });
    else {
      ensurePrivateDir(dirname(file), env);
      atomicWrite(file, `${JSON.stringify(e)}\n`, PRIVATE_FILE_MODE);
    }
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------------------------
// Log

export interface Logger {
  (line: string): void;
  close(): Promise<void>;
}

/**
 * The mcpd log: one append stream, rotated by size (mcpd.log.1 ... mcpd.log.<keep>), with an
 * error handler so a full disk never takes the daemon down. Timestamps are UTC ISO;
 * `turno mcp daemon logs` shows them in local time.
 */
export function createLogger(
  file: string,
  opts: { maxBytes?: number; keep?: number; toStdout?: boolean; env?: NodeJS.ProcessEnv } = {},
): Logger {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const keep = opts.keep ?? 2;
  let stream: WriteStream | undefined;
  let size = 0;
  let broken = false;
  const onError = (err: Error) => {
    if (broken) return;
    broken = true;
    try {
      process.stderr.write(`mcpd: cannot write ${file}: ${err.message}\n`);
    } catch {
      /* nowhere to report */
    }
  };
  let retryAt = 0;
  // Opened synchronously so the file exists before the first rotation renames it.
  const open = (): WriteStream | undefined => {
    try {
      ensurePrivateDir(dirname(file), opts.env ?? process.env);
      const fd = openSync(file, "a", PRIVATE_FILE_MODE);
      const st = fstatSync(fd);
      if (st.mode & 0o077) fchmodSync(fd, PRIVATE_FILE_MODE);
      size = st.size;
      const s = createWriteStream("", { fd });
      s.on("error", onError);
      broken = false;
      return s;
    } catch (err) {
      onError(err as Error);
      retryAt = Date.now() + 30_000;
      return undefined;
    }
  };
  // Streams a rotation ended whose writes may still be queued: close() waits for them too.
  const ending = new Set<Promise<void>>();
  const end = (s: WriteStream) => new Promise<void>((resolve) => s.end(() => resolve()));
  const rotate = () => {
    if (stream) {
      const ended = end(stream).finally(() => ending.delete(ended));
      ending.add(ended);
    }
    try {
      for (let i = keep - 1; i >= 1; i--)
        if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
      renameSync(file, `${file}.1`);
    } catch (err) {
      onError(err as Error);
    }
    stream = open();
  };
  const log = ((line: string) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    if (opts.toStdout) {
      process.stdout.write(text);
      return;
    }
    if (!stream && Date.now() >= retryAt) stream = open();
    if (!stream) return; // the disk refused; onError said so once
    const n = Buffer.byteLength(text);
    if (size > 0 && size + n > maxBytes) rotate();
    stream?.write(text);
    size += n;
  }) as Logger;
  log.close = async () => {
    await Promise.all([...ending, stream && end(stream)]);
  };
  return log;
}

/** Errors a socket or the disk raises that do not leave the daemon in a bad state. */
const RECOVERABLE = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOSPC",
  "EIO",
  "EAGAIN",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

/**
 * For the daemon process only (not for tests that start mcpd in process): log unhandled
 * rejections and recoverable exceptions and keep serving; on anything else log it, stop
 * cleanly and exit 1 so the service manager restarts mcpd.
 */
export function installCrashGuards(log: (line: string) => void, stop: () => Promise<void>): () => void {
  const onRejection = (reason: unknown) =>
    log(`unhandled rejection, still running: ${(reason as Error)?.stack ?? String(reason)}`);
  const onException = (err: Error) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && RECOVERABLE.has(code)) {
      log(`uncaught ${code}, still running: ${err.stack ?? err.message}`);
      return;
    }
    log(`fatal: ${err.stack ?? err.message}`);
    let exited = false;
    const exit = () => {
      if (exited) return;
      exited = true;
      clearTimeout(timer);
      process.exit(1);
    };
    const timer = setTimeout(exit, 3000);
    timer.unref();
    stop().then(exit, exit);
  };
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);
  return () => {
    process.off("unhandledRejection", onRejection);
    process.off("uncaughtException", onException);
  };
}

// ---------------------------------------------------------------------------------------------
// Manifest

type ManifestSource = "mcp.toml" | "last good copy" | "empty";

export interface ManifestState {
  manifest: Manifest;
  source: ManifestSource;
  /** Why mcp.toml was not used. */
  error?: string;
}

/**
 * mcp.toml, never throwing: when it does not validate, the last copy that did (kept in the
 * state folder on every good load), else no servers. The error is kept for /status and doctor.
 */
export function loadManifestSafe(env: NodeJS.ProcessEnv = process.env): ManifestState {
  const file = paths(env).mcpFile;
  const lastGood = daemonFiles(env).lastGood;
  try {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const manifest = parseManifest(text, file);
    if (text) {
      try {
        if (!existsSync(lastGood) || readFileSync(lastGood, "utf8") !== text) atomicWrite(lastGood, text, 0o600);
      } catch {
        /* the copy is a convenience */
      }
    }
    return { manifest, source: "mcp.toml" };
  } catch (err) {
    const error = (err as Error).message;
    try {
      return { manifest: parseManifest(readFileSync(lastGood, "utf8"), lastGood), source: "last good copy", error };
    } catch {
      return { manifest: parseManifest(""), source: "empty", error };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Daemon

async function loadBuiltins(): Promise<Record<string, BuiltinFactory>> {
  const builtins: Record<string, BuiltinFactory> = {};
  try {
    const mod = (await import("../accounts/builtin.js")) as { accountsBuiltin?: () => BuiltinFactory };
    if (mod.accountsBuiltin) builtins.accounts = mod.accountsBuiltin();
  } catch {
    // accounts bridge not available in this build
  }
  return builtins;
}

/** The gateway plus what only the daemon knows (port, manifest state), in /status. */
class DaemonGateway extends Gateway {
  constructor(
    opts: GatewayOptions,
    private readonly extra: () => Record<string, unknown>,
  ) {
    super(opts);
  }

  override status(): unknown {
    return { ...(super.status() as Record<string, unknown>), ...this.extra() };
  }
}

export interface RunningDaemon {
  port: number;
  gateway: Gateway;
  manager: InstanceManager;
  log: (line: string) => void;
  /** When to give up on a stop that begins now, by the stop_grace of the servers running now. */
  abortAfterMs(): number;
  /** The stop took too long: SIGKILL to what is left of the servers, then the lock goes. */
  abort(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Start mcpd in this process (`turno mcp daemon run`, in a terminal or under the service).
 * Single instance: a lock file with the PID, and no port fallback. If the configured port is
 * busy it fails with PortBusyError naming the owner, because every synced profile points at
 * that port. A broken mcp.toml or config.toml never stops it from starting.
 */
export async function startDaemon(
  opts: {
    env?: NodeJS.ProcessEnv;
    port?: number;
    mcpInput?: boolean;
    logToStdout?: boolean;
    logMaxBytes?: number;
    /**
     * Called once when the home folder mcpd runs in no longer exists (a throwaway HOME someone
     * removed): such a gateway can never serve again, so `turno mcp daemon run` stops it rather
     * than leaving it running with no files and no way to reach it.
     */
    onHomeGone?: () => void;
    /** How often the home folder is checked (default 15 s). */
    homeCheckMs?: number;
  } = {},
): Promise<RunningDaemon> {
  const env = opts.env ?? process.env;
  const p = paths(env);
  const files = daemonFiles(env);
  const log = createLogger(files.log, {
    env,
    toStdout: Boolean(opts.logToStdout),
    ...(opts.logMaxBytes ? { maxBytes: opts.logMaxBytes } : {}),
  });

  const { config, error: firstConfigError } = loadConfigSafe(env);
  let configError = firstConfigError;
  if (configError) log(`config.toml is invalid, using defaults: ${configError}`);
  // Folder server sets: the last good [[projects]] rules, reloaded with config.toml.
  let folderRules = config.projects;
  const wanted = opts.port ?? config.mcpd.port;
  const fail = async (err: Error): Promise<never> => {
    if (!(err instanceof AlreadyRunningError))
      writeStartError(env, { at: new Date().toISOString(), message: err.message, port: wanted });
    log(`mcpd could not start: ${err.message}`);
    await log.close();
    throw err;
  };

  try {
    acquireLock(env);
  } catch (err) {
    return fail(err as Error);
  }

  let state = loadManifestSafe(env);
  if (state.error) log(`mcp.toml is invalid, serving the ${state.source}: ${state.error}`);
  const startedAt = new Date().toISOString();
  let port = 0;
  try {
    const token = ensureToken(env, (m) => log(m));
    // The call log follows `[mcpd] call_log`, also when config.toml changes while mcpd runs.
    let calls = config.mcpd.callLog ? createCallLog(files.calls, { onError: (m) => log(m) }) : undefined;
    const sampler = new RssSampler(files.rss, { env });
    const connector = new DefaultConnector({
      resolve: keychainResolver(env),
      serversDir: p.serversDir,
      logsDir: p.logsDir,
      vars: env,
      builtins: await loadBuiltins(),
      baseEnv: Object.fromEntries(
        ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR"].flatMap((k) =>
          env[k] ? [[k, env[k] as string]] : [],
        ),
      ),
    });
    /** How long the servers running now get to stop on their own. */
    const serversMs = () => connector.longestGraceMs() + SERVER_STEPS_MS;
    const manager = new InstanceManager({
      cache: new DescriptionCache(p.mcpdCacheDir),
      connector,
      home: p.home,
      log,
      pressure: memoryPressureProbe(),
      idleUnderPressure: config.mcpd.idleUnderPressure,
    });
    // Other users' processes are refused before any token is read (peer-check.ts).
    const uid = process.getuid?.();
    const peers = uid !== undefined ? new PeerCheck({ uid, env, log: (line) => log(line) }) : undefined;
    // "pending" until the self-test below answers; doctor warns only on "off".
    let peerCheck: { mode: PeerCheckMode | "pending"; detail?: string } = peers
      ? { mode: "pending" }
      : { mode: "off", detail: "this system has no user ids" };
    const gwOpts: GatewayOptions = {
      manager,
      mcpInput: opts.mcpInput ?? env.TURNO_BROWSER_MCP_INPUT?.trim().toLowerCase() === "on",
      manifest: () => state.manifest,
      token,
      peerPid: (rp) => peerPid(rp),
      ...(peers ? { peerAllowed: async (peer) => (await peers.check(peer)) !== "refuse" } : {}),
      log,
      folderRules: () => folderRules,
      home: p.home,
      clientNames: new ClientNames(join(p.state, "mcpd-clients.json"), pidAlive),
      callLog: () => (calls ? (e) => calls?.record(e) : undefined),
      ...(config.mcpd.maxRequestBody ? { maxRequestBodyBytes: config.mcpd.maxRequestBody } : {}),
    };
    const gateway = new DaemonGateway(gwOpts, () => ({
      version: packageInfo().version,
      port,
      startedAt,
      manifest: {
        source: state.source,
        servers: Object.keys(state.manifest.servers).length,
        error: state.error ?? null,
      },
      config: { error: configError ?? null, folderSets: folderRules.filter((r) => r.mcp || r.mcpDeny).length },
      callLog: { enabled: Boolean(calls) },
      serverRss: sampler.samples(),
      peerCheck,
    }));

    try {
      port = await gateway.listen(wanted);
    } catch (err) {
      await gateway.close().catch(() => {});
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      // Who holds the port, found without sending it the token (hello.ts).
      const v = await connectMcpd(wanted, token, { env });
      if (v.state === "ours") {
        v.link.close();
        throw new AlreadyRunningError(
          `mcpd is already running on port ${wanted}${v.link.pid ? ` (pid ${v.link.pid})` : ""}`,
        );
      }
      if (v.state === "outdated") {
        const p = holderProblem(wanted, v);
        throw new AlreadyRunningError(`${p.text}; run: ${p.hint}`);
      }
      const move =
        "mcpd does not move to another port, because every synced profile points at this one: free the port, or pick another with `turno config set mcpd.port <port>` and run `turno mcp sync`";
      if (v.state === "foreign" && v.otherUser) {
        const p = holderProblem(wanted, v);
        throw new PortBusyError(`${p.text}: ${p.hint}. ${move}`, wanted);
      }
      throw new PortBusyError(
        `port ${wanted} is in use by ${v.state === "foreign" ? describeOwner(v.owner) : "another process"}. ${move}`,
        wanted,
      );
    }
    writeFileSync(files.lock, `${JSON.stringify({ pid: process.pid, port, startedAt })}\n`, {
      mode: PRIVATE_FILE_MODE,
    });
    ensurePrivateDir(dirname(p.mcpdPort), env);
    atomicWrite(p.mcpdPort, `${port}\n`, PRIVATE_FILE_MODE);
    writeStartError(env, undefined);
    let stopped = false;
    if (peers) {
      void peers.selfTest(port).then((r) => {
        peerCheck = r;
        if (r.mode === "off" && !stopped)
          log(`cannot tell which user a connection comes from (${r.detail}); relying on the tokens alone`);
      });
    }
    log(
      `mcpd ${packageInfo().version} listening on 127.0.0.1:${port} with ${Object.keys(state.manifest.servers).length} servers`,
    );

    const reload = async (why: string) => {
      const next = loadManifestSafe(env);
      if (next.error) {
        // Keep serving what runs now; remember why the file was refused.
        state = { ...state, error: next.error, source: state.source === "mcp.toml" ? "last good copy" : state.source };
        log(`reload skipped (${why}): ${next.error}`);
        return;
      }
      const tell = gateway.beforeViewChange();
      // Stop instances whose definition changed or disappeared; the next call starts the new one.
      for (const inst of manager.list()) {
        const def = next.manifest.servers[inst.server.name];
        if (!def || descriptionFingerprint(def, inst.variant) !== descriptionFingerprint(inst.server, inst.variant)) {
          await manager.stop(inst.key);
          log(`stopped ${inst.upstream.label} after manifest change`);
        }
      }
      state = next;
      log(`manifest reloaded (${why}): ${Object.keys(state.manifest.servers).length} servers`);
      tell();
    };

    /** config.toml: a broken file keeps the last good settings and is reported in /status. */
    const reloadConfig = (why: string) => {
      let next: Config;
      try {
        next = loadConfig(env);
      } catch (err) {
        configError = (err as Error).message;
        log(`config.toml reload skipped (${why}): ${configError}`);
        return;
      }
      configError = undefined;
      const tell = gateway.beforeViewChange();
      folderRules = next.projects;
      tell();
      manager.setIdleUnderPressure(next.mcpd.idleUnderPressure);
      if (next.mcpd.callLog !== Boolean(calls)) {
        if (calls) {
          calls.close();
          calls = undefined;
        } else calls = createCallLog(files.calls, { onError: (m) => log(m) });
        log(`call log ${calls ? "on" : "off"} (${why})`);
      }
      log(`config.toml reloaded (${why}): ${folderRules.filter((r) => r.mcp || r.mcpDeny).length} folder server sets`);
    };

    let debounce: NodeJS.Timeout | undefined;
    let configDebounce: NodeJS.Timeout | undefined;
    let watcher: ReturnType<typeof watch> | undefined;
    if (existsSync(p.config)) {
      try {
        watcher = watch(p.config, (_event, file) => {
          if (file === "config.toml") {
            clearTimeout(configDebounce);
            configDebounce = setTimeout(() => reloadConfig("config.toml changed"), 300);
            return;
          }
          if (file !== "mcp.toml") return;
          clearTimeout(debounce);
          debounce = setTimeout(
            () => void reload("mcp.toml changed").catch((e) => log(`reload failed: ${(e as Error).message}`)),
            300,
          );
        });
        watcher.on("error", (e) => log(`config watch failed: ${e.message}`));
      } catch (e) {
        log(`config watch failed: ${(e as Error).message}`);
      }
    }
    // SIGHUP reloads the manifest, config.toml and the token (after `turno mcp token rotate`).
    const onHup = () => {
      reloadConfig("SIGHUP");
      const t = readToken(env, (m) => log(m));
      if (t && t !== gwOpts.token) {
        gwOpts.token = t;
        log("token reloaded");
      }
      void reload("SIGHUP").catch((e) => log(`reload failed: ${(e as Error).message}`));
    };
    process.on("SIGHUP", onHup);

    const timer = setInterval(() => {
      gateway.pruneSessions(pidAlive);
      manager
        .reap()
        .then((stopped) => {
          for (const s of stopped) log(`reaped ${s}`);
        })
        .catch((err) => log(`reap failed: ${(err as Error).message}`));
      void sampler.sample(manager.list().map((i) => ({ descKey: i.descKey, pid: i.upstream.pid })));
    }, 15_000);
    timer.unref();
    let homeTimer: NodeJS.Timeout | undefined;
    const onHomeGone = opts.onHomeGone;
    if (onHomeGone) {
      homeTimer = setInterval(() => {
        if (existsSync(p.home)) return;
        clearInterval(homeTimer);
        log(`the home folder ${p.home} was removed; stopping`);
        onHomeGone();
      }, opts.homeCheckMs ?? 15_000);
      homeTimer.unref();
    }
    // /status shows the pressure from the start instead of after the first reap.
    void manager.readPressure().catch(() => {});

    return {
      port,
      gateway,
      manager,
      log,
      abortAfterMs: () => stopBound(connector.longestGraceMs()) - ABORT_MS,
      async abort() {
        connector.signalAll("SIGKILL");
        await waitUntil(() => connector.running() === 0, ABORT_MS);
        releaseLock(env, port);
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        clearInterval(homeTimer);
        clearTimeout(debounce);
        clearTimeout(configDebounce);
        watcher?.close();
        process.off("SIGHUP", onHup);
        // `turno mcp daemon status` tells a stopping mcpd from one that is down.
        const stopping = new Date().toISOString();
        try {
          writeFileSync(files.lock, `${JSON.stringify({ pid: process.pid, port, startedAt, stopping })}\n`);
        } catch {
          /* status then says not running */
        }
        const waitServers = serversMs();
        connector.refuseStarts();
        gateway.stopTaking();
        // Calls in flight end meanwhile. Rotated OAuth tokens the secret store refused so far: one
        // last try before they are gone, within the same time.
        await Promise.all([
          waitUntil(() => !manager.busy(), STOP_DRAIN_MS),
          flushBeforeExit(manager, log, STOP_DRAIN_MS),
        ]);
        let ended = false;
        void manager.shutdown().finally(() => {
          ended = true;
        });
        await waitUntil(() => ended, waitServers);
        for (const signal of ["SIGTERM", "SIGKILL"] as const) {
          if (connector.running() === 0) break;
          log(`${connector.running()} server processes still run: ${signal}`);
          connector.signalAll(signal);
          await waitUntil(() => connector.running() === 0, STOP_KILL_MS);
        }
        await gateway.close();
        calls?.close();
        log("mcpd stopped");
        await log.close();
        // Last: until here `turno mcp daemon status` says stopping.
        releaseLock(env, port);
      },
    };
  } catch (err) {
    releaseLock(env, port);
    return fail(err as Error);
  }
}
