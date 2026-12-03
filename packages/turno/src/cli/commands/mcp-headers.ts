/**
 * `turno mcp headers <profile>`: what an agent config runs to get its gateway headers. Claude
 * Code (`headersHelper`) and Codex (`http_headers_helper`) run it before they connect to a
 * gateway server, and the launchers of Copilot CLI and Cursor CLI run it with `--token` before
 * they export TURNO_MCPD_TOKEN. It prints the profile's token only after it has checked that
 * the process on the gateway port is this user's mcpd (mcpd/hello.ts: the owner's uid, then the
 * credential-free hello). Otherwise it prints nothing on stdout, says why on stderr and exits
 * 5, so the agent gets no token to send to whatever holds the port.
 *
 * It runs on every agent connection, so it loads only what the check needs.
 */
import { gatewayUrl } from "../../agents/adapter.js";
import { isValidProfileName } from "../../core/config.js";
import type { ConnectOptions } from "../../mcpd/hello.js";
import { type FlagSpec, bool, parseFlags, str } from "../args.js";
import { Exit } from "../exit.js";
import { CliError, type Io, fail } from "../io.js";

export const HEADERS_FLAGS: FlagSpec = { port: { type: "string" }, token: { type: "boolean" } };

/** A base64url folder or a pid, as the launchers set them; anything else is left out. */
const CWD_B64 = /^[A-Za-z0-9_-]+$/;
const PID = /^[1-9][0-9]*$/;

export type GatewayHeaders =
  | { ok: true; token: string; headers: Record<string, string> }
  | { ok: false; reason: string };

/**
 * The headers a session of `profile` sends to the gateway, once the process on `port` (default:
 * the one mcpd uses) has proved it is this user's mcpd. The session pid and folder come from the
 * launcher's environment when it is there; Codex runs helpers with a minimal environment, so
 * its entries keep sending those two from its own environment (`env_http_headers`).
 */
export async function gatewayHeaders(
  profile: string,
  env: NodeJS.ProcessEnv,
  opts: ConnectOptions & { port?: number; platform?: NodeJS.Platform } = {},
): Promise<GatewayHeaders> {
  if (!isValidProfileName(profile)) return { ok: false, reason: `'${profile}' is not a profile name` };
  if (env.TURNO_SAFE === "1" || env.TURNO_SAFE === "true")
    return { ok: false, reason: "safe mode (TURNO_SAFE) leaves the gateway out" };
  const { mcpdPort, readToken } = await import("../../mcpd/state.js");
  const port = opts.port ?? mcpdPort(env);
  // Claude Code names the server it asks for; a helper copied into another entry gets nothing.
  const asked = env.CLAUDE_CODE_MCP_SERVER_URL;
  if (asked && !isGatewayUrl(asked, port))
    return { ok: false, reason: `${asked} is not a server of mcpd on 127.0.0.1:${port}` };
  const master = readToken(env, () => {});
  if (!master) return { ok: false, reason: "there is no gateway token yet (run: turno mcp sync)" };
  const { connectMcpd, holderProblem } = await import("../../mcpd/hello.js");
  const { port: _port, platform, ...rest } = opts;
  // Agents stop a helper after 10 seconds: a holder that never answers the hello must not use
  // them all (the hello's own deadline is 10 s), or the agent shows a timeout instead of the reason.
  const connect = { timeoutMs: HELLO_MS, ...rest };
  let v = await connectMcpd(port, master, { env, ...connect });
  // Right after login, or while the service restarts mcpd, nothing may listen yet: with the
  // service installed, wait for it a little (agents give a helper 10 seconds).
  if (v.state === "down" && (await serviceInstalled(env, platform))) {
    for (const until = Date.now() + WAIT_MS; v.state === "down" && Date.now() < until; ) {
      await new Promise((r) => setTimeout(r, 250));
      v = await connectMcpd(port, master, { env, ...connect });
    }
  }
  if (v.state === "down") return { ok: false, reason: `mcpd is not running on port ${port} (turno mcp daemon start)` };
  if (v.state !== "ours") {
    const p = holderProblem(port, v);
    return { ok: false, reason: `${p.text} (${p.hint})` };
  }
  v.link.close();
  const { profileToken } = await import("../../mcpd/tokens.js");
  const token = profileToken(master, profile);
  return {
    ok: true,
    token,
    headers: { Authorization: `Bearer ${token}`, "X-Turno-Profile": profile, ...sessionHeaders(env) },
  };
}

/** How long a helper waits for an installed mcpd service that is not listening yet. */
const WAIT_MS = 2500;
/** How long a helper waits for the hello: with WAIT_MS, well inside the agents' 10 seconds. */
const HELLO_MS = 5000;

async function serviceInstalled(env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<boolean> {
  try {
    return Boolean(await (await import("../../mcpd/service.js")).installedBackend(env, platform));
  } catch {
    return false;
  }
}

/** The session PID and folder headers from the launcher's environment, when they are there. */
export function sessionHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const pid = env.TURNO_SESSION_PID;
  if (pid && PID.test(pid)) out["X-Turno-Pid"] = pid;
  const cwd = env.TURNO_SESSION_CWD_B64;
  if (cwd && CWD_B64.test(cwd)) out["X-Turno-Cwd-B64"] = cwd;
  return out;
}

/** Whether `url` is a gateway server URL on `port` (agents/adapter.ts gatewayUrl). */
function isGatewayUrl(url: string, port: number): boolean {
  try {
    const u = new URL(url);
    const name = /^\/mcp\/([^/]+)\/?$/.exec(u.pathname)?.[1];
    return name !== undefined && gatewayUrl(decodeURIComponent(name), port) === `${u.origin}/mcp/${name}${u.search}`;
  } catch {
    return false;
  }
}

export async function headers(args: string[], io: Io): Promise<number> {
  const p = parseFlags(args, HEADERS_FLAGS, 1);
  const profile = p.positionals[0];
  if (!profile) return fail("usage: turno mcp headers <profile> [--port <n>] [--token]");
  const portText = str(p, "port");
  const port = portText === undefined ? undefined : Number(portText);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536))
    return fail(`--port ${portText}: give a port number`);
  const r = await gatewayHeaders(profile, io.env, port === undefined ? {} : { port });
  if (!r.ok) {
    const server = io.env.CLAUDE_CODE_MCP_SERVER_NAME;
    throw new CliError(
      `${r.reason}; ${server ? `${server} gets` : "this session gets"} no gateway token`,
      Exit.gatewayDown,
    );
  }
  io.out(bool(p, "token") ? r.token : JSON.stringify(r.headers));
  return 0;
}
