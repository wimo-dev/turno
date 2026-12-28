import { execFile } from "node:child_process";
import { existsSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Manifest, RemoteServer, ServerDef, StdioServer } from "../core/manifest.js";
import { effectiveLaunch, variantKey } from "../core/manifest.js";
import { type DescriptionCache, type ServerDescription, fingerprint } from "./cache.js";
import { ErrorCode, type Id, rpcError, type Outcome } from "./jsonrpc.js";
import { SESSION_CAPABILITY, SESSION_ENDED, sessionIdOf } from "./middleware.js";
import { type LogoutResult, LoginRequiredError, type UnsavedLogin } from "./oauth.js";
import { type PressureLevel, type PressureProbe, effectiveIdle } from "./pressure.js";
import { type ClientPort, Upstream } from "./upstream.js";
import { pidAlive } from "../core/fsutil.js";

const run = promisify(execFile);

/**
 * Who is calling: one MCP client session against one server. Only the server's name is kept:
 * its definition is looked up in the current manifest on every use, so a reload applies to
 * sessions that are already open.
 */
export interface ClientContext {
  serverName: string;
  profile?: string;
  pid?: number;
  /** The session folder, decoded and checked to exist. */
  cwd?: string;
  /** Git top level of `cwd` (else `cwd`), computed once when the session is created. */
  projectRoot?: string;
  sessionId: string;
  /** What the downstream client declared in initialize (elicitation, roots, ...). Unknown when undefined. */
  clientCapabilities?: Record<string, unknown>;
  /** The stateless MCP revision on which the client declared elicitation and mcpd dropped it: mcpd cannot relay it there. */
  elicitationDroppedOn?: string;
  /** The client's name from initialize (clientInfo.name), for the call log. */
  clientName?: string;
}

export interface ClientHandle extends ClientPort {
  ctx: ClientContext;
  lastSeen: number;
  /**
   * A 2026-07-28 `subscriptions/listen` stream: it gets the resource list changes of
   * its server even though it never joined an instance.
   */
  listening?: boolean;
}

/** Builds the transport for a server; injectable so tests and builtins can plug in. */
export interface Connector {
  connect(
    server: ServerDef,
    variant: string,
    ctx: ClientContext,
    workdir: string,
  ): Promise<{ transport: Transport; pid?: () => number | null | undefined; warnings?: string[] }>;
  /** Last lines of the server's own log, shown when it keeps failing to start. */
  logTail?(server: ServerDef, variant: string, lines?: number): string | undefined;
  /** OAuth logins: drop the copy in memory of these variants (all when none are named). */
  forgetLogin?(server: string, variants?: string[]): void;
  /** OAuth logins: `turno mcp logout` of these variants; `revokeWith` revokes tokens only mcpd holds. */
  logoutLogin?(server: string, variants: string[] | undefined, revokeWith?: RemoteServer): Promise<LogoutResult>;
  /** OAuth logins: save rotated tokens still only in memory; what could not be saved. */
  flushLogins?(): Promise<UnsavedLogin[]>;
  /** OAuth logins: tokens only in memory right now. */
  unsavedLogins?(): UnsavedLogin[];
}

export type Scope = "shared" | "project" | "session";

export interface Instance {
  key: string;
  descKey: string;
  /** The definition this instance was started with. */
  server: ServerDef;
  /** Fingerprint of that definition; a reload that changes it retires the instance. */
  defFp: string;
  scope: Scope;
  variant: string;
  upstream: Upstream;
  clients: Set<ClientHandle>;
  /** Exclusive servers: the session holding the lease. */
  holder?: ClientHandle;
  holderSince?: number;
  /** PID the instance belongs to (session scope). */
  pid?: number;
  workdir: string;
  /** Whether workdir is the session's real folder (not the home fallback). */
  workdirKnown: boolean;
  /** resources/subscribe per URI: which clients asked. */
  subscriptions: Map<string, Set<ClientHandle>>;
  /** The description relisted right after the start. */
  described?: Promise<ServerDescription>;
}

export interface ManagerOptions {
  cache: DescriptionCache;
  connector: Connector;
  home: string;
  /** The current manifest; the gateway wires it when it is not given here. */
  manifest?: () => Manifest;
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  log?: (line: string) => void;
  /** Consecutive start failures before the circuit breaker opens (default 3). */
  breakerThreshold?: number;
  /** First backoff once the breaker is open, doubled on each further failure (default 5 s, max 5 min). */
  breakerBaseMs?: number;
  /** Reads memory pressure before each reap; without it the pressure is always normal. */
  pressure?: PressureProbe;
  /** Idle limit in seconds while memory is tight (`[mcpd] idle_under_pressure`); 0 or unset turns it off. */
  idleUnderPressure?: number;
}

