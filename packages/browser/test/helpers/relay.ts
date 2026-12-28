import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, vi } from "vitest";

interface Notice {
  topic: string;
  message: string;
  actions?: { action: string; method: string; label: string; url: string; body: string; headers?: unknown }[];
}

export async function fakeRelay(status = 200) {
  const publishes: Notice[] = [];
  const authorizations: (string | undefined)[] = [];
  const streams: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    authorizations.push(req.headers.authorization);
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      publishes.push(JSON.parse(body));
      res.writeHead(status).end("{}");
    } else {
      streams.push(res);
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write('{"event":"open"}\n');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    publishes,
    authorizations,
    async answer(message: string, index = 0) {
      await vi.waitFor(() => expect(streams[index]).toBeDefined());
      const stream = streams[index];
      if (!stream?.writableEnded && !stream?.destroyed)
        stream?.write(JSON.stringify({ event: "message", message }) + "\n");
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
