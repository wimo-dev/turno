import {
  closeSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ChildProcess } from "node:child_process";
import type { RemoteServer, ServerDef } from "../core/manifest.js";
import { effectiveLaunch, effectiveStopGrace } from "../core/manifest.js";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "../core/paths.js";
import { type SecretResolver, expandVars, resolveRecord, secretStore } from "../core/secrets.js";
import type { ClientContext, Connector } from "./instances.js";
import type { Id } from "./jsonrpc.js";
import { CALL_STREAM_META } from "./upstream.js";
import { isDirectory, resolveCommand } from "./instances.js";
import { type LogoutResult, OAuthSessions, type UnsavedLogin, oauthFetch } from "./oauth.js";

const EVENT_END = /\r\n\r\n|\n\n|\r\r/;

/** Server-sent events in, the same events out, each message with a method marked with `call`. */
function markEvents(call: Id): TransformStream<string, string> {
  let buf = "";
  const mark = (event: string): string => {
    const lines = event.split(/\r\n|\r|\n/);
    const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    if (data.length === 0) return event;
    let m: unknown;
    try {
      m = JSON.parse(data.join("\n"));
    } catch {
      return event;
    }
    if (typeof m !== "object" || m === null || typeof (m as { method?: unknown }).method !== "string") return event;
    const msg = m as { params?: Record<string, unknown> };
    const meta = (msg.params?._meta as Record<string, unknown> | undefined) ?? {};
    const marked = { ...msg, params: { ...msg.params, _meta: { ...meta, [CALL_STREAM_META]: call } } };
    return [...lines.filter((l) => !l.startsWith("data:")), `data: ${JSON.stringify(marked)}`].join("\n");
  };
  return new TransformStream({
    transform(chunk, ctl) {
      buf += chunk;
      for (let end = EVENT_END.exec(buf); end; end = EVENT_END.exec(buf)) {
        ctl.enqueue(`${mark(buf.slice(0, end.index))}\n\n`);
        buf = buf.slice(end.index + end[0].length);
      }
    },
    flush(ctl) {
      if (buf) ctl.enqueue(mark(buf));
    },
  });
}

/**
 * Streamable HTTP: a remote server sends a request or notification about a call on the
 * response stream of the POST that carried the call. Mark each with that call's id, so mcpd
 * relays it to the session whose call it is.
 */
function markCallStreams(base: FetchLike): FetchLike {
  return async (url, init) => {
    const res = await base(url, init);
    if (init?.method !== "POST" || !res.body || !res.headers.get("content-type")?.includes("text/event-stream")) {
      return res;
    }
    let call: unknown;
    try {
      call = (JSON.parse(String(init.body)) as { id?: unknown }).id;
    } catch {
      return res;
    }
    if (typeof call !== "string" && typeof call !== "number") return res;
    const body = res.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(markEvents(call))
      .pipeThrough(new TextEncoderStream());
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

/** A builtin server runs inside mcpd; one is created per client session with its context. */
export type BuiltinFactory = (ctx: ClientContext) => Server | Promise<Server>;

export interface ConnectorOptions {
  resolve: SecretResolver;
  serversDir: string;
  logsDir: string;
  builtins?: Record<string, BuiltinFactory>;
  /** Base environment for stdio servers (PATH and friends). */
  baseEnv?: Record<string, string>;
  /**
   * Environment that `${VAR}` in a stdio server's args expands from (mcpd's own). Without it,
   * args are passed as written.
   */
  vars?: NodeJS.ProcessEnv;
  /** Bytes a server log may reach before it is rotated to `<name>.log.1`. */
  maxLogBytes?: number;
  /**
   * Logins of `auth = "oauth"` servers. Defaults to sessions on the secret store
   * found on the PATH of `vars`, logging to each server's log file.
   */
  oauth?: OAuthSessions;
}

const MAX_LOG = 5 * 1024 * 1024;

/** What the MCP SDK waits after closing stdin, and again after SIGTERM, in milliseconds. */
export const SDK_STEP_MS = 2000;

/**
 * Replaces the SDK's close of a stdio server (stdin closed, 2 s, SIGTERM, 2 s, SIGKILL) with one
 * that waits `graceMs` before SIGTERM (`stop_grace`). The rest is the SDK's: SIGTERM,
 * 2 s, SIGKILL. It reads the transport's child process, a private field of the SDK; if that
 * ever changes, the SDK's own close runs unchanged.
 */
function withStopGrace(transport: StdioClientTransport, graceMs: number): void {
  const sdkClose = transport.close.bind(transport);
  transport.close = async () => {
    const proc = (transport as unknown as { _process?: ChildProcess })._process;
    const running = () => proc !== undefined && proc.exitCode === null && proc.signalCode === null;
    if (proc && running()) {
      const closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
      const wait = (ms: number) =>
        Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, ms).unref())]);
      try {
        proc.stdin?.end();
      } catch {
        /* already closed */
      }
      await wait(graceMs);
      if (running()) {
        proc.kill("SIGTERM");
        await wait(SDK_STEP_MS);
      }
      if (running()) {
        proc.kill("SIGKILL");
        await wait(1000);
      }
    }
    // The process is gone (the SDK cleared it on "close"): this only resets the read buffer.
    await sdkClose();
  };
}