export function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Results of slow lookups, keyed and shared by concurrent callers (a client opens many sessions at once). */
function memo<K, V>(ttlMs: number, compute: (key: K) => Promise<V>): (key: K, now?: number) => Promise<V> {
  const cache = new Map<K, { value: Promise<V>; at: number }>();
  return (key, now = Date.now()) => {
    const hit = cache.get(key);
    if (hit && now - hit.at < ttlMs) return hit.value;
    if (cache.size > 500) cache.clear();
    const value = compute(key);
    cache.set(key, { value, at: now });
    return value;
  };
}

/** Git top level of a folder (worktree-specific), else the folder itself. Async, cached for 10 s. */
export const projectRoot: (cwd: string, now?: number) => Promise<string> = memo(10_000, async (cwd: string) => {
  try {
    const { stdout } = await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 3000,
    });
    return stdout.trim() || cwd;
  } catch {
    try {
      return realpathSync(cwd);
    } catch {
      return cwd;
    }
  }
});

/** Current folder of a process: /proc on Linux, lsof elsewhere. Cached per PID for a minute. */
export const processCwd: (pid: number, now?: number) => Promise<string | undefined> = memo(
  60_000,
  async (pid: number) => {
    if (existsSync("/proc/self/cwd")) {
      try {
        return readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        return undefined;
      }
    }
    try {
      const { stdout } = await run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
        encoding: "utf8",
        timeout: 3000,
      });
      const line = stdout.split("\n").find((l) => l.startsWith("n"));
      return line ? line.slice(1) : undefined;
    } catch {
      return undefined;
    }
  },
);

/** Stdio servers and OAuth remotes have variants per profile; other remotes have only "default". */
function variantOf(server: ServerDef, profile: string | undefined): string {
  return variantKey(server, profile);
}

/** What the operator can do when a server request is refused for several calls in flight. */
function refusalHint(server: ServerDef, scope: Scope): string | undefined {
  // A remote server through mcpd is always shared: it has no setting that separates sessions.
  if (server.kind === "remote") {
    if (server.entry.type === "sse") return undefined;
    return ". The server sent it apart from the response stream of the call that caused it, so only one call at a time can use it.";
  }
  if (scope === "session") return undefined;
  return ', or set scope = "session" (or exclusive = true) for this server in mcp.toml.';
}

export function scopeOf(server: ServerDef): Scope {
  if (server.kind === "remote") return "shared";
  if (server.builtin) return "session";
  return server.scope;
}

export function descriptionFingerprint(server: ServerDef, variant: string): string {
  if (server.kind === "remote") return fingerprint({ url: server.url, headers: Object.keys(server.headers) });
  const launch = effectiveLaunch(server, variant);
  return fingerprint({
    c: launch.command,
    a: launch.args,
    e: launch.env,
    v: variant,
    p: server.package ?? null,
    b: server.builtin ?? null,
  });
}

/** A server that declared `SESSION_CAPABILITY` hears that a session it served ended. */
function tellSessionEnded(inst: Instance, session: string): void {
  const experimental = inst.upstream.init?.capabilities.experimental;
  if (typeof experimental !== "object" || experimental === null || !(SESSION_CAPABILITY in experimental)) return;
  inst.upstream.notify(SESSION_ENDED, { session });
}

/**
 * Fingerprint of the whole definition (launch, scope, cwd, exclusive, idle, lease, timeouts),
 * except who gets it and which tools they see: tool filters apply per request, so a
 * changed filter needs no new process.
 */
export function definitionFingerprint(server: ServerDef): string {
  const { tools: _tools, ...rest } = server;
  const variants =
    rest.kind === "stdio"
      ? Object.fromEntries(Object.entries(rest.variants).map(([k, v]) => [k, { ...v, tools: null }]))
      : undefined;
  return fingerprint({ ...rest, profiles: null, ...(variants ? { variants } : {}) });
}

/** A server that is gone from the manifest (or no longer proxied) while sessions still use it. */
class ServerGoneError extends Error {}

interface Breaker {
  failures: number;
  until: number;
  lastError: string;
}

const LIST_NOTIFICATIONS: [keyof ServerDescription, string][] = [
  ["tools", "notifications/tools/list_changed"],
  ["prompts", "notifications/prompts/list_changed"],
  ["resourceTemplates", "notifications/resources/list_changed"],
];

/**
 * Owns every running upstream. Starts them lazily, shares or isolates them by scope,
 * hands out exclusive leases, and stops them when their owner dies or they go idle.
 */
