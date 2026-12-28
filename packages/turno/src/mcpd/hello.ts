/**
 * How turno makes sure the process on mcpd's port is this user's mcpd before it sends that
 * process a token. Any local process can listen on the port while mcpd is not running, so
 * the client never sends a credential to find out who is there:
 *
 * 1. It asks the system who owns the listening socket (on macOS that starts with a TCP
 *    connection that sends no data). Another user, or an owner the system cannot name, is
 *    not mcpd, and turno sends it nothing.
 * 2. On a fresh connection it sends `GET /hello?nonce=<random>` with no credentials. mcpd
 *    answers with HMAC-SHA256(master, "mcpd-hello:" + nonce + ":" + port), which only a holder
 *    of the master token can compute; the client checks it in constant time.
 * 3. Only then does that connection carry a token. Admin requests stay on the one connection
 *    the proof came on; MCP sessions (`verifiedFetch`) run the hello on every new connection
 *    before its first request. Either way a token reaches only a process that gave the proof
 *    on that same connection, not whoever holds the port a moment later.
 *
 * The proof is domain separated from the profile tokens (tokens.ts: "profile:" + name) and
 * bound to a fresh nonce and the port, so an answer is good for one check only.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { Socket, connect } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { MACOS_PS, type PeerOptions, type PortOwner, describeOwner, portOwner } from "./peerpid.js";

const run = promisify(execFile);

export const HELLO_PATH = "/hello";
const NONCE = /^[0-9a-f]{64}$/;
/** The whole hello answer, head and body; mcpd's is about 150 bytes. */
const HELLO_MAX_BYTES = 4096;
/**
 * How long a hello may take, for every caller: on a loaded machine mcpd may take a while to tell
 * which user the connection comes from before it answers. One timer covers the whole hello.
 */
const HELLO_TIMEOUT_MS = 10_000;
/** An admin answer (/status lists every session and instance). */
const ADMIN_MAX_BYTES = 8 << 20;

/** Whether `nonce` has the shape clients send: 32 random bytes in hex. */
export function isHelloNonce(nonce: unknown): nonce is string {
  return typeof nonce === "string" && NONCE.test(nonce);
}

/** What mcpd answers to a hello on `port`: proof that it holds the master token. */
export function helloProof(master: string, nonce: string, port: number): string {
  return createHmac("sha256", master).update(`mcpd-hello:${nonce}:${port}`).digest("base64url");
}

interface McpdResponse {
  status: number;
  body: unknown;
}

/** A connection to a verified mcpd. Admin requests go over the socket the proof came on. */
interface McpdLink {
  /** The pid mcpd reported in its hello. */
  pid?: number;
  owner: PortOwner;
  /** An admin request with the master token. */
  request(method: "GET" | "POST", path: string, timeoutMs?: number): Promise<McpdResponse>;
  close(): void;
}

export type McpdVerdict =
  | { state: "ours"; link: McpdLink }
  /** Nothing listens on the port. */
  | { state: "down" }
  /** An mcpd of this user that cannot prove it holds this token: older than this turno, or started before a rotation. */
  | { state: "outdated"; owner: PortOwner }
  /** Not this user's mcpd: another user, an owner the system cannot name, or no valid proof. */
  | { state: "foreign"; owner: PortOwner; otherUser: boolean };

export interface ConnectOptions extends PeerOptions {
  /** Replaces both the hello's deadline (HELLO_TIMEOUT_MS) and the admin requests' default (2 s); tests set it. */
  timeoutMs?: number;
  /** This user's uid; tests set it. Undefined on systems without uids, where only the proof counts. */
  uid?: number | undefined;
}

/** A verified mcpd took the request but did not answer in time. */
export class McpdTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`mcpd did not answer in ${timeoutMs} ms`);
    this.name = "McpdTimeoutError";
  }
}

/** The hello failed: the process on the port did not prove it is mcpd. */
class HelloError extends Error {
  constructor(
    message: string,
    readonly refused = false,
  ) {
    super(message);
    this.name = "HelloError";
  }
}

/**
 * Open a connection to `port` and run the hello on it, reading at most HELLO_MAX_BYTES. On
 * success the socket is left open with nothing pending, ready for HTTP requests that carry a
 * token, and the pid mcpd reported is returned with it.
 */
