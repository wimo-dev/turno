import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { splitArgs } from "./arg-separator.js";
import { type BackgroundSession, backgroundStatus, openBackgroundSession } from "./client.js";
import { SERVER_INFO } from "./host.js";
import { assertIdentityId } from "./ids.js";

/**
 * `turno-browser-mcp --connect <id>`: a stdio MCP server that relays every call to the identity's
 * background server (`background.ts`), and starts that server when none runs. An agent that
 * speaks only stdio then works in the same browser `turno-browser do` and other agents use, and
 * the browser outlives the agent: its session cookies survive between agent runs, which a stdio
 * server of the identity (one Chrome per process) cannot give.
 *
 * Each bridge is one session on the background server, with the identity's sharing rules, opened
 * at the agent's first request under the agent's client name. When that server exits (its idle
 * timeout, or a stop), the next request opens a new session, starting a new server; the tabs of
 * the old session are gone with it. The session ends when the bridge's
 * stdin closes or the process exits (the server watches the bridge's pid as the session's owner);
 * the background server and its Chrome keep running until their idle timeout.
 */

/** How long one relayed call may take; progress from the background server restarts it. */
const CALL_TIMEOUT_MS = 10 * 60_000;

export interface ConnectFlags {
  /** The identity, when `--connect <id>` was given. */
  connect?: string;
  /** Flags for a background server the bridge starts (`--headless`, `--background-idle <d>`). */
  serverArgs?: string[];
  rest: string[];
}

/** The flags a bridge passes to a background server it starts; the one a running server has win. */
const SERVER_FLAGS = new Set(["--headless", "--background-idle"]);
const SERVER_FLAGS_WITH_VALUE = new Set(["--background-idle"]);

/**
 * Reads `--connect <id>` from the arguments, and the flags for a background server the bridge
 * starts: `--headless` and `--background-idle <duration>`. Any other flag is an error: a bridge
 * runs no browser of its own, so it would have nothing to apply it to.
 */
export function extractConnect(rawArgs: readonly string[]): ConnectFlags {
  const [argv, suffix] = splitArgs(rawArgs);
  const at = argv.findIndex((a) => a === "--connect" || a.startsWith("--connect="));
  if (at < 0) return { rest: [...argv, ...suffix] };
  const arg = argv[at]!;
  const id = arg.startsWith("--connect=") ? arg.slice("--connect=".length) : argv[at + 1];
  if (id === undefined || id === "" || id.startsWith("-"))
    throw new Error("--connect needs an identity id: --connect <id>");
  assertIdentityId(id);
  const rest = argv.filter((_, i) => i !== at && (arg.startsWith("--connect=") || i !== at + 1));
  const serverArgs: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    const name = flag.split("=")[0]!;
    if (!SERVER_FLAGS.has(name))
      throw new Error(
        `--connect takes only --headless and --background-idle <duration>, for a background server ` +
          `it starts; not ${flag}. Other flags go to the server: turno-browser background start ${id} <flags>`,
      );
    serverArgs.push(flag);
    if (SERVER_FLAGS_WITH_VALUE.has(flag)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("-")) throw new Error(`${flag} needs a duration`);
      serverArgs.push(value);
      i++;
    }
  }
  return { connect: id, ...(serverArgs.length ? { serverArgs } : {}), rest: suffix };
}

/** Serves the bridge on stdio until stdin closes. */
export async function runConnect(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
  serverArgs: readonly string[] = [],
): Promise<void> {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
  let opening: Promise<BackgroundSession> | undefined;
  const session = (): Promise<BackgroundSession> => {
    opening ??= openBackgroundSession(id, {
      env,
      owner: process.pid,
      clientName: server.getClientVersion()?.name ?? "turno-browser-connect",
      start: { args: [...serverArgs] },
    });
    // A failed open is retried on the next request, and its error reaches the agent.
    opening.catch(() => {
      opening = undefined;
    });
    return opening;
  };
  /** True while the server the session was opened on still runs (it exits after its idle timeout). */
  const serving = (s: BackgroundSession) => backgroundStatus(id, { env })?.pid === s.state.pid;
  /**
   * Runs `fn` on the session, on a new one (starting a server) when the server it was opened on
   * is gone: before the call, or when the call failed because it went away meanwhile. An error
   * while that server still runs is the call's own, and is thrown.
   */
  const withSession = async <T>(fn: (s: BackgroundSession) => Promise<T>): Promise<T> => {
    let s = await session();
    if (!serving(s)) {
      opening = undefined;
      s = await session();
    }
    try {
      return await fn(s);
    } catch (err) {
      if (serving(s)) throw err;
      opening = undefined;
      return await fn(await session());
    }
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await withSession((s) => s.listTools()) }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    try {
      return await withSession((s) =>
        s.callTool(request.params.name, request.params.arguments ?? {}, {
          timeoutMs: CALL_TIMEOUT_MS,
          signal: extra.signal,
        }),
      );
    } catch (err) {
      return {
        isError: true,
        content: [
          { type: "text", text: `The background server of ${id} cannot be reached: ${(err as Error).message}` },
        ],
      };
    }
  });

  let ending: Promise<void> | undefined;
  const end = () => {
    ending ??= (async () => {
      const open = opening ? await opening.catch(() => undefined) : undefined;
      await open?.end();
      await server.close().catch(() => {});
    })();
    return ending;
  };
  const closed = new Promise<void>((resolve) => {
    process.stdin.once("close", () => void end().then(resolve));
    process.stdin.once("end", () => void end().then(resolve));
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => void end().then(() => process.exit(0)));
  await server.connect(new StdioServerTransport());
  await closed;
}