export class InstanceManager {
  private instances = new Map<string, Instance>();
  private starting = new Map<string, Promise<Instance>>();
  /** mcpd is stopping (`shutdown`): no server starts any more. */
  private stopping = false;
  /** Servers being stopped (a reap, a reload, stopAll): a stopping mcpd waits for their close. */
  private readonly closing = new Set<Promise<void>>();
  private describing = new Map<string, Promise<ServerDescription>>();
  private clients = new Set<ClientHandle>();
  /** Sessions that ended (`detach`), so one whose request waited on a start does not join after. */
  private ended = new WeakSet<ClientHandle>();
  private breakers = new Map<string, Breaker>();
  /** Starts per instance key since mcpd started; more than one means restarts. */
  private starts = new Map<string, number>();
  private manifest?: () => Manifest;
  private readonly isAlive: (pid: number) => boolean;
  private readonly now: () => number;
  /** When this manager started: descriptions relisted since then were checked against a running server. */
  readonly bornAt: number;
  /** The memory pressure seen by the last reap. */
  pressureLevel: PressureLevel = "normal";
  /** When the last reap read the pressure (manager clock); undefined before that and while the feature is off. */
  pressureCheckedAt?: number;

  constructor(private readonly opts: ManagerOptions) {
    this.isAlive = opts.isAlive ?? pidAlive;
    this.now = opts.now ?? Date.now;
    this.bornAt = this.now();
    if (opts.manifest) this.manifest = opts.manifest;
  }

  /** Where definitions come from (the gateway passes its manifest getter). */
  useManifest(manifest: () => Manifest): void {
    this.manifest ??= manifest;
  }

  register(client: ClientHandle): void {
    this.clients.add(client);
  }

  /** A client session ended: cancel its calls, drop it from every instance and release its leases. */
  detach(client: ClientHandle): void {
    this.clients.delete(client);
    this.ended.add(client);
    for (const inst of this.instances.values()) this.leave(inst, client, "client disconnected");
  }

  /**
   * A session leaves an instance (it closed, or its exclusive lease passed on): cancel its calls
   * and elicitations, release its subscriptions and lease, and tell a server that tracks sessions.
   */
  private leave(inst: Instance, client: ClientHandle, reason: string): void {
    const cancelled = inst.upstream.forgetClient(client, reason);
    if (cancelled) this.opts.log?.(`cancelled ${cancelled} call(s) of a session leaving ${inst.upstream.label}`);
    const session = sessionIdOf(client);
    if (inst.clients.delete(client) && session) tellSessionEnded(inst, session);
    for (const [uri, subs] of inst.subscriptions) {
      if (subs.delete(client) && subs.size === 0) {
        inst.subscriptions.delete(uri);
        void inst.upstream.call("resources/unsubscribe", { uri }, undefined, undefined, 30_000);
      }
    }
    if (inst.holder === client) {
      delete inst.holder;
      delete inst.holderSince;
    }
  }

  /** The current definition of the server a session talks to. */
  serverOf(ctx: ClientContext): ServerDef {
    const def = this.manifest?.().servers[ctx.serverName];
    if (!def || (def.kind === "remote" && !def.proxy)) {
      throw new ServerGoneError(
        `${ctx.serverName} is no longer served by mcpd (removed from mcp.toml); restart the session to drop it`,
      );
    }
    return def;
  }

  keyOf(ctx: ClientContext): {
    key: string;
    descKey: string;
    variant: string;
    workdir: string;
    workdirKnown: boolean;
    pid?: number;
    server: ServerDef;
    scope: Scope;
    defFp: string;
  } {
    const s = this.serverOf(ctx);
    const variant = variantOf(s, ctx.profile);
    const descKey = `${s.name}@${variant}`;
    const scope = scopeOf(s);
    const defFp = definitionFingerprint(s);
    const base = { descKey, variant, server: s, scope, defFp };
    const head = `${s.name}|${variant}|${defFp}`;
    if (scope === "shared") return { ...base, key: head, workdir: this.opts.home, workdirKnown: false };
    if (scope === "project") {
      const root = ctx.projectRoot ?? ctx.cwd;
      return {
        ...base,
        key: `${head}|root:${root ?? this.opts.home}`,
        workdir: root ?? this.opts.home,
        workdirKnown: root !== undefined,
      };
    }
    const workdir = ctx.cwd ?? this.opts.home;
    const workdirKnown = ctx.cwd !== undefined;
    if (ctx.pid) return { ...base, key: `${head}|pid:${ctx.pid}`, workdir, workdirKnown, pid: ctx.pid };
    return { ...base, key: `${head}|sid:${ctx.sessionId}`, workdir, workdirKnown };
  }