function helloSocket(port: number, token: string, timeoutMs: number): Promise<{ socket: Socket; pid?: number }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const nonce = randomBytes(32).toString("hex");
    let buf = Buffer.alloc(0);
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new HelloError(`no answer to the hello in ${timeoutMs} ms`)), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > HELLO_MAX_BYTES) return fail(new HelloError("the hello answer is too large"));
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buf.subarray(0, end).toString("latin1").split("\r\n");
      const status = /^HTTP\/1\.1 (\d{3})/.exec(head[0] ?? "")?.[1];
      let length: number | undefined;
      for (const line of head.slice(1)) {
        const m = /^([^:]+):\s*(.*)$/.exec(line);
        const name = m?.[1]?.toLowerCase();
        if (name === "content-length") length = Number(m?.[2]);
        if (name === "transfer-encoding" || (name === "connection" && /close/i.test(m?.[2] ?? "")))
          return fail(new HelloError("the hello answer is not mcpd's"));
      }
      if (status !== "200" || length === undefined || !Number.isInteger(length))
        return fail(new HelloError("the hello answer is not mcpd's"));
      const body = buf.subarray(end + 4);
      if (body.length < length) return;
      if (body.length > length) return fail(new HelloError("the hello answer is not mcpd's"));
      let parsed: { proof?: unknown; pid?: unknown } = {};
      try {
        parsed = JSON.parse(body.toString("utf8")) as typeof parsed;
      } catch {
        /* no proof */
      }
      const want = Buffer.from(helloProof(token, nonce, port));
      const got = Buffer.from(typeof parsed.proof === "string" ? parsed.proof : "");
      if (want.length !== got.length || !timingSafeEqual(want, got))
        return fail(new HelloError("the process on the port did not prove it is your mcpd"));
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      resolve({ socket, ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}) });
    };
    const onError = (err: NodeJS.ErrnoException) =>
      fail(err.code === "ECONNREFUSED" ? new HelloError(err.message, true) : err);
    const onClose = () => fail(new HelloError("the connection closed during the hello"));
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.once("connect", () =>
      socket.write(
        `GET ${HELLO_PATH}?nonce=${nonce} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`,
      ),
    );
  });
}

/** Read a response body as text, failing past `max` bytes. */
function readCapped(res: import("node:http").IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        res.destroy(new Error(`the answer is larger than ${max} bytes`));
        return;
      }
      chunks.push(c);
    });
    res.on("error", reject);
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/** Whether a verified socket can still carry a request (not closed or half closed by mcpd). */
function usable(socket: Socket): boolean {
  return !socket.destroyed && socket.readyState === "open";
}

/** A socket that never connects and fails at once, so a request on it writes nothing anywhere. */
function failedSocket(): Socket {
  const closed = new Socket();
  process.nextTick(() => closed.destroy(new Error("the connection to mcpd closed")));
  return closed;
}

/**
 * Admin requests over the one verified socket. A request after that socket closed fails at
 * once instead of opening a new connection.
 */
function pinnedLink(port: number, socket: Socket, token: string, defaultTimeoutMs: number) {
  socket.on("error", () => {}); // reported through the request that uses it
  let handed = false;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = (() => {
    if (handed || !usable(socket)) return failedSocket();
    handed = true;
    return socket;
  }) as Agent["createConnection"];
  const send = (method: string, path: string, timeoutMs: number): Promise<McpdResponse> =>
    new Promise((resolve, reject) => {
      const headers = { authorization: `Bearer ${token}` };
      const req = request({ host: "127.0.0.1", port, method, path, headers, agent }, (res) => {
        readCapped(res, ADMIN_MAX_BYTES).then((text) => {
          clearTimeout(timer);
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode ?? 0, body });
        }, fail);
      });
      const fail = (err: Error) => {
        clearTimeout(timer);
        req.destroy();
        reject(err);
      };
      const timer = setTimeout(() => fail(new McpdTimeoutError(timeoutMs)), timeoutMs);
      req.on("error", fail);
      req.end();
    });
  return {
    request: (method: "GET" | "POST", path: string, ms = defaultTimeoutMs) => send(method, path, ms),
    close() {
      agent.destroy();
      socket.destroy();
    },
  };
}

/** turno's own mcpd command line: `<turno or main.js> mcp daemon run` (`mcpd run` in older releases). */
const MCPD_ARGV = /(?:^|[/\s])(?:turno|main\.js)\s+(?:mcp\s+daemon|mcpd)\s+run\s*$/;

/** Whether `pid` runs turno's mcpd, by its command line. */
async function runsMcpd(pid: number, opts: ConnectOptions): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  let cmd = "";
  try {
    if (platform === "linux")
      cmd = readFileSync(join(opts.procRoot ?? "/proc", String(pid), "cmdline"), "utf8")
        .replace(/\0+$/, "")
        .replaceAll("\0", " ");
    else
      cmd = (
        await run(platform === "darwin" ? MACOS_PS : "ps", ["-o", "command=", "-p", String(pid)], {
          timeout: 2000,
          env: opts.env ?? process.env,
        })
      ).stdout;
  } catch {
    return false;
  }
  return MCPD_ARGV.test(cmd.trim());
}

/**
 * Find out whether this user's mcpd holds `port`, without sending it any credential (see the
 * top of this file). With "ours" the caller owns the returned link and closes it.
 */
