import type { BrowserContext } from "patchright-core";

/**
 * A second DevTools client on the Chrome that Patchright drives over `--remote-debugging-pipe`,
 * without a debugging port. The pipe has one end, held by Patchright's CDP connection; the
 * multiplexer sits between that connection and the pipe's transport and gives each client its
 * own browser-level session (`Target.attachToBrowserTarget`, flat mode).
 *
 * Routing, for every message Chrome sends:
 * 1. a reply to one of the multiplexer's own requests (no session, one of its negative ids) is
 *    taken here and never reaches Patchright, whose root session asserts on an id it did not send;
 * 2. a message of a session a client owns (its browser session, and every session attached from
 *    it, followed through `Target.attachedToTarget` and the replies of `Target.attachTo*`) goes
 *    to that client only, its browser session id taken off;
 * 3. a message of a session a client owned and left is dropped, until Chrome confirms the
 *    client's browser session detached; after that Chrome sends nothing more on it;
 * 4. anything else goes to Patchright unchanged.
 *
 * For every message a client sends: one without a session goes to its browser session; one on
 * a session it does not own is answered here with Chrome's own "Session with given id not
 * found." error, so a client can never send on, or detach, a session of Patchright's (whose
 * reply Patchright would assert on). `Extensions.loadUnpacked` and `Extensions.uninstall` are
 * answered here with an error too, unless the multiplexer was installed with
 * `allowExtensionLoading`; the ids of the extensions a client loaded are kept for that client.
 * Patchright's own messages go to the pipe unchanged.
 *
 * It touches Patchright internals that are not API: the in-process `toImpl` bridge, the
 * server-side browser's `_connection`, and that connection's `_transport` with its `onmessage`,
 * `onclose` and `send`. test/upstream-contract.test.ts pins each of them.
 */

export interface CdpMessage {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** The transport under Patchright's CDP connection (patchright-core's server `PipeTransport`). */
export interface CdpTransport {
  send(message: CdpMessage): void;
  onmessage?: ((message: CdpMessage) => void) | undefined;
  onclose?: ((reason?: string) => void) | undefined;
}

/** What a client sent, by protocol domain and for a short list of methods, never parameters. */
export interface ClientCounts {
  in: number;
  out: number;
  domains: Record<string, number>;
  named: Record<string, number>;
  /** Messages answered here: on a session the client does not own, or a method it may not call. */
  refused: number;
}

const NAMED = new Set([
  "Storage.getCookies",
  "Storage.setCookies",
  "Network.getAllCookies",
  "Network.getCookies",
  "Network.setCookies",
  "Fetch.enable",
  "Target.createBrowserContext",
  "WebAuthn.enable",
  "Runtime.evaluate",
  "Browser.close",
  "Browser.setDownloadBehavior",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Extensions.loadUnpacked",
  "Extensions.uninstall",
]);

/** The methods that add or remove an extension: refused unless `allowExtensionLoading`. */
const EXTENSION_LOADING = new Set(["Extensions.loadUnpacked", "Extensions.uninstall"]);

export interface CdpMuxOptions {
  /** Lets clients call `Extensions.loadUnpacked` and `Extensions.uninstall`. Off by default. */
  allowExtensionLoading?: boolean;
}

/** The methods whose reply hands the caller a new session. */
const ATTACHING = new Set(["Target.attachToTarget", "Target.attachToBrowserTarget"]);

/** Ids of the multiplexer's own requests: below every id Patchright uses (its counter, and -9999). */
const FIRST_OWN_ID = -1_000_000;

export interface MuxClient {
  /** The client's browser session. */
  readonly sessionId: string;
  /** A message from the client. */
  send(message: CdpMessage): void;
  /** Detaches the client's browser session; Chrome drops the sessions attached from it. */
  detach(): Promise<void>;
  counts(): ClientCounts;
  /** Ids of the extensions this client loaded through `Extensions.loadUnpacked` and still has. */
  extensionIds(): string[];
}

interface InFlight {
  method: string;
  /** The extension id of an `Extensions.uninstall`. */
  extensionId?: string;
}

interface Client {
  sessionId: string;
  deliver: (message: CdpMessage) => void;
  closed: (reason: string) => void;
  /** `<session>:<id>` of each request in flight. */
  inflight: Map<string, InFlight>;
  counts: ClientCounts;
  extensions: Set<string>;
  gone: boolean;
}