  /** Description for initialize and the list methods: cached, else from a (kept) running instance. */
  async describe(client: ClientHandle): Promise<ServerDescription> {
    const { descKey, variant, server } = this.keyOf(client.ctx);
    const fp = descriptionFingerprint(server, variant);
    const cached = this.opts.cache.get(descKey, fp);
    if (cached) return cached;
    let p = this.describing.get(descKey);
    if (!p) {
      p = (async () => {
        const inst = await this.instanceFor(client);
        return inst.described ?? this.relist(inst);
      })();
      this.describing.set(descKey, p);
      p.finally(() => this.describing.delete(descKey)).catch(() => {});
    }
    return p;
  }

  /** The cached description for this client's server, without starting anything. */
  cachedDescription(client: ClientHandle): ServerDescription | undefined {
    const { descKey, variant, server } = this.keyOf(client.ctx);
    return this.opts.cache.get(descKey, descriptionFingerprint(server, variant));
  }

  /** Whether a description was relisted from a running server since this manager started. */
  verified(d: ServerDescription): boolean {
    return d.updatedAt >= this.bornAt;
  }

  /** The instance that serves a real request from this client (starts it, checks leases). */
  async acquire(client: ClientHandle): Promise<Instance | Outcome> {
    let inst: Instance;
    try {
      // Joined below, once the lease check lets this session in.
      inst = await this.instanceFor(client);
    } catch (err) {
      if (err instanceof ServerGoneError) return rpcError(ErrorCode.Unavailable, err.message);
      return rpcError(ErrorCode.Unavailable, `could not start ${client.ctx.serverName}: ${(err as Error).message}`);
    }
    // A session that ended while the instance started joins nothing: no lease, no calls.
    if (this.ended.has(client)) return rpcError(ErrorCode.RequestCancelled, "the session ended");
    const s = inst.server;
    if (s.kind === "stdio" && s.exclusive) {
      this.expireLease(inst);
      if (inst.holder && inst.holder !== client) {
        const h = inst.holder.ctx;
        return rpcError(
          ErrorCode.Busy,
          `${s.name} is in use by another session (profile ${h.profile ?? "?"}, pid ${h.pid ?? "?"}) since ${new Date(inst.holderSince ?? 0).toLocaleTimeString("en-US", { hour12: false })}. Try again later or close that session.`,
        );
      }
      if (inst.holder !== client) {
        inst.holder = client;
        inst.holderSince = this.now();
      }
    }
    inst.clients.add(client);
    return inst;
  }

  /**
   * Relay one client request: start or join the instance, apply the server's call_timeout,
   * and retry once on a fresh instance when a remote server forgot our session. `cancelled`
   * says whether the client cancelled the request while the instance was still starting: the
   * upstream has no call to cancel yet, so the request is dropped here instead of sent.
   * `onVariant` learns the variant of the instance that serves it (the call log's).
   * A tools/call comes here through the call middleware (middleware.ts), never directly.
   */
  async forward(
    client: ClientHandle,
    method: string,
    params: Record<string, unknown> | undefined,
    originId: Id,
    cancelled?: () => boolean,
    onVariant?: (variant: string) => void,
  ): Promise<Outcome> {
    for (let attempt = 0; ; attempt++) {
      const inst = await this.acquire(client);
      if ("error" in inst || "result" in inst) return inst as Outcome;
      onVariant?.(inst.variant);
      // Nothing awaits between this check and the call below, so a later cancellation finds it upstream.
      if (cancelled?.()) return rpcError(ErrorCode.RequestCancelled, "cancelled by the client");
      const timeout = inst.server.callTimeout ? inst.server.callTimeout * 1000 : undefined;
      const out = await inst.upstream.call(method, params, client, originId, timeout);
      if ("error" in out && inst.upstream.sessionLost && attempt === 0 && !client.askedForInput?.(originId)) {
        this.opts.log?.(`${inst.upstream.label}: remote session expired; reconnecting and retrying ${method}`);
        if (this.instances.get(inst.key) === inst) this.instances.delete(inst.key);
        continue;
      }
      return out;
    }
  }

  /**
   * resources/subscribe: one upstream subscription per URI and instance, many client subscribers.
   * `cancelled` works as in `forward`: a subscribe cancelled while the instance starts is not sent.
   */
  async subscribe(client: ClientHandle, uri: string, originId: Id, cancelled?: () => boolean): Promise<Outcome> {
    const inst = await this.acquire(client);
    if ("error" in inst || "result" in inst) return inst as Outcome;
    // Nothing awaits between this check and the call below, so a later cancellation finds it upstream.
    if (cancelled?.()) return rpcError(ErrorCode.RequestCancelled, "cancelled by the client");
    let subs = inst.subscriptions.get(uri);
    if (!subs) {
      const out = await inst.upstream.call("resources/subscribe", { uri }, client, originId);
      if ("error" in out) return out;
      subs = inst.subscriptions.get(uri) ?? new Set();
      inst.subscriptions.set(uri, subs);
    }
    subs.add(client);
    return { result: {} };
  }

