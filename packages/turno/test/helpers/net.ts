import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:net";
import { HELLO_PATH, helloProof } from "../../src/mcpd/hello.js";

/** A port nothing listens on: the system picks a free one, then it is released. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Runs `use` with a free port, and again with another one when something else took that port
 * between `freePort` and the listen in `use` (EADDRINUSE). Any other failure is the test's.
 */
export async function withFreePort<T>(use: (port: number) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    try {
      return await use(port);
    } catch (err) {
      if (attempt >= attempts || !/EADDRINUSE/.test(String((err as Error)?.message ?? err))) throw err;
    }
  }
}

/**
 * A fake mcpd's request handler that also answers the credential-free hello the CLI sends
 * before any token (src/mcpd/hello.ts), with the proof `token` gives.
 */
export function withHello(
  token: string,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== HELLO_PATH) return handler(req, res);
    const proof = helloProof(token, url.searchParams.get("nonce") ?? "", req.socket.localPort ?? 0);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ pid: process.pid, proof }));
  };
}