function logFileOf(logsDir: string, label: string): string {
  return join(logsDir, `${label.replace(/[^A-Za-z0-9_.-]/g, "_")}.log`);
}

/**
 * Append-only log that rotates by size while it is written, not only when a server starts:
 * a long-lived, chatty server would otherwise fill the disk.
 */
export class RotatingLog {
  private fd?: number;
  private size = 0;

  constructor(
    readonly file: string,
    private readonly maxBytes = MAX_LOG,
  ) {
    mkdirSync(join(file, ".."), { recursive: true, mode: PRIVATE_DIR_MODE });
    try {
      this.size = statSync(file).size;
    } catch {
      this.size = 0;
    }
    if (this.size > this.maxBytes) this.rotate();
  }

  /** Synchronous, like mcpd.log: chunks are small and the order must survive a rotation. */
  write(chunk: string | Buffer): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    try {
      if (this.size > 0 && this.size + buf.length > this.maxBytes) this.rotate();
      if (this.fd === undefined) {
        // Server logs can quote tokens and file contents: 0600 like every file turno keeps.
        this.fd = openSync(this.file, "a", PRIVATE_FILE_MODE);
        if (fstatSync(this.fd).mode & 0o077) fchmodSync(this.fd, PRIVATE_FILE_MODE);
      }
      writeSync(this.fd, buf);
      this.size += buf.length;
    } catch {
      /* a full or read-only disk must not take mcpd down */
    }
  }

  end(): void {
    if (this.fd === undefined) return;
    try {
      closeSync(this.fd);
    } catch {
      /* already closed */
    }
    delete this.fd;
  }

  private rotate(): void {
    this.end();
    try {
      renameSync(this.file, `${this.file}.1`);
    } catch {
      /* nothing to rotate */
    }
    this.size = 0;
  }
}