  async unsubscribe(client: ClientHandle, uri: string, originId: Id): Promise<Outcome> {
    const inst = this.existing(client);
    const subs = inst?.subscriptions.get(uri);
    if (!inst || !subs?.delete(client)) return { result: {} };
    if (subs.size > 0) return { result: {} };
    inst.subscriptions.delete(uri);
    return inst.upstream.call("resources/unsubscribe", { uri }, client, originId);
  }

  /** Instance already serving this client, if any (no start). */
  existing(client: ClientHandle): Instance | undefined {
    const inst = this.instances.get(this.keyOf(client.ctx).key);
    return inst && !inst.upstream.isClosed ? inst : undefined;
  }

  /** List tools, prompts and resource templates again; store them and tell clients what changed. */
  async relist(inst: Instance, quiet: string[] = []): Promise<ServerDescription> {
    const init = inst.upstream.init;
    if (!init) throw new Error(`${inst.server.name} is not initialized`);
    const caps = init.capabilities;
    const d: ServerDescription = {
      fingerprint: descriptionFingerprint(inst.server, inst.variant),
      serverInfo: init.serverInfo,
      capabilities: caps,
      ...(init.instructions ? { instructions: init.instructions } : {}),
      updatedAt: this.now(),
    };
    if (caps.tools) d.tools = await inst.upstream.listAll("tools/list", "tools");
    if (caps.prompts) d.prompts = await inst.upstream.listAll("prompts/list", "prompts");
    if (caps.resources)
      d.resourceTemplates = await inst.upstream
        .listAll("resources/templates/list", "resourceTemplates")
        .catch(() => []);
    const prev = this.opts.cache.peek(inst.descKey);
    this.opts.cache.set(inst.descKey, d);
    if (prev) {
      const changed = LIST_NOTIFICATIONS.filter(
        ([k, m]) => !quiet.includes(m) && JSON.stringify(prev[k] ?? null) !== JSON.stringify(d[k] ?? null),
      );
      if (changed.length) {
        this.opts.log?.(`${inst.upstream.label}: ${changed.map(([k]) => k).join(", ")} changed; notifying clients`);
        for (const c of this.clientsOf(inst.descKey)) for (const [, m] of changed) c.notify(m, undefined);
      }
    }
    return d;
  }

  /**
   * `POST /refresh/<server>`: relist running instances (clients get list_changed when it
   * changed) and forget the cached description of variants that are not running.
   */
  async refresh(name: string): Promise<{ refreshed: string[]; forgotten: string[]; errors: Record<string, string> }> {
    const def = this.manifest?.().servers[name];
    const variants = def ? ["default", ...Object.keys(def.variants)] : ["default"];
    const out = { refreshed: [] as string[], forgotten: [] as string[], errors: {} as Record<string, string> };
    for (const variant of variants) {
      const descKey = `${name}@${variant}`;
      const running = this.list().find((i) => i.descKey === descKey && !i.upstream.isClosed && i.upstream.init);
      if (running) {
        try {
          await this.relist(running);
          out.refreshed.push(descKey);
        } catch (err) {
          out.errors[descKey] = (err as Error).message;
        }
      } else if (this.opts.cache.forget(descKey)) {
        out.forgotten.push(descKey);
      }
    }
    return out;
  }

  private clientsOf(descKey: string): ClientHandle[] {
    return [...this.clients].filter((c) => {
      try {
        return this.keyOf(c.ctx).descKey === descKey;
      } catch {
        return false;
      }
    });
  }

  /** The running instance for this client, started when needed; the client joins it in `acquire`. */
  private async instanceFor(client: ClientHandle): Promise<Instance> {
    if (this.stopping) throw new Error("mcpd is stopping");
    const k = this.keyOf(client.ctx);
    const existing = this.instances.get(k.key);
    if (existing && !existing.upstream.isClosed) return existing;
    let p = this.starting.get(k.key);
    if (!p) {
      p = this.startGuarded(client.ctx, k);
      this.starting.set(k.key, p);
      p.finally(() => this.starting.delete(k.key)).catch(() => {});
    }
    return await p;
  }

