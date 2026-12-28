import { once } from "node:events";
import { type RequestListener, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it, onTestFinished } from "vitest";
import { readLiveFile } from "../src/live-client.js";
import { chromeUnavailable, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { sandbox } from "./helpers/sandbox.js";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const reason = chromeUnavailable();

async function site(handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test site did not open a port");
  return address.port;
}

async function start(flags: string[], env: Record<string, string> = {}) {
  const sb = sandbox();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(pkg, "dist/bin/mcp.js"), "--identity", "work", "--headless", ...flags],
    env: { ...sb.env, ...env } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  onTestFinished(async () => {
    await transport.close().catch(() => {});
    await stopSandboxProcesses(sb.home);
    sb.cleanup();
  });
  const client = new Client({ name: "private-network", version: "1" });
  await client.connect(transport);
  const navigate = async (url: string) =>
    (await client.callTool({ name: "browser_navigate", arguments: { url } })).isError ?? false;
  return { navigate, warnings: () => stderr.match(/--block-private refused a connection/g)?.length ?? 0, env: sb.env };
}

it.skipIf(reason !== undefined)(
  "keeps local navigation available by default and with the flag off",
  async () => {
    let requests = 0;
    const port = await site((_req, res) => {
      requests++;
      res.end("<title>local</title>");
    });
    const defaultServer = await start([]);
    expect(await defaultServer.navigate(`http://localhost:${port}/default`)).toBe(false);
    const off = await start(["--block-private=off"], { TURNO_BROWSER_BLOCK_PRIVATE: "on" });
    expect(await off.navigate(`http://localhost:${port}/off`)).toBe(false);
    expect(requests).toBeGreaterThanOrEqual(2);
    expect(defaultServer.warnings() + off.warnings()).toBe(0);
    console.log("default and explicit off: both localhost navigations reached the destination");
  },
  90_000,
);

it.skipIf(reason !== undefined)(
  "refuses local navigation, subresources and redirect targets while honoring exact loopback exceptions",
  async () => {
    let blockedRequests = 0;
    const blocked = await site((_req, res) => {
      blockedRequests++;
      res.end("private");
    });
    const allowed = await site((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: `http://localhost:${blocked}/redirected` }).end();
      } else {
        res.setHeader("Content-Type", "text/html");
        res.end(`<title>allowed</title><img src="http://localhost:${blocked}/image">`);
      }
    });
    const server = await start(["--allow-local", `localhost:${allowed}`, "--live"], {
      TURNO_BROWSER_BLOCK_PRIVATE: "on",
    });
    expect(await server.navigate(`http://localhost:${allowed}/`)).toBe(false);
    expect(await waitFor(() => server.warnings() === 1, 3_000), "the image was refused by the proxy").toBe(true);
    expect(await server.navigate(`http://localhost:${blocked}/direct`)).toBe(true);
    expect(await server.navigate(`http://localhost:${allowed}/redirect`)).toBe(true);
    const live = readLiveFile("work", server.env);
    expect(live?.port).toBeGreaterThan(0);
    expect(await server.navigate(`http://127.0.0.1:${live?.port}/`)).toBe(false);
    expect(blockedRequests).toBe(0);
    expect(server.warnings()).toBe(1);
    console.log("guard on: 0 destination requests, 1 warning, both loopback exceptions reachable");
  },
  90_000,
);