export async function connectMcpd(port: number, token: string, opts: ConnectOptions = {}): Promise<McpdVerdict> {
  const env = opts.env ?? process.env;
  const uid = "uid" in opts ? opts.uid : process.getuid?.();
  const owner = await portOwner(port, {
    env,
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.procRoot ? { procRoot: opts.procRoot } : {}),
  });
  if (!owner) return { state: "down" };
  if (uid !== undefined && owner.uid !== uid) return { state: "foreign", owner, otherUser: true };
  try {
    const { socket, pid } = await helloSocket(port, token, opts.timeoutMs ?? HELLO_TIMEOUT_MS);
    const link = pinnedLink(port, socket, token, opts.timeoutMs ?? 2000);
    return { state: "ours", link: { ...(pid !== undefined ? { pid } : {}), owner, ...link } };
  } catch (err) {
    if (err instanceof HelloError && err.refused) return { state: "down" }; // freed since portOwner looked
  }
  if (uid !== undefined && owner.pid !== undefined && (await runsMcpd(owner.pid, opts)))
    return { state: "outdated", owner };
  return { state: "foreign", owner, otherUser: uid === undefined };
}

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * A fetch for MCP sessions with mcpd on `port`: every new connection runs the hello (with
 * `master`) before its first request, so the profile token in the request goes only to a
 * process that proved it is this user's mcpd on that connection. Bodies stream both ways.
 * Requests to any other address are refused.
 */
export function verifiedFetch(
  port: number,
  master: string,
  timeoutMs = HELLO_TIMEOUT_MS,
): { fetch: FetchLike; close(): void } {
  const agent = new Agent({ keepAlive: true });
  agent.createConnection = ((_opts: unknown, done: (err: Error | null, socket?: Socket) => void) => {
    helloSocket(port, master, timeoutMs).then(
      ({ socket }) => {
        if (usable(socket)) done(null, socket);
        else {
          socket.destroy();
          done(new Error("the connection to mcpd closed"));
        }
      },
      (err: Error) => done(err),
    );
    return undefined;
  }) as unknown as Agent["createConnection"];
  const fetch: FetchLike = (url, init = {}) =>
    new Promise((resolve, reject) => {
      const u = new URL(String(url));
      if (u.hostname !== "127.0.0.1" || Number(u.port) !== port) {
        reject(new Error(`${u.origin} is not mcpd on 127.0.0.1:${port}`));
        return;
      }
      const method = init.method ?? "GET";
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: `${u.pathname}${u.search}`,
          headers,
          agent,
          ...(init.signal ? { signal: init.signal } : {}),
        },
        (res) => {
          const h = new Headers();
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) h.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
          const status = res.statusCode ?? 500;
          const empty = method === "HEAD" || [204, 205, 304].includes(status);
          if (empty) res.resume();
          resolve(
            new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
              status,
              statusText: res.statusMessage ?? "",
              headers: h,
            }),
          );
        },
      );
      req.on("error", reject);
      const body = init.body;
      if (body === undefined || body === null) req.end();
      else if (typeof body === "string" || body instanceof Uint8Array) req.end(body);
      else {
        req.destroy();
        reject(new Error("verifiedFetch sends only string or byte bodies"));
      }
    });
  return { fetch, close: () => agent.destroy() };
}

/** Rotating the token is the advice whenever a process that is not mcpd held the port. */
export const ROTATE_HINT = "turno mcp token rotate && turno mcp sync";

/**
 * Why nothing could name a port's owner, and what to do, when that is the case. Callers still
 * send it nothing, but say turno cannot tell who holds the port instead of calling it another
 * user's.
 */
export function unknownHolder(owner: PortOwner): { reason: string; hint: string } | undefined {
  if (owner.unknown === undefined || owner.uid !== undefined) return undefined;
  return {
    reason: owner.unknown,
    hint: "try again; if it keeps happening, check that lsof runs here, or move mcpd: turno config set mcpd.port <port>, then turno mcp sync",
  };
}

/** What to tell the user about a port mcpd does not hold: one line and the command that helps. */
export function holderProblem(
  port: number,
  v: Exclude<McpdVerdict, { state: "ours" } | { state: "down" }>,
): { text: string; hint: string } {
  if (v.state === "outdated")
    return {
      text: `the mcpd on port ${port} (${describeOwner(v.owner)}) cannot prove it holds your gateway token: it is older than this turno or started before the token changed, so turno sends it nothing`,
      hint: "turno mcp daemon restart",
    };
  const unknown = unknownHolder(v.owner);
  if (unknown)
    return {
      text: `turno cannot tell who holds port ${port}: ${unknown.reason}, so turno sends it nothing`,
      hint: unknown.hint,
    };
  if (!v.otherUser)
    return {
      text: `port ${port} is in use by ${describeOwner(v.owner)}, which does not answer as mcpd`,
      hint: "stop that process, or move mcpd: turno config set mcpd.port <port>, then turno mcp sync",
    };
  return {
    text: `port ${port} is held by ${describeOwner(v.owner)}, which is not your mcpd (it runs as another user, or the system cannot say who), so turno sends it nothing. If it held the port while an older turno ran, that turno may have sent it your gateway token: rotate it`,
    hint: ROTATE_HINT,
  };
}