  /** Circuit breaker: after repeated start failures, answer at once with the log tail and back off. */
  private async startGuarded(ctx: ClientContext, k: ReturnType<InstanceManager["keyOf"]>): Promise<Instance> {
    const bkey = `${k.server.name}|${k.variant}|${k.defFp}`;
    const b = this.breakers.get(bkey);
    const now = this.now();
    if (b && b.until > now) throw new Error(this.breakerMessage(k, b, now));
    try {
      const inst = await this.start(ctx, k);
      this.breakers.delete(bkey);
      return inst;
    } catch (err) {
      // A missing OAuth login is not a crash: no backoff, so the call after `turno mcp login` works.
      if (err instanceof LoginRequiredError) throw err;
      const message = (err as Error).message;
      const failures = (b?.failures ?? 0) + 1;
      const threshold = this.opts.breakerThreshold ?? 3;
      const base = this.opts.breakerBaseMs ?? 5000;
      const until = failures >= threshold ? this.now() + Math.min(base * 2 ** (failures - threshold), 5 * 60_000) : 0;
      this.breakers.set(bkey, { failures, until, lastError: message });
      if (failures >= threshold)
        this.opts.log?.(
          `${k.server.name}: ${failures} failed starts in a row; next try in ${Math.round((until - this.now()) / 1000)}s`,
        );
      throw err;
    }
  }

  private breakerMessage(k: ReturnType<InstanceManager["keyOf"]>, b: Breaker, now: number): string {
    const tail = this.opts.connector.logTail?.(k.server, k.variant, 10);
    return (
      `${k.server.name} failed to start ${b.failures} times in a row (last error: ${b.lastError}); ` +
      `turno tries again in ${Math.max(1, Math.round((b.until - now) / 1000))}s.` +
      (tail ? `\nLast lines of its log:\n${tail}` : "")
    );
  }

  /** Client capabilities to declare upstream: only what the client behind it can honor. */
  private upstreamCapabilities(ctx: ClientContext, scope: Scope): Record<string, unknown> {
    const cc = ctx.clientCapabilities;
    const caps: Record<string, unknown> = {};
    // Shared instances serve many folders: there is no single right answer to roots/list.
    if (scope !== "shared") caps.roots = { listChanged: true };
    if (cc === undefined) caps.elicitation = { form: {} };
    else if (cc.elicitation) caps.elicitation = cc.elicitation;
    if (cc?.sampling) caps.sampling = cc.sampling;
    return caps;
  }

  private async start(ctx: ClientContext, k: ReturnType<InstanceManager["keyOf"]>): Promise<Instance> {
    const server = k.server;
    const { transport, pid, warnings } = await this.opts.connector.connect(server, k.variant, ctx, k.workdir);
    for (const w of warnings ?? []) this.opts.log?.(`warning: ${w}`);
    let inst!: Instance;
    const hint = refusalHint(server, k.scope);
    const upstream = new Upstream({
      label: `${server.name}${k.variant === "default" ? "" : `@${k.variant}`}`,
      connect: async () => transport,
      ...(pid ? { pid } : {}),
      capabilities: this.upstreamCapabilities(ctx, k.scope),
      localRoots: () =>
        inst && inst.scope !== "shared" && inst.workdirKnown
          ? { roots: [{ uri: pathToFileURL(inst.workdir).href, name: basename(inst.workdir) || inst.workdir }] }
          : undefined,
      ...(hint ? { refusalHint: hint } : {}),
      sessions: () => (inst ? inst.clients.size : 0),
      onBroadcast: (method, params) => this.onBroadcast(inst, method, params),
      onClose: (reason) => {
        if (this.instances.get(k.key) === inst) this.instances.delete(k.key);
        this.opts.log?.(`stopped ${inst.upstream.label} (${reason})`);
      },
      ...(this.opts.log ? { log: this.opts.log } : {}),
    });
    inst = {
      key: k.key,
      descKey: k.descKey,
      server,
      defFp: k.defFp,
      scope: k.scope,
      variant: k.variant,
      upstream,
      clients: new Set(),
      workdir: k.workdir,
      workdirKnown: k.workdirKnown,
      subscriptions: new Map(),
      ...(k.pid ? { pid: k.pid } : {}),
    };
    await upstream.start();
    if (this.stopping) {
      // It began before mcpd started to stop: stop it now, nobody else will.
      await upstream.close("mcpd is stopping");
      throw new Error("mcpd is stopping");
    }
    this.instances.set(k.key, inst);
    this.starts.set(k.key, (this.starts.get(k.key) ?? 0) + 1);
    this.opts.log?.(`started ${upstream.label} pid=${upstream.pid ?? "-"} key=${k.key}`);
    // Every real start relists: a server updated in place (npx, uvx, a new build) shows its new tools.
    inst.described = this.relist(inst);
    inst.described.catch((err) => this.opts.log?.(`relist ${upstream.label} failed: ${(err as Error).message}`));
    return inst;
  }

