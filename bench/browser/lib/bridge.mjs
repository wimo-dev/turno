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
export const BRIDGE_TOOLS = new Set([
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

/**
 * What a driven CLI may call on a server: the tools it sees (`tools`), the arguments taken out of
 * them because they name a file or reach past the browser (`dropArgs`), and the tool that runs
 * other tools as steps, if the server has one (`batch`: its name, the list argument, and the
 * step's tool and arguments keys), whose every step is checked the same way. This one is
 * turno-browser's; bench:compare gives each server its own (lib/subjects.mjs).
 */
export const TURNO_POLICY = {
  tools: BRIDGE_TOOLS,
  dropArgs: ["filename"],
  batch: { tool: "browser_batch", list: "actions", name: "tool", args: "arguments" },
};

/** A tool as the CLI sees it: without the arguments the policy drops. */
function exposed(tool, policy) {
  const schema = tool.inputSchema ?? {};
  const drop = policy.dropArgs.filter((k) => schema.properties?.[k] !== undefined);
  if (!drop.length) return tool;
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([k]) => !drop.includes(k)));
  const required = (schema.required ?? []).filter((k) => !drop.includes(k));
  return { ...tool, inputSchema: { ...schema, properties, ...(schema.required ? { required } : {}) } };
}

/** Whether any string in a call's arguments opens a local file (`file:` or `view-source:file:`). */
function opensFile(value) {
  if (typeof value === "string") return /^\s*(view-source:\s*)?file:/i.test(value);
  if (value && typeof value === "object") return Object.values(value).some(opensFile);
  return false;
}

/** Why the bridge refuses a call, or undefined: a tool it does not show, a dropped argument, a local file, or a batch step that is either. */
function refusal(name, args, policy = TURNO_POLICY) {
  if (!policy.tools.has(name)) return `Unknown tool: ${name}`;
  if (opensFile(args)) return `${name}: local files are not available in this run`;
  for (const k of policy.dropArgs) if (args?.[k] !== undefined) return `${name}: ${k} is not available in this run`;
  const batch = policy.batch;
  if (batch && name === batch.tool) {
    for (const [i, a] of (Array.isArray(args?.[batch.list]) ? args[batch.list] : []).entries()) {
      const why =
        a?.[batch.name] === batch.tool
          ? "a batch cannot hold a batch"
          : refusal(a?.[batch.name], a?.[batch.args], policy);
      if (why) return `${batch.tool} step ${i + 1}: ${why}`;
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
 * Serves the allowed part of `tools` (the policy's, turno-browser's by default) and forwards
 * calls to `agent` on 127.0.0.1, behind a bearer token made for this run; any other call is
 * refused before it reaches the server. `instructions` are the server's own, passed on as the
 * bridge's, and `serverName` the name it gives itself. `mcpServer()` is the stdio server entry to
 * hand the CLI (command, args, env).
 */
export async function startBridge({
  agent,
  tools: all,
  policy = TURNO_POLICY,
  instructions,
  serverName = "turno-browser",
}) {
  const tools = exposedTools(all, policy);
  const token = randomBytes(24).toString("hex");
  const http = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
    try {
      if (req.method === "GET" && req.url === "/tools") return send(200, { tools, instructions });
      if (req.method === "POST" && req.url === "/call") {
        const { name, arguments: args } = await readJson(req);
        const why = tools.some((t) => t.name === name) ? refusal(name, args, policy) : `Unknown tool: ${name}`;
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
      env: { TURNO_EVAL_BRIDGE_URL: url, TURNO_EVAL_BRIDGE_TOKEN: token, TURNO_EVAL_BRIDGE_NAME: serverName },
    }),
    close: () =>
      new Promise((r) => {
        http.closeAllConnections?.();
        http.close(() => r());
      }),
  };
}

export function exposedTools(tools, policy) {
  return tools.filter((t) => policy.tools.has(t.name)).map((t) => exposed(t, policy));
}
