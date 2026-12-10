import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { type BackgroundSession, openBackgroundSession } from "./client.js";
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
 * at the agent's first request under the agent's client name. The session ends when the bridge's
 * stdin closes or the process exits (the server watches the bridge's pid as the session's owner);
 * the background server and its Chrome keep running until their idle timeout.
 */

/** How long one relayed call may take; progress from the background server restarts it. */
const CALL_TIMEOUT_MS = 10 * 60_000;

export interface ConnectFlags {
  /** The identity, when `--connect <id>` was given. */
  connect?: string;
}

/**
 * Reads `--connect <id>` from the arguments. It takes no other flag: the background server runs
 * with its own, so a flag here would be silently ignored.
 */
export function extractConnect(argv: readonly string[]): ConnectFlags {
  const at = argv.findIndex((a) => a === "--connect" || a.startsWith("--connect="));
  if (at < 0) return {};
  const arg = argv[at]!;
  const id = arg.startsWith("--connect=") ? arg.slice("--connect=".length) : argv[at + 1];
  if (id === undefined || id === "" || id.startsWith("-"))
    throw new Error("--connect needs an identity id: --connect <id>");
  assertIdentityId(id);
  const rest = argv.filter((_, i) => i !== at && (arg.startsWith("--connect=") || i !== at + 1));
  if (rest.length)
    throw new Error(
      `--connect takes no other flag: the background server runs with its own (${rest.join(" ")}). ` +
        `Start it ahead with them: turno-browser background start ${id} <flags>`,
    );
  return { connect: id };
}

/** Serves the bridge on stdio until stdin closes. */
export async function runConnect(id: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
  let opening: Promise<BackgroundSession> | undefined;
  const session = (): Promise<BackgroundSession> => {
    opening ??= openBackgroundSession(id, {
      env,
      owner: process.pid,
      clientName: server.getClientVersion()?.name ?? "turno-browser-connect",
    });
    // A failed open is retried on the next request, and its error reaches the agent.
    opening.catch(() => {
      opening = undefined;
    });
    return opening;
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await (await session()).listTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    let s: BackgroundSession;
    try {
      s = await session();
    } catch (err) {
      return {
        isError: true,
        content: [
          { type: "text", text: `The background server of ${id} cannot be reached: ${(err as Error).message}` },
        ],
      };
    }
    return await s.callTool(request.params.name, request.params.arguments ?? {}, {
      timeoutMs: CALL_TIMEOUT_MS,
      signal: extra.signal,
    });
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