  private onBroadcast(inst: Instance, method: string, params: Record<string, unknown> | undefined): void {
    if (method === "notifications/resources/updated") {
      const uri = typeof params?.uri === "string" ? params.uri : "";
      for (const c of inst.subscriptions.get(uri) ?? []) c.notify(method, params);
      return;
    }
    if (method === "notifications/resources/list_changed") {
      // Resources are not cached: tell this instance's clients (and listen streams), then refresh the templates quietly.
      const targets = new Set<ClientHandle>(inst.clients);
      for (const c of this.clientsOf(inst.descKey)) if (c.listening) targets.add(c);
      for (const c of targets) c.notify(method, params);
      this.relist(inst, [method]).catch((err) =>
        this.opts.log?.(`refresh ${inst.upstream.label} failed: ${(err as Error).message}`),
      );
      return;
    }
    if (method.endsWith("/list_changed")) {
      this.relist(inst).catch((err) =>
        this.opts.log?.(`refresh ${inst.upstream.label} failed: ${(err as Error).message}`),
      );
      return;
    }
    for (const c of inst.clients) c.notify(method, params);
  }

  private expireLease(inst: Instance): void {
    const s = inst.server;
    if (!inst.holder || s.kind !== "stdio") return;
    const h = inst.holder;
    const dead = h.ctx.pid ? !this.isAlive(h.ctx.pid) : false;
    // A long call keeps the lease: the holder is busy, not idle.
    const idle = inst.upstream.inflightFor(h) === 0 && this.now() - h.lastSeen > s.lease * 1000;
    // The lease moves on: the old holder leaves the instance, as a session refused the lease is never in it.
    if (dead || idle || !this.clients.has(h)) this.leave(inst, h, "exclusive lease expired");
  }

  /** Whether an instance still matches the manifest (false once its definition changed or went away). */
  private current(inst: Instance): boolean {
    if (!this.manifest) return true;
    const def = this.manifest().servers[inst.server.name];
    return def !== undefined && definitionFingerprint(def) === inst.defFp;
  }

  /** `[mcpd] idle_under_pressure` changed in config.toml: applies from the next reap. */
  setIdleUnderPressure(seconds: number): void {
    this.opts.idleUnderPressure = seconds;
  }

  /**
   * The memory pressure for /status and `turno mcp top`: the level the last reap
   * read (null while the feature is off or before the first read), the configured limit, and
   * the idle cap that applies now (null when servers keep their own limits).
   */
  memoryPressure(): {
    level: PressureLevel | null;
    checkedAt: number | null;
    idleUnderPressure: number;
    idleCap: number | null;
  } {
    const under = this.opts.idleUnderPressure ?? 0;
    const watched = this.opts.pressure !== undefined && under > 0 && this.pressureCheckedAt !== undefined;
    const level = watched ? this.pressureLevel : null;
    const cap = level ? effectiveIdle(Number.POSITIVE_INFINITY, level, under) : Number.POSITIVE_INFINITY;
    return {
      level,
      checkedAt: watched ? (this.pressureCheckedAt ?? null) : null,
      idleUnderPressure: under,
      idleCap: Number.isFinite(cap) ? cap : null,
    };
  }

  /** Read memory pressure; a failing probe counts as normal. Logs when the level changes. */
  async readPressure(): Promise<PressureLevel> {
    let level: PressureLevel = "normal";
    if (this.opts.pressure && (this.opts.idleUnderPressure ?? 0) > 0) {
      try {
        level = await this.opts.pressure();
      } catch {
        level = "normal";
      }
      this.pressureCheckedAt = this.now();
    } else {
      this.pressureCheckedAt = undefined;
    }
    if (level !== this.pressureLevel) {
      const under = this.opts.idleUnderPressure ?? 0;
      this.opts.log?.(
        level === "normal"
          ? "memory pressure is normal again: servers keep their own idle limits"
          : `memory pressure is ${level}: idle servers stop after ${effectiveIdle(Number.POSITIVE_INFINITY, level, under)}s at most`,
      );
      this.pressureLevel = level;
    }
    return level;
  }

