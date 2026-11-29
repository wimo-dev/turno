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

/**
 * The tools a driven CLI gets: the ones that act on or read the page and its tabs. The server's
 * other tools stay out, because they reach past the browser into the server process and the
 * user's files, outside the CLI's own sandbox: browser_run_code_unsafe runs code in the server,
 * file uploads and drops read any path, the storage state, PDF, video, tracing and recording
 * tools read or write files, and browser_login reads the vault. browser_act, browser_extract and
 * browser_observe are out too: they ask the client for a model (sampling), which the bridge does
 * not relay. `filename` (save a result to a file) is removed from the tools that take it.
 */
const BRIDGE_TOOLS = new Set([
  "browser_navigate",
  "browser_navigate_back",
  "browser_snapshot",
  "browser_read",
  "browser_find",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_select_option",
  "browser_hover",
  "browser_drag",
  "browser_press_key",
  "browser_handle_dialog",
  "browser_wait_for",
  "browser_tabs",
  "browser_resize",
  "browser_close",
  "browser_evaluate",
  "browser_console_messages",
  "browser_network_requests",
  "browser_network_request",
  "browser_take_screenshot",
  "browser_mouse_move_xy",
  "browser_mouse_click_xy",
  "browser_mouse_drag_xy",
  "browser_mouse_down",
  "browser_mouse_up",
  "browser_mouse_wheel",
  "browser_emulate_media",
  "browser_batch",
  "browser_cookie_list",
  "browser_cookie_get",
  "browser_localstorage_list",
  "browser_localstorage_get",
  "browser_sessionstorage_list",
  "browser_sessionstorage_get",
]);

/** A tool as the CLI sees it: without the `filename` argument. */
function exposed(tool) {
  const schema = tool.inputSchema ?? {};
  if (!schema.properties?.filename) return tool;
  const { filename: _, ...properties } = schema.properties;
  const required = (schema.required ?? []).filter((k) => k !== "filename");
  return { ...tool, inputSchema: { ...schema, properties, ...(schema.required ? { required } : {}) } };
}

/** Why the bridge refuses a call, or undefined: a tool it does not show, a file, or a batch step that is either. */
function refusal(name, args) {
  if (!BRIDGE_TOOLS.has(name)) return `Unknown tool: ${name}`;
  if (args?.filename !== undefined) return `${name}: filename is not available in this run`;
  if (name === "browser_batch") {
    for (const [i, a] of (Array.isArray(args?.actions) ? args.actions : []).entries()) {
      const why = a?.tool === "browser_batch" ? "a batch cannot hold a batch" : refusal(a?.tool, a?.arguments);
      if (why) return `browser_batch action ${i + 1}: ${why}`;
    }
  }
  return undefined;
}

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
 * Serves the allowed part of `tools` (BRIDGE_TOOLS) and forwards calls to `agent` on 127.0.0.1,
 * behind a bearer token made for this run; any other call is refused before it reaches the
 * server. `mcpServer()` is the stdio server entry to hand the CLI (command, args, env).
 */
export async function startBridge({ agent, tools: all }) {
  const tools = all.filter((t) => BRIDGE_TOOLS.has(t.name)).map(exposed);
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
        const why = tools.some((t) => t.name === name) ? refusal(name, args) : `Unknown tool: ${name}`;
        if (why) return send(200, { isError: true, content: [{ type: "text", text: why }] });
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
    // The token goes in the server entry's environment, never on a command line.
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
