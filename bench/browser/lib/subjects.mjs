// The browser MCP servers bench:compare measures, and how it starts and reads each one. Every
// server runs on its own throwaway HOME and browser profile under the system temp folder,
// headless, on the installed Google Chrome, and is torn down after each run; none may attach to
// a browser that is already open. The model reaches it only through the bridge (lib/bridge.mjs),
// which shows the tools in the server's policy below and refuses everything else: tools that run
// code in the server process, read or write files on disk, or switch to a real browser profile.
//
// The third-party servers are pinned in bench/browser/compare/package.json and its lockfile and
// installed outside the repository (`pnpm bench:compare --install`), never with npx.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BRIDGE_TOOLS, TURNO_POLICY } from "./bridge.mjs";
import {
  Agent,
  DEFAULT_BIN,
  PLAYWRIGHT_ADAPTER,
  buildVersions,
  killHomeProcesses,
  onInterrupt,
  ps,
  runProcesses,
  startServer,
} from "./server.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const require = createRequire(join(ROOT, "packages/browser/package.json"));
const sdk = (p) => import(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${p}`)).href);

/** The pinned package list and lockfile of the third-party servers. */
const PINS_DIR = join(ROOT, "bench/browser/compare");
/** Where `--install` puts them by default: outside the repository, so pnpm never sees the workspace. */
export const DEFAULT_SUBJECTS_DIR = join(tmpdir(), "turno-bench-compare-subjects");

/** The browser every server drives. */
const CHROME =
  process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : process.platform === "win32"
      ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
      : "/usr/bin/google-chrome";

/** The viewport asked of every server that takes one. */
const VIEWPORT = { width: 1280, height: 720 };

const unquote = (s) => (s ?? "").replace(/\\(.)/g, "$1");

/** Refs in `- role "name" ... ref=e3]` lines (agent-browser puts other attributes in the same brackets). */
function agentBrowserRefs(text) {
  const out = new Map();
  for (const m of text.matchAll(/^[ \t]*- ([A-Za-z]+)(?: "((?:[^"\\\n]|\\.)*)")?[^\n]*?\bref=(e\d+)\]/gm))
    out.set(m[3], { role: m[1], name: unquote(m[2]) });
  return out;
}

/** Refs in `uid=1_7 link "Learn more"` lines (Chrome DevTools MCP). */
function devtoolsRefs(text) {
  const out = new Map();
  for (const m of text.matchAll(/^[ \t]*uid=(\S+) ([A-Za-z]+)(?: "((?:[^"\\\n]|\\.)*)")?/gm))
    out.set(m[1], { role: m[2], name: unquote(m[3]) });
  return out;
}

/** Refs in `[e5] button#id "Save"` lines (Public Browser). */
function publicBrowserRefs(text) {
  const out = new Map();
  for (const m of text.matchAll(/^[ \t]*\[(e\d+)\] ([A-Za-z]+)(?:#[^\s"]+)?(?: "((?:[^"\\\n]|\\.)*)")?/gm))
    out.set(m[1], { role: m[2], name: unquote(m[3]) });
  return out;
}

/** An adapter from a table of action tools: tool -> [kind, ref argument, list argument?]. */
function actionAdapter(refsOf, table, refOf = (v) => v) {
  return {
    refsOf,
    action(tool, args) {
      const row = table[tool];
      if (!row) return undefined;
      const [kind, key, list] = row;
      const targets = list ? (Array.isArray(args[list]) ? args[list] : []) : [args];
      // A click by its text names the element; a type call's `text` is what it types.
      return {
        kind,
        refs: targets.map((t) => ({ ref: refOf(t?.[key]), name: kind === "browser_click" ? t?.text : undefined })),
      };
    },
  };
}

/**
 * The subjects. `policy` is what the bridge shows the model (the rest of the server's tools are
 * listed in `excluded` with the reason); `navigate` and `evaluate` give the tool call that opens
 * a page and the one that runs a function in it, which the suite uses only before and after a
 * run (launching the browser and measuring its viewport), never counted.
 */
export const ALL_SUBJECTS = [
  {
    id: "turno-browser",
    package: "turno-browser",
    adapter: PLAYWRIGHT_ADAPTER,
    policy: TURNO_POLICY,
    excluded:
      "the eval bridge's list: browser_run_code_unsafe (code in the server); file upload and drop, storage state, PDF, video, tracing, recording and flows (files); cookie, local and session storage writes, routes and network state (change the profile or the network); browser_login (the vault); browser_request_human and browser_resume (wait for a person); highlight and annotate (for a person watching); browser_act/extract/observe (need the client's model); `filename` removed; run_code and login also off in the identity's policy",
    navigate: (url) => ["browser_navigate", { url }],
    evaluate: (fn) => ["browser_evaluate", { function: fn }],
  },
  {
    // Not in the default list: the same build with the last-click guard off, which by default
    // hands a click that places an order to the person (the `slow` task's "Confirm order").
    id: "turno-browser-last-click-off",
    package: "turno-browser",
    variant: true,
    identity: { lastClick: false },
    adapter: PLAYWRIGHT_ADAPTER,
    policy: TURNO_POLICY,
    excluded: "as turno-browser",
    navigate: (url) => ["browser_navigate", { url }],
    evaluate: (fn) => ["browser_evaluate", { function: fn }],
  },
  {
    id: "playwright-mcp",
    package: "@playwright/mcp",
    bin: "playwright-mcp",
    args: () => [
      "--headless",
      "--isolated",
      "--browser",
      "chrome",
      "--executable-path",
      CHROME,
      "--viewport-size",
      `${VIEWPORT.width}x${VIEWPORT.height}`,
    ],
    adapter: PLAYWRIGHT_ADAPTER,
    // turno-browser's list without its batch tool; the bridge shows only the ones this server has.
    policy: {
      tools: new Set([...BRIDGE_TOOLS].filter((t) => t !== "browser_batch")),
      dropArgs: ["filename"],
    },
    excluded:
      "browser_run_code_unsafe (code in the server), browser_file_upload and browser_drop (files); `filename` removed",
    navigate: (url) => ["browser_navigate", { url }],
    evaluate: (fn) => ["browser_evaluate", { function: fn }],
  },
  {
    id: "chrome-devtools-mcp",
    package: "chrome-devtools-mcp",
    bin: "chrome-devtools-mcp",
    args: () => [
      "--headless",
      "--isolated",
      "--executablePath",
      CHROME,
      "--viewport",
      `${VIEWPORT.width}x${VIEWPORT.height}`,
      "--no-usage-statistics",
      "--no-performance-crux",
    ],
    env: { CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1" },
    adapter: actionAdapter(devtoolsRefs, {
      click: ["browser_click", "uid"],
      fill: ["browser_type", "uid"],
      fill_form: ["browser_fill_form", "uid", "elements"],
    }),
    policy: {
      tools: new Set([
        "click",
        "close_page",
        "drag",
        "emulate",
        "evaluate_script",
        "fill",
        "fill_form",
        "get_console_message",
        "get_css_styles",
        "get_network_request",
        "handle_dialog",
        "hover",
        "list_console_messages",
        "list_network_requests",
        "list_pages",
        "navigate_page",
        "new_page",
        "performance_analyze_insight",
        "performance_start_trace",
        "performance_stop_trace",
        "press_key",
        "resize_page",
        "select_page",
        "set_logpoints",
        "take_screenshot",
        "take_snapshot",
        "type_text",
        "wait_for",
      ]),
      dropArgs: ["filePath", "sourcePath", "requestFilePath", "responseFilePath", "outputDirPath"],
    },
    excluded:
      "upload_file, take_heapsnapshot, screencast_start/stop, lighthouse_audit (files); `filePath`, `sourcePath`, `requestFilePath`, `responseFilePath` removed; usage statistics and CrUX lookups off",
    // Page-scoped tools need a page id; the suite reads the selected one first.
    async pageId(call) {
      const text = await call("list_pages", {});
      return Number(/^(\d+): .*\[selected\]/m.exec(text)?.[1] ?? 1);
    },
    navigate: (url, pageId) => ["navigate_page", { pageId, url }],
    evaluate: (fn, pageId) => ["evaluate_script", { pageId, function: fn }],
  },
  {
    id: "agent-browser",
    package: "agent-browser",
    bin: "agent-browser",
    // core is the server's default profile; tabs adds tabs, frames and dialogs, which the fixture tasks need.
    args: () => ["mcp", "--tools", "core,tabs"],
    env: { AGENT_BROWSER_EXECUTABLE_PATH: CHROME },
    adapter: actionAdapter(
      agentBrowserRefs,
      {
        agent_browser_click: ["browser_click", "selector"],
        agent_browser_check: ["browser_click", "selector"],
        agent_browser_uncheck: ["browser_click", "selector"],
        agent_browser_fill: ["browser_type", "selector"],
        agent_browser_type: ["browser_type", "selector"],
        agent_browser_select: ["browser_select_option", "selector"],
      },
      (v) => String(v ?? "").replace(/^@/, ""),
    ),
    policy: {
      tools: new Set([
        "agent_browser_open",
        "agent_browser_read",
        "agent_browser_snapshot",
        "agent_browser_click",
        "agent_browser_fill",
        "agent_browser_type",
        "agent_browser_press",
        "agent_browser_check",
        "agent_browser_uncheck",
        "agent_browser_select",
        "agent_browser_scroll",
        "agent_browser_wait_ms",
        "agent_browser_wait_for_selector",
        "agent_browser_wait_for_text",
        "agent_browser_wait_for_load",
        "agent_browser_screenshot",
        "agent_browser_get_text",
        "agent_browser_get_url",
        "agent_browser_get_title",
        "agent_browser_eval",
        "agent_browser_close",
        "agent_browser_back",
        "agent_browser_forward",
        "agent_browser_reload",
        "agent_browser_tab_new",
        "agent_browser_tab_list",
        "agent_browser_tab_switch",
        "agent_browser_tab_close",
        "agent_browser_tab_keep",
        "agent_browser_window_new",
        "agent_browser_frame_switch",
        "agent_browser_frame_main",
        "agent_browser_dialog_status",
        "agent_browser_dialog_accept",
        "agent_browser_dialog_dismiss",
        "agent_browser_tools_profiles",
      ]),
      // extraArgs passes CLI flags (a real Chrome profile among them); the others name files or a headed window.
      // `session` would start another browser beside the one the run opened.
      dropArgs: ["extraArgs", "headed", "restore", "capture", "path", "screenshotDir", "session"],
    },
    excluded:
      "agent_browser_flow_list/run/steps/save (saved flows on disk); `extraArgs` (any CLI flag, a real Chrome profile among them), `headed`, `restore`, `capture`, `path`, `screenshotDir` removed, and `session` (another browser beside the run's)",
    navigate: (url) => ["agent_browser_open", { url }],
    evaluate: (fn) => ["agent_browser_eval", { script: `(${fn})()` }],
    // The CLI keeps a daemon per session after the MCP server exits; close every session of this HOME.
    stop(env, bin) {
      try {
        execFileSync(bin, ["close", "--all"], { env, stdio: "ignore", timeout: 15_000 });
      } catch {
        /* nothing running */
      }
    },
  },
  {
    id: "public-browser",
    package: "public-browser",
    bin: "public-browser",
    args: ({ home, port }) => ["--headless", "--port", String(port), "--user-data-dir", join(home, "chrome-profile")],
    // Public Browser has no option for extra Chrome switches and starts Chrome without the mock
    // keychain the other four pass. Under the throwaway HOME that Chrome then waits on the
    // Keychain and never loads an http page (about:blank works). It gets the same Chrome through a
    // two-line wrapper that adds the two switches every other subject already uses.
    env: ({ home }) => ({ CHROME_PATH: quietChrome(home) }),
    adapter: actionAdapter(publicBrowserRefs, {
      click: ["browser_click", "ref"],
      type: ["browser_type", "ref"],
      fill_form: ["browser_fill_form", "ref", "fields"],
    }),
    policy: {
      tools: new Set([
        "virtual_desk",
        "view_page",
        "click",
        "type",
        "fill_form",
        "press_key",
        "scroll",
        "drag",
        "navigate",
        "switch_tab",
        "tab_status",
        "wait_for",
        "observe",
        "capture_image",
        "dom_snapshot",
        "handle_dialog",
        "console_logs",
        "network_monitor",
        "run_plan",
        "batch_evaluate",
        "evaluate",
      ]),
      dropArgs: [],
      batch: { tool: "run_plan", list: "steps", name: "tool", args: "params" },
    },
    excluded:
      "file_upload, set_page_data, download (files), configure_session (switches to a real Chrome profile); every run_plan step is checked against the same list",
    // Its navigate refuses to run before virtual_desk has been called once in the session.
    async prepare(call) {
      await call("virtual_desk", {});
    },
    navigate: (url) => ["navigate", { url }],
    evaluate: (fn) => ["evaluate", { expression: `(${fn})()`, await_promise: true }],
  },
];

/** The subjects a comparison runs unless `--subjects` names others. */
export const SUBJECTS = ALL_SUBJECTS.filter((s) => !s.variant);

/** The subject with this id; throws on an unknown one. */
export function subjectById(id) {
  const s = ALL_SUBJECTS.find((x) => x.id === id);
  if (!s) throw new Error(`unknown subject "${id}" (subjects: ${ALL_SUBJECTS.map((x) => x.id).join(", ")})`);
  return s;
}

/** The pinned version of a third-party subject, from the pins file. */
export function pinnedVersion(subject) {
  const pkg = JSON.parse(readFileSync(join(PINS_DIR, "package.json"), "utf8"));
  return pkg.dependencies[subject.package];
}

/** The installed version of a subject, or undefined when it is not installed in `dir`. */
export function installedVersion(subject, dir) {
  if (subject.package === "turno-browser") return buildVersions(DEFAULT_BIN).turnoBrowser;
  try {
    return JSON.parse(readFileSync(join(dir, "node_modules", subject.package, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

/** Installs the pinned servers into `dir` from the committed lockfile, without install scripts. */
export function installSubjects(dir) {
  const outside = (p) => p === ".." || p.startsWith(`..${sep}`);
  if (!outside(relative(realpathSync(ROOT), resolve(dir)))) throw new Error("Install subjects outside the repository");
  mkdirSync(dir, { recursive: true });
  const path = relative(realpathSync(ROOT), realpathSync(dir));
  if (path !== ".." && !path.startsWith(`..${sep}`)) throw new Error("Install subjects outside the repository");
  for (const f of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
    execFileSync("cp", [join(PINS_DIR, f), join(dir, f)]);
  }
  execFileSync("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--reporter", "append-only"], {
    cwd: dir,
    stdio: "inherit",
  });
}

/** A free TCP port on 127.0.0.1 (for a server that takes the CDP port of its own Chrome). */
async function freePort() {
  const { createServer } = await import("node:net");
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolvePort(port));
    });
  });
}

/**
 * Starts a subject for one run. Returns `{ client, pid, home, agent(), call(tool, args), stop() }`:
 * `agent()` records the model's calls, `call` is the suite's own (uncounted) call, which throws on
 * a tool error.
 */
/** A launcher for the installed Chrome that adds the mock keychain switches, written into `home`. */
function quietChrome(home) {
  const path = join(home, "chrome-quiet");
  writeFileSync(path, `#!/bin/sh\nexec "${CHROME}" --use-mock-keychain --password-store=basic "$@"\n`, { mode: 0o755 });
  return path;
}

export async function startSubject(subject, { dir, identity }) {
  if (subject.package === "turno-browser") {
    const policy = { disabled: ["run_code", "login"] };
    const server = await startServer(
      {
        name: "default",
        identity: { ...subject.identity, ...identity, policy },
        args: ["--viewport-size", `${VIEWPORT.width}x${VIEWPORT.height}`],
      },
      { headed: false },
    );
    return wrap(server.client, server.pid, server.home, () => server.stop(), subject);
  }
  const bin = join(dir, "node_modules", ".bin", subject.bin);
  if (!existsSync(bin))
    throw new Error(`${subject.package} is not installed in ${dir}; run pnpm bench:compare --install`);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "turno-compare-")));
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  // Only PATH from this environment: the server sees a throwaway HOME and temp folder, so its
  // profile, caches, daemons and Chrome's user data all live under `home` and go with it.
  const extra = typeof subject.env === "function" ? subject.env({ home }) : (subject.env ?? {});
  const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmp, ...extra };
  const { Client } = await sdk("client/index.js");
  const { StdioClientTransport } = await sdk("client/stdio.js");
  const transport = new StdioClientTransport({
    command: bin,
    args: subject.args({ home, port: await freePort() }),
    env,
    cwd: home,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (d) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  const client = new Client({ name: "turno-bench-compare", version: "0.0.0" });
  const forget = onInterrupt(cleanup);
  async function cleanup() {
    forget();
    subject.stop?.(env, bin);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && runProcesses(await ps(), -1, home).length)
      await new Promise((r) => setTimeout(r, 100));
    await killHomeProcesses(home);
    rmSync(home, { recursive: true, force: true });
  }
  try {
    await client.connect(transport);
  } catch (err) {
    await cleanup();
    throw new Error(`${subject.id} did not start: ${stderr.trim().split("\n").slice(-3).join(" ") || err.message}`);
  }
  return wrap(
    client,
    transport.pid,
    home,
    async () => {
      await client.close().catch(() => undefined);
      await cleanup();
    },
    subject,
  );
}

