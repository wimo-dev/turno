// The bridge between a coding agent CLI and the eval's own turno-browser server. The CLI starts
// its MCP servers itself, so it cannot reach the server a run already started (and warmed up).
// Instead it is given `bridge-server.mjs`, a stdio MCP server that shows the run's tool list and
// forwards every call over loopback HTTP to this process, where `agent.call` makes the call and
// records it like a scripted step. Success, steps, wrong-element actions and timings then come
// from the same Agent as in scripted runs.

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "bridge-server.mjs");

/** Reads a request body as JSON, up to 8 MiB. */
function readJson(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error("request too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/**
 * Serves `tools` and forwards calls to `agent` on 127.0.0.1, behind a bearer token made for this
 * run. `mcpServer()` is the stdio server entry to hand the CLI (command, args, env).
 */
export async function startBridge({ agent, tools }) {
  const token = randomBytes(24).toString("hex");
  const http = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
    try {
      if (req.method === "GET" && req.url === "/tools") return send(200, { tools });
      if (req.method === "POST" && req.url === "/call") {
        const { name, arguments: args } = await readJson(req);
        if (!tools.some((t) => t.name === name)) {
          return send(200, { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] });
        }
        const r = await agent.call(name, args ?? {});
        return send(200, { isError: r.error, content: r.content });
      }
      send(404, { error: "not found" });
    } catch (err) {
      send(500, { error: String(err?.message ?? err) });
    }
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${http.address().port}`;
  return {
    url,
    mcpServer: () => ({
      command: process.execPath,
      args: [SERVER],
      env: { TURNO_EVAL_BRIDGE_URL: url, TURNO_EVAL_BRIDGE_TOKEN: token },
    }),
    close: () =>
      new Promise((r) => {
        http.closeAllConnections?.();
        http.close(() => r());
      }),
  };
}
