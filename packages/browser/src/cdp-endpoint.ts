import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { CdpMessage, ClientCounts, MuxClient } from "./cdp-mux.js";
import { upstream } from "./upstream.js";

/**
 * A DevTools endpoint served by turno on 127.0.0.1, for one program at a time, behind a token
 * made when it opens. Every request, HTTP or WebSocket, passes three checks first:
 *
 * 1. Host is `127.0.0.1:<port>` or `localhost:<port>`, so a page that rebinds a name to
 *    127.0.0.1 is refused;
 * 2. no `Origin` header at all, so no page and no extension gets in (native clients send none);
 * 3. the token in the path, compared in constant time (SHA-256 of both sides, then
 *    `timingSafeEqual`, so the time taken says nothing of the value or its length).
 *
 * Paths: the WebSocket at `/devtools/browser/<token>`, and `GET /<token>/json/version` (and
 * `/json/version/`, the form Playwright appends) for clients that discover it from an HTTP base.
 * Everything else is 404. A second program while one is connected gets 409.
 *
 * The token lives in this object only: never in a log line, an error message or `refused`.
 */

type RefusedCause = "host" | "origin" | "token" | "busy";

export interface CdpEndpointOptions {
  /** Opens a browser session for a connected program (`CdpMux.attach`). */
  attach(deliver: (message: CdpMessage) => void, closed: (reason: string) => void): Promise<MuxClient>;
  /** `Browser.getVersion`'s result, for `/json/version`. */
  version(): Promise<Record<string, unknown>>;
  /** A refused request: the cause, and for an Origin refusal the Origin's scheme and host. */
  onRefused?(cause: RefusedCause, origin?: string): void;
  /** Called when a program connects and when it leaves, with what it sent. */
  onClient?(
    event: { type: "connected" } | { type: "disconnected"; ms: number; end: string; counts: ClientCounts },
  ): void;
}

export interface CdpEndpoint {
  port: number;
  /** `ws://127.0.0.1:<port>/devtools/browser/<token>`. A secret while the endpoint is open. */
  readonly ws: string;
  /** `http://127.0.0.1:<port>/<token>`. A secret while the endpoint is open. */
  readonly http: string;
  /** First 8 hex digits of the token's SHA-256: names the endpoint without the token. */
  tokenId: string;
  refused: Record<RefusedCause, number>;
  connected(): boolean;
  close(): Promise<void>;
}

interface WsSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "message", listener: (data: Buffer | string) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

interface WsServer {
  handleUpgrade(request: unknown, socket: Duplex, head: Buffer, done: (client: WsSocket) => void): void;
  close(): void;
}

const OPEN = 1;

