/**
 * How turno makes sure the process on mcpd's port is this user's mcpd before it sends that
 * process a token. Any local process can listen on the port while mcpd is not running, so
 * the client never sends a credential to find out who is there:
 *
 * 1. It asks the system who owns the listening socket. Another user, or an owner the system
 *    cannot name, is not mcpd, and turno does not connect to it at all.
 * 2. It sends `GET /hello?nonce=<random>` with no credentials. mcpd answers with
 *    HMAC-SHA256(master, "mcpd-hello:" + nonce + ":" + port), which only a holder of the
 *    master token can compute; the client checks it in constant time.
 * 3. Only then do admin requests carry the master token, over the same connection, so they
 *    reach the process that gave the proof and not whoever holds the port a moment later.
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
import { promisify } from "node:util";
import { MACOS_PS, type PeerOptions, type PortOwner, describeOwner, portOwner } from "./peerpid.js";

const run = promisify(execFile);

export const HELLO_PATH = "/hello";
const NONCE = /^[0-9a-f]{64}$/;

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
  timeoutMs?: number;
  /** This user's uid; tests set it. Undefined on systems without uids, where only the proof counts. */
  uid?: number | undefined;
}

type Sender = (
  method: string,
  path: string,
  headers: Record<string, string>,
  timeoutMs: number,
) => Promise<McpdResponse>;

/** HTTP over one socket: a request after that socket closed fails instead of opening a new connection. */
function pinnedConnection(port: number): { send: Sender; close(): void } {
  const socket = connect({ host: "127.0.0.1", port });
  socket.on("error", () => {}); // reported through the request that uses it
  let handed = false;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = (() => {
    if (!handed) {
      handed = true;
      return socket;
    }
    // Never connected, so nothing is written anywhere.
    const closed = new Socket();
    process.nextTick(() => closed.destroy(new Error("the connection to mcpd closed")));
    return closed;
  }) as Agent["createConnection"];
  const send: Sender = (method, path, headers, timeoutMs) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers, agent }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          clearTimeout(timer);
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      });
      const timer = setTimeout(() => req.destroy(new Error(`mcpd did not answer in ${timeoutMs} ms`)), timeoutMs);
      req.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      req.end();
    });
  return {
    send,
    close() {
      agent.destroy();
      socket.destroy();
    },
  };
}

/** Whether `pid` runs `turno mcp daemon run` (or `mcpd run`), by its command line. */
async function runsMcpd(pid: number, opts: ConnectOptions): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  let cmd = "";
  try {
    if (platform === "linux")
      cmd = readFileSync(join(opts.procRoot ?? "/proc", String(pid), "cmdline"), "utf8").replaceAll("\0", " ");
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
  return /\b(mcpd|daemon) run\b/.test(cmd);
}

/**
 * Find out whether this user's mcpd holds `port`, without sending it any credential (see the
 * top of this file). With "ours" the caller owns the returned link and closes it.
 */
export async function connectMcpd(port: number, token: string, opts: ConnectOptions = {}): Promise<McpdVerdict> {
  const env = opts.env ?? process.env;
  const uid = "uid" in opts ? opts.uid : process.getuid?.();
  const timeoutMs = opts.timeoutMs ?? 2000;
  const owner = await portOwner(port, {
    env,
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.procRoot ? { procRoot: opts.procRoot } : {}),
  });
  if (!owner) return { state: "down" };
  if (uid !== undefined && owner.uid !== uid) return { state: "foreign", owner, otherUser: true };

  const conn = pinnedConnection(port);
  const nonce = randomBytes(32).toString("hex");
  try {
    const hello = await conn.send("GET", `${HELLO_PATH}?nonce=${nonce}`, {}, timeoutMs);
    const body = (typeof hello.body === "object" && hello.body !== null ? hello.body : {}) as {
      proof?: unknown;
      pid?: unknown;
    };
    const want = Buffer.from(helloProof(token, nonce, port));
    const got = Buffer.from(typeof body.proof === "string" ? body.proof : "");
    if (hello.status === 200 && want.length === got.length && timingSafeEqual(want, got)) {
      const pid = typeof body.pid === "number" ? body.pid : undefined;
      return {
        state: "ours",
        link: {
          ...(pid !== undefined ? { pid } : {}),
          owner,
          request: (method, path, ms = timeoutMs) => conn.send(method, path, { authorization: `Bearer ${token}` }, ms),
          close: conn.close,
        },
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") {
      conn.close();
      return { state: "down" }; // freed since portOwner looked
    }
  }
  conn.close();
  if (uid !== undefined && owner.pid !== undefined && (await runsMcpd(owner.pid, opts)))
    return { state: "outdated", owner };
  return { state: "foreign", owner, otherUser: uid === undefined };
}

/** Rotating the token is the advice whenever a process that is not mcpd held the port. */
export const ROTATE_HINT = "turno mcp token rotate && turno mcp sync";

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