export class CdpMux {
  private readonly owners = new Map<string, Client>();
  /** Sessions a client owned and left, with that client, until Chrome confirms they ended. */
  private readonly left = new Map<string, Client>();
  private readonly pending = new Map<number, { resolve(r: CdpMessage): void }>();
  private readonly timedOutAttaches = new Set<number>();
  private readonly clients = new Set<Client>();
  private nextId = FIRST_OWN_ID;
  private closed = false;
  private readonly patchright: (message: CdpMessage) => void;
  private readonly send: (message: CdpMessage) => void;
  private readonly allowExtensionLoading: boolean;

  private constructor(transport: CdpTransport, options: CdpMuxOptions) {
    const patchright = transport.onmessage;
    if (!patchright) throw new Error("cdp-mux: the transport has no reader (Patchright's connection is gone)");
    this.patchright = patchright;
    this.send = transport.send.bind(transport);
    this.allowExtensionLoading = options.allowExtensionLoading === true;
    transport.onmessage = (message) => this.route(message);
    const onclose = transport.onclose;
    transport.onclose = (reason) => {
      this.closed = true;
      for (const client of [...this.clients]) this.drop(client, "chrome_closed");
      for (const p of this.pending.values()) p.resolve({ error: { code: -32000, message: "the pipe closed" } });
      this.pending.clear();
      this.timedOutAttaches.clear();
      this.left.clear();
      onclose?.(reason);
    };
  }

  /** Installs the multiplexer on a transport whose reader is Patchright's connection. */
  static install(transport: CdpTransport, options: CdpMuxOptions = {}): CdpMux {
    return new CdpMux(transport, options);
  }