/** An Origin's scheme and host, for a log line (never a path or query). */
function originLabel(origin: string | undefined): string {
  try {
    const u = new URL(origin ?? "");
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(origin).slice(0, 40);
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** True when `candidate` is the token; constant time whatever either length. */
export function tokenMatches(token: Buffer, candidate: string): boolean {
  return timingSafeEqual(token, digest(candidate));
}

/** True when the Host header names this endpoint by a loopback name and its own port. */
export function hostAllowed(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

/** The token a path carries for its kind, or undefined when the path is no endpoint path. */
export function pathToken(path: string, kind: "ws" | "http"): string | undefined {
  const m =
    kind === "ws"
      ? /^\/devtools\/browser\/([A-Za-z0-9_-]+)$/.exec(path)
      : /^\/([A-Za-z0-9_-]+)\/json\/version\/?$/.exec(path);
  return m?.[1];
}

export async function openCdpEndpoint(options: CdpEndpointOptions): Promise<CdpEndpoint> {
  const { wsServer: WebSocketServer } = upstream().utils as unknown as {
    wsServer: new (o: Record<string, unknown>) => WsServer;
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024, perMessageDeflate: false });
  const token = randomBytes(32).toString("base64url");
  const tokenDigest = digest(token);
  const refused: Record<RefusedCause, number> = { host: 0, origin: 0, token: 0, busy: 0 };
  let port = 0;
  interface Slot {
    socket: WsSocket;
    client?: MuxClient;
    detached?: true;
  }
  const live = new Set<Slot>();
  const detach = (slot: Slot) => {
    if (slot.detached || !slot.client) return Promise.resolve();
    slot.detached = true;
    return slot.client.detach().catch(() => {});
  };

  /** The first check that fails, or undefined. Order: Host, Origin, token. */
  const check = (req: IncomingMessage, kind: "ws" | "http"): RefusedCause | undefined => {
    if (!hostAllowed(req.headers.host, port)) return "host";
    if (req.headers.origin !== undefined) return "origin";
    const path = (req.url ?? "").split("?")[0] ?? "";
    const candidate = pathToken(path, kind);
    if (candidate === undefined || !tokenMatches(tokenDigest, candidate)) return "token";
    return undefined;
  };
  const status: Record<RefusedCause, number> = { host: 403, origin: 403, token: 404, busy: 409 };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const cause = req.method === "GET" ? check(req, "http") : "token";
    if (cause) {
      refused[cause]++;
      options.onRefused?.(cause, cause === "origin" ? originLabel(req.headers.origin) : undefined);
      res.writeHead(status[cause], { "content-type": "text/plain" }).end(cause === "token" ? "not found" : "refused");
      return;
    }
    options
      .version()
      .then((v) => {
        const body = JSON.stringify({
          Browser: v.product,
          "Protocol-Version": v.protocolVersion,
          "User-Agent": v.userAgent,
          "V8-Version": v.jsVersion,
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${token}`,
        });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      })
      .catch(() => res.writeHead(502).end("browser unavailable"));
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let cause = check(req, "ws");
    if (!cause && live.size > 0) cause = "busy";
    if (cause) {
      refused[cause]++;
      options.onRefused?.(cause, cause === "origin" ? originLabel(req.headers.origin) : undefined);
      socket.end(
        `HTTP/1.1 ${status[cause]} ${cause === "busy" ? "Conflict" : cause === "token" ? "Not Found" : "Forbidden"}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`,
      );
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const since = Date.now();
      const slot: Slot = { socket: ws };
      live.add(slot);
      const queue: string[] = [];
      let end = "client_closed";
      const finish = () => {
        if (!live.has(slot)) return;
        live.delete(slot);
        const counts = slot.client?.counts() ?? { in: 0, out: 0, domains: {}, named: {}, refused: 0 };
        void detach(slot);
        options.onClient?.({ type: "disconnected", ms: Date.now() - since, end, counts });
      };
      const handle = (text: string) => {
        let message: CdpMessage;
        try {
          message = JSON.parse(text) as CdpMessage;
        } catch {
          end = "bad_message";
          ws.close(1007, "not JSON");
          return;
        }
        slot.client?.send(message);
      };
      ws.on("message", (data) => {
        const text = typeof data === "string" ? data : data.toString("utf8");
        if (slot.client) handle(text);
        else queue.push(text);
      });
      ws.on("close", finish);
      ws.on("error", () => {});
      options
        .attach(
          (message) => {
            if (ws.readyState === OPEN) ws.send(JSON.stringify(message));
          },
          (reason) => {
            end = reason;
            if (ws.readyState === OPEN) ws.close(1001, reason);
          },
        )
        .then((client) => {
          slot.client = client;
          options.onClient?.({ type: "connected" });
          if (ws.readyState !== OPEN) {
            finish();
            return;
          }
          for (const text of queue.splice(0)) handle(text);
        })
        .catch(() => {
          end = "attach_failed";
          ws.close(1011, "the browser did not take a session");
        });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  const tokenId = tokenDigest.toString("hex").slice(0, 8);
  const endpoint = {
    port,
    tokenId,
    refused,
    connected: () => live.size > 0,
    async close() {
      for (const slot of [...live]) {
        await detach(slot);
        slot.socket.terminate();
      }
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  // Not enumerable: a JSON.stringify or a util.inspect of the endpoint never carries the token.
  Object.defineProperty(endpoint, "ws", { get: () => `ws://127.0.0.1:${port}/devtools/browser/${token}` });
  Object.defineProperty(endpoint, "http", { get: () => `http://127.0.0.1:${port}/${token}` });
  return endpoint as CdpEndpoint;
}