/** The last lines of a file (at most 16 KiB are read). */
function tailFile(file: string, lines = 10): string | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    fd = openSync(file, "r");
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString("utf8").trimEnd();
    return text ? text.split("\n").slice(-lines).join("\n") : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export class DefaultConnector implements Connector {
  private oauthSessions?: OAuthSessions;
  private oauthLogs = new Map<string, RotatingLog>();
  /** Every stdio server process this connector started that has not exited yet, with its stop_grace. */
  private readonly children = new Map<ChildProcess, number>();
  private refusing = false;

  constructor(private readonly opts: ConnectorOptions) {}

  /** mcpd is stopping: from now on no server process starts. */
  refuseStarts(): void {
    this.refusing = true;
  }

  /** How many server processes it started still run. */
  running(): number {
    return this.children.size;
  }

  /** The longest stop_grace among them, in milliseconds. */
  longestGraceMs(): number {
    return Math.max(0, ...this.children.values());
  }

  /** Sends `signal` to every server process it started that still runs (mcpd stopping). */
  signalAll(signal: NodeJS.Signals): void {
    for (const proc of this.children.keys()) proc.kill(signal);
  }

  private sessions(): OAuthSessions {
    this.oauthSessions ??=
      this.opts.oauth ??
      new OAuthSessions((name, variant) => ({
        store: () => secretStore(this.opts.vars ?? process.env),
        resolve: this.opts.resolve,
        log: (line) => this.oauthLog(name, variant).write(`turno: ${line}\n`),
      }));
    return this.oauthSessions;
  }

  private oauthLog(name: string, variant: string): RotatingLog {
    const label = `${name}${variant === "default" ? "" : `@${variant}`}`;
    let log = this.oauthLogs.get(label);
    if (!log) {
      log = new RotatingLog(logFileOf(this.opts.logsDir, label), this.opts.maxLogBytes ?? MAX_LOG);
      this.oauthLogs.set(label, log);
    }
    return log;
  }

  forgetLogin(server: string, variants?: string[]): void {
    this.oauthSessions?.forget(server, variants);
  }

  logoutLogin(server: string, variants: string[] | undefined, revokeWith?: RemoteServer): Promise<LogoutResult> {
    return this.sessions().logout(server, variants, revokeWith);
  }

  async flushLogins(): Promise<UnsavedLogin[]> {
    return this.oauthSessions ? this.oauthSessions.flush() : [];
  }

  unsavedLogins(): UnsavedLogin[] {
    return this.oauthSessions?.unsaved() ?? [];
  }

  logTail(server: ServerDef, variant: string, lines = 10): string | undefined {
    return tailFile(logFileOf(this.opts.logsDir, `${server.name}${variant === "default" ? "" : `@${variant}`}`), lines);
  }

  async connect(server: ServerDef, variant: string, ctx: ClientContext, workdir: string) {
    if (server.kind === "remote") {
      const headers = await resolveRecord(server.headers, this.opts.resolve);
      let fetchOpt: { fetch?: ReturnType<typeof oauthFetch> } = {};
      if (server.oauth) {
        // mcpd is the OAuth client. Asking for a token now fails fast with the login
        // hint instead of a failed initialize; every request then gets a current token.
        const session = this.sessions().get(server.name, variant);
        await session.accessToken(server);
        fetchOpt = { fetch: oauthFetch(session, () => server) };
      }
      // `type = "sse"` is the legacy HTTP+SSE transport; everything else is Streamable HTTP.
      const transport =
        server.entry.type === "sse"
          ? new SSEClientTransport(new URL(server.url), { requestInit: { headers }, ...fetchOpt })
          : new StreamableHTTPClientTransport(new URL(server.url), {
              requestInit: { headers },
              fetch: markCallStreams(fetchOpt.fetch ?? ((u, i) => fetch(u, i))),
            });
      return { transport };
    }
    if (server.builtin) {
      const factory = this.opts.builtins?.[server.builtin];
      if (!factory) throw new Error(`unknown builtin server "${server.builtin}"`);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const srv = await factory(ctx);
      await srv.connect(serverSide);
      return { transport: clientSide };
    }
    const launch = effectiveLaunch(server, variant);
    const cwd = launch.cwd ?? workdir;
    if (!isDirectory(cwd)) {
      throw new Error(
        launch.cwd
          ? `the folder ${cwd} (cwd in mcp.toml) does not exist`
          : `the session folder ${cwd} does not exist or is not readable by mcpd`,
      );
    }
    const env = { ...(this.opts.baseEnv ?? {}), ...(await resolveRecord(launch.env, this.opts.resolve)) };
    const vars = this.opts.vars;
    const args = vars ? launch.args.map((a) => expandVars(a, vars)) : launch.args;
    const resolved = resolveCommand(server, launch.command, args, this.opts.serversDir);
    const transport = new StdioClientTransport({
      command: resolved.command,
      args: resolved.args,
      env,
      cwd,
      stderr: "pipe",
    });
    const graceMs = effectiveStopGrace(server, variant) * 1000;
    if (graceMs !== SDK_STEP_MS) withStopGrace(transport, graceMs);
    const log = new RotatingLog(
      logFileOf(this.opts.logsDir, `${server.name}${variant === "default" ? "" : `@${variant}`}`),
      this.opts.maxLogBytes ?? MAX_LOG,
    );
    const warnings = resolved.warning ? [resolved.warning] : [];
    for (const w of warnings) log.write(`turno: ${w}\n`);
    const origStart = transport.start.bind(transport);
    transport.start = async () => {
      // Checked right before the spawn: a start that began before the stop does not spawn after it.
      if (this.refusing) throw new Error("mcpd is stopping");
      const started = origStart();
      // The SDK keeps the child private (as in withStopGrace): without it, signalAll misses it.
      // It is set as the spawn returns, before the start resolves.
      const proc = (transport as unknown as { _process?: ChildProcess })._process;
      if (proc?.pid !== undefined) {
        this.children.set(proc, graceMs);
        proc.once("exit", () => this.children.delete(proc));
      }
      await started;
      const err = transport.stderr as NodeJS.ReadableStream | null;
      if (err) {
        err.on("data", (chunk: Buffer) => log.write(chunk));
        err.on("end", () => log.end());
      }
    };
    return { transport, pid: () => transport.pid, warnings };
  }
}