  /** The transport of the Chrome a persistent context runs in (the chrome engine's launch). */
  static transportOf(context: BrowserContext): CdpTransport {
    const bridge = (context as unknown as { _connection?: { toImpl?: (x: unknown) => unknown } })._connection;
    if (typeof bridge?.toImpl !== "function")
      throw new Error("cdp-mux: this browser is not in this process (no in-process bridge)");
    const server = bridge.toImpl(context) as { _browser?: { _connection?: { _transport?: CdpTransport } } };
    const transport = server?._browser?._connection?._transport;
    if (!transport || typeof transport.send !== "function")
      throw new Error("cdp-mux: the browser's CDP transport cannot be reached");
    return transport;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** Sessions still held as left, waiting for Chrome to confirm they ended. */
  get leftCount(): number {
    return this.left.size;
  }

  /** Opens a browser session for a client; `deliver` gets Chrome's messages for it. */
  async attach(deliver: (message: CdpMessage) => void, closed: (reason: string) => void): Promise<MuxClient> {
    const reply = await this.request("Target.attachToBrowserTarget");
    const sessionId = reply.result?.sessionId;
    if (typeof sessionId !== "string")
      throw new Error(`cdp-mux: Chrome gave no browser session: ${reply.error?.message ?? "no session id"}`);
    const client: Client = {
      sessionId,
      deliver,
      closed,
      inflight: new Map(),
      counts: { in: 0, out: 0, domains: {}, named: {}, refused: 0 },
      extensions: new Set(),
      gone: false,
    };
    this.clients.add(client);
    this.owners.set(sessionId, client);
    return {
      sessionId,
      send: (message) => this.fromClient(client, message),
      detach: async () => {
        if (client.gone) return;
        this.drop(client, "detached");
        if (!this.closed) await this.request("Target.detachFromTarget", { sessionId });
        // Chrome answered: the browser session and every session attached from it have ended,
        // and whatever they sent before came first on the pipe.
        this.forget(client);
      },
      counts: () => structuredClone(client.counts),
      extensionIds: () => [...client.extensions],
    };
  }

  private request(method: string, params?: Record<string, unknown>): Promise<CdpMessage> {
    if (this.closed) return Promise.resolve({ error: { code: -32000, message: "the pipe closed" } });
    const id = this.nextId--;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (method === "Target.attachToBrowserTarget") this.timedOutAttaches.add(id);
        resolve({ error: { code: -32000, message: "Chrome did not answer." } });
      }, 2_000).unref();
      const finish = (reply: CdpMessage) => {
        clearTimeout(timer);
        resolve(reply);
      };
      this.pending.set(id, { resolve: finish });
      try {
        this.send({ id, method, ...(params ? { params } : {}) });
      } catch {
        this.pending.delete(id);
        finish({ error: { code: -32000, message: "Chrome is unavailable." } });
      }
    });
  }

  private fromClient(client: Client, message: CdpMessage): void {
    if (client.gone) return;
    if (typeof message?.id !== "number" || typeof message.method !== "string") {
      client.deliver({
        id: message?.id ?? 0,
        error: { code: -32600, message: "Message must have integer 'id' and string 'method'" },
      });
      return;
    }
    const sessionId = message.sessionId ?? client.sessionId;
    if (this.owners.get(sessionId) !== client) {
      client.counts.refused++;
      client.deliver({
        id: message.id,
        ...(message.sessionId !== undefined ? { sessionId: message.sessionId } : {}),
        error: { code: -32001, message: "Session with given id not found." },
      });
      return;
    }
    const domain = message.method.split(".")[0] ?? "";
    client.counts.domains[domain] = (client.counts.domains[domain] ?? 0) + 1;
    if (NAMED.has(message.method)) client.counts.named[message.method] = (client.counts.named[message.method] ?? 0) + 1;
    if (EXTENSION_LOADING.has(message.method) && !this.allowExtensionLoading) {
      client.counts.refused++;
      client.deliver({
        id: message.id,
        ...(message.sessionId !== undefined ? { sessionId: message.sessionId } : {}),
        error: { code: -32000, message: `${message.method} is not allowed on this endpoint.` },
      });
      return;
    }
    client.counts.in++;
    const extensionId = message.params?.id;
    client.inflight.set(`${sessionId}:${message.id}`, {
      method: message.method,
      ...(message.method === "Extensions.uninstall" && typeof extensionId === "string" ? { extensionId } : {}),
    });
    this.send({ ...message, sessionId });
  }

  private route(message: CdpMessage): void {
    if (message.sessionId === undefined && message.id !== undefined) {
      const own = this.pending.get(message.id);
      if (own) {
        this.pending.delete(message.id);
        own.resolve(message);
        return;
      }
      if (this.timedOutAttaches.delete(message.id)) {
        const sessionId = message.result?.sessionId;
        if (!message.error && typeof sessionId === "string")
          void this.request("Target.detachFromTarget", { sessionId });
      }
      if (message.id <= FIRST_OWN_ID) return;
    }
    if (message.sessionId !== undefined) {
      const client = this.owners.get(message.sessionId);
      if (client) {
        this.toClient(client, message);
        return;
      }
      if (this.left.has(message.sessionId)) return;
    }
    // A client's browser session that Chrome ended (Patchright ignores the event: not its session).
    if (message.method === "Target.detachedFromTarget" && message.sessionId === undefined) {
      const ended = this.owners.get(message.params?.sessionId as string);
      if (ended && ended.sessionId === message.params?.sessionId) {
        this.drop(ended, "detached_by_chrome");
        this.forget(ended);
      }
    }
    this.patchright(message);
  }

  private toClient(client: Client, message: CdpMessage): void {
    const session = message.sessionId as string;
    if (message.method === "Target.attachedToTarget") {
      const child = message.params?.sessionId;
      if (typeof child === "string") this.own(client, child);
    } else if (message.method === "Target.detachedFromTarget") {
      // Chrome ended the child session: nothing more comes on it, so it is not held as left.
      const child = message.params?.sessionId;
      if (typeof child === "string" && child !== client.sessionId) this.owners.delete(child);
    } else if (message.id !== undefined) {
      const key = `${session}:${message.id}`;
      const request = client.inflight.get(key);
      client.inflight.delete(key);
      if (request && !message.error) this.replied(client, request, message.result);
    }
    client.counts.out++;
    if (session === client.sessionId) {
      const { sessionId: _drop, ...rest } = message;
      client.deliver(rest);
    } else client.deliver(message);
  }

  /** A successful reply to a client's request: what it changes in the client's state. */
  private replied(client: Client, request: InFlight, result: Record<string, unknown> | undefined): void {
    if (ATTACHING.has(request.method) && typeof result?.sessionId === "string") this.own(client, result.sessionId);
    else if (request.method === "Extensions.loadUnpacked" && typeof result?.id === "string")
      client.extensions.add(result.id);
    else if (request.method === "Extensions.uninstall" && request.extensionId !== undefined)
      client.extensions.delete(request.extensionId);
  }

  private own(client: Client, sessionId: string): void {
    this.left.delete(sessionId);
    this.owners.set(sessionId, client);
  }

  private drop(client: Client, reason: string): void {
    if (client.gone) return;
    client.gone = true;
    this.clients.delete(client);
    client.inflight.clear();
    client.extensions.clear();
    for (const [sessionId, owner] of [...this.owners])
      if (owner === client) {
        this.owners.delete(sessionId);
        this.left.set(sessionId, client);
      }
    client.closed(reason);
  }

  /** Stops holding the sessions a client left. */
  private forget(client: Client): void {
    for (const [sessionId, owner] of [...this.left]) if (owner === client) this.left.delete(sessionId);
  }
}