  /**
   * Stop instances whose owner died, whose definition changed, or that sat idle too long; forget
   * dead clients. Under memory pressure the idle limit shrinks, and under critical
   * pressure it applies to session servers too.
   */
  async reap(): Promise<string[]> {
    const stopped: string[] = [];
    const level = await this.readPressure();
    for (const c of [...this.clients]) {
      if (c.ctx.pid && !this.isAlive(c.ctx.pid)) this.detach(c);
    }
    for (const inst of [...this.instances.values()]) {
      this.expireLease(inst);
      const quiet = inst.upstream.inflight === 0;
      const ownerAlive = inst.pid !== undefined && this.isAlive(inst.pid);
      const ownerDead = inst.pid !== undefined && !ownerAlive;
      const stale = quiet && !this.current(inst);
      // A session server lives as long as its session: its state (a browser, a login) is the
      // point. Under critical memory pressure a quiet one stops like any other; the next call
      // starts it again.
      const idleApplies = !(inst.scope === "session" && ownerAlive && level !== "critical");
      const limit = effectiveIdle(inst.server.idle, level, this.opts.idleUnderPressure ?? 0);
      const idleFor = this.now() - inst.upstream.lastActivity;
      const idle = idleApplies && quiet && idleFor > limit * 1000;
      if (ownerDead || stale || idle) {
        // Only pressure stops a session server whose launcher lives, whatever its own limit.
        const ownLimit = idleFor > inst.server.idle * 1000 && !(inst.scope === "session" && ownerAlive);
        const why = ownerDead
          ? "owner exited"
          : stale
            ? "definition changed"
            : ownLimit
              ? "idle"
              : "idle (memory pressure)";
        this.instances.delete(inst.key);
        // That key never comes back (dead PID, old definition): forget its start count.
        if (ownerDead || stale) this.starts.delete(inst.key);
        await this.close(inst);
        stopped.push(`${inst.upstream.label}: ${why}`);
      }
    }
    return stopped;
  }

  list(): Instance[] {
    return [...this.instances.values()];
  }

  /** How many times the instance under `key` started again after its first start. */
  restarts(key: string): number {
    return Math.max(0, (this.starts.get(key) ?? 0) - 1);
  }

  clientCount(): number {
    return this.clients.size;
  }

  /** `turno mcp login` (through `POST /login/<server>`): the next request reads the secret store. */
  forgetLogin(server: string, variants?: string[]): void {
    this.opts.connector.forgetLogin?.(server, variants);
  }

  /** `turno mcp logout` (through `POST /logout/<server>`), before it removes the login. */
  async logoutLogin(server: string, variants: string[] | undefined, revokeWith?: RemoteServer): Promise<LogoutResult> {
    if (this.opts.connector.logoutLogin) return this.opts.connector.logoutLogin(server, variants, revokeWith);
    this.opts.connector.forgetLogin?.(server, variants);
    return { revoked: 0, failed: [] };
  }

  /** At shutdown: save OAuth tokens still only in memory; what could not be saved. */
  async flushLogins(): Promise<UnsavedLogin[]> {
    return (await this.opts.connector.flushLogins?.()) ?? [];
  }

  /** OAuth tokens only in memory right now. */
  unsavedLogins(): UnsavedLogin[] {
    return this.opts.connector.unsavedLogins?.() ?? [];
  }

  /** Calls in flight, servers still starting included: what a stopping mcpd waits for. */
  busy(): boolean {
    return this.starting.size > 0 || [...this.instances.values()].some((i) => i.upstream.inflight > 0);
  }

  /** mcpd is stopping: nothing starts from now on; stops every server, a starting one once it is up. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([this.stopAll(), ...this.starting.values(), ...this.closing]);
  }

  private close(inst: Instance): Promise<void> {
    const closed: Promise<void> = inst.upstream.close().finally(() => this.closing.delete(closed));
    this.closing.add(closed);
    return closed;
  }

  async stopAll(): Promise<void> {
    const all = [...this.instances.values()];
    this.instances.clear();
    await Promise.all(all.map((i) => this.close(i)));
  }

  async stop(key: string): Promise<boolean> {
    const inst = this.instances.get(key);
    if (!inst) return false;
    this.instances.delete(key);
    await this.close(inst);
    return true;
  }
}

/**
 * Resolve a command against an installed package (turno mcp install). A declared package that
 * is not installed still runs through `npx -y -p <package> <command>`, with a warning: `mcp
 * import` writes `package` and `mcp install` is a separate step, so failing here would break
 * imported setups.
 */
export function resolveCommand(
  server: StdioServer,
  command: string,
  args: string[],
  serversDir: string,
): { command: string; args: string[]; warning?: string } {
  if (server.package) {
    const local = join(serversDir, server.name, "node_modules", ".bin", command);
    if (existsSync(local)) return { command: local, args };
    return {
      command: "npx",
      args: ["-y", "-p", server.package, command, ...args],
      warning: `${server.name}: package ${server.package} is not installed, so npx resolves and runs it at every start. Run \`turno mcp install ${server.name}\` to install it once.`,
    };
  }
  return { command, args };
}