const textOf = (res) => (res?.content ?? []).map((c) => c.text ?? "").join("\n");

function wrap(client, pid, home, stop, subject) {
  let stopped = false;
  const call = async (tool, args) => {
    const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 90_000 });
    const text = textOf(res);
    if (res.isError) throw new Error(`${tool}: ${text.split("\n").slice(0, 3).join(" ")}`);
    return text;
  };
  return {
    client,
    pid,
    home,
    call,
    agent: () => new Agent(client, { ...subject.adapter, batch: subject.policy.batch }),
    async stop() {
      if (stopped) return;
      stopped = true;
      await stop();
    },
  };
}

/**
 * How many action calls a run's recorded steps hold, the action steps inside a batch call one
 * each: what the wrong-element audit covers when it checks every one of them.
 */
export function actionCallsOf(subject, steps) {
  const batch = subject.policy.batch;
  let n = 0;
  for (const s of steps ?? []) {
    if (batch && s.tool === batch.tool) {
      for (const step of Array.isArray(s.args?.[batch.list]) ? s.args[batch.list] : [])
        if (subject.adapter.action(step?.[batch.name], step?.[batch.args] ?? {})) n++;
    } else if (subject.adapter.action(s.tool, s.args ?? {})) n++;
  }
  return n;
}

/** Runs `fn` (an arrow function's source) in the subject's current page and returns the result text. */
async function evaluateIn(subject, call, fn) {
  const pageId = subject.pageId ? await subject.pageId(call) : undefined;
  const [tool, args] = subject.evaluate(fn, pageId);
  return call(tool, args);
}

/**
 * Launches the subject's browser on `blankUrl` before anything is measured, and reads the
 * viewport and Chrome version the page sees.
 */
export async function warmUpSubject(subject, call, blankUrl) {
  await subject.prepare?.(call);
  const pageId = subject.pageId ? await subject.pageId(call) : undefined;
  const [tool, args] = subject.navigate(blankUrl, pageId);
  await call(tool, args);
  const fn =
    "async () => 'UA:' + [innerWidth + 'x' + innerHeight, navigator.userAgentData ? (await navigator.userAgentData.getHighEntropyValues(['uaFullVersion'])).uaFullVersion : '', navigator.userAgent].join(' | ') + ':END'";
  const text = await evaluateIn(subject, call, fn);
  const m = /UA:(\d+x\d+) \| ([\d.]*) \| ([^:]*?):END/.exec(text);
  return { viewport: m?.[1], browser: m?.[2] ? `Chrome ${m[2]}` : "unknown", userAgent: m?.[3] };
}
