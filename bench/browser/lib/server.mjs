// Starts the built turno-browser-mcp for one configuration on a throwaway identity in a
// throwaway HOME, and wraps its MCP client so every tool call is counted. Nothing outside that
// HOME is read or written: the environment is built from scratch (PATH and TMPDIR only), and
// cleanup signals only processes whose command line names the throwaway HOME.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withoutOptional } from "./configs.mjs";
import { estimateTokens } from "./stats.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const DEFAULT_BIN = join(ROOT, "packages/browser/dist/bin/mcp.js");
const require = createRequire(join(ROOT, "packages/browser/package.json"));
const sdk = (p) => import(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${p}`)).href);

/** The identity every run uses. */
const IDENTITY = "eval";

/** Servers still running, stopped on Ctrl-C or SIGTERM so no Chrome outlives the script. */
const live = new Set();
/** Cleanups (temporary folders, a HOME still starting) run after the servers stop on Ctrl-C or SIGTERM. */
const cleanups = new Set();
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, async () => {
    // Stopping a server fails the call the script was waiting on; that error must not end the
    // process before the servers and the cleanups below are done.
    const note = (err) => process.stderr.write(`stopping: ${err?.message ?? err}\n`);
    process.on("uncaughtException", note);
    process.on("unhandledRejection", note);
    await Promise.allSettled([...live].map((s) => s.stop()));
    for (const fn of cleanups) {
      try {
        await fn();
      } catch {
        /* best effort */
      }
    }
    process.exit(130);
  });
}

/**
 * Registers `fn` to run if the script is stopped by Ctrl-C or SIGTERM, which exits before the
 * script's own `finally` blocks run. Returns a function that removes it again.
 */
export function onInterrupt(fn) {
  cleanups.add(fn);
  return () => cleanups.delete(fn);
}

/** Thrown when the server under test does not accept a configuration's key or flag. */
export class UnsupportedConfig extends Error {}

/** Text of an MCP tool result. */
function textOf(res) {
  return (res?.content ?? []).map((c) => c.text ?? "").join("\n");
}

/** Bytes of a result as the model would read them: text parts, and the data of image parts. */
function resultBytes(res) {
  let n = 0;
  for (const c of res?.content ?? []) {
    if (typeof c.text === "string") n += Buffer.byteLength(c.text);
    else if (typeof c.data === "string") n += c.data.length;
  }
  return n;
}

/** Versions of the build a binary belongs to: turno-browser and the patchright-core it loads. */
export function buildVersions(bin) {
  const pkgDir = join(dirname(bin), "..", "..");
  const read = (f) => {
    try {
      return JSON.parse(readFileSync(f, "utf8")).version;
    } catch {
      return undefined;
    }
  };
  let patchright;
  try {
    patchright = read(createRequire(join(pkgDir, "package.json")).resolve("patchright-core/package.json"));
  } catch {
    patchright = undefined;
  }
  return { turnoBrowser: read(join(pkgDir, "package.json")), patchrightCore: patchright };
}

/** Bytes of the accessibility snapshots a result carries inline (its YAML blocks): what the model observes of the page. */
function snapshotBytes(text) {
  let n = 0;
  for (const m of text.matchAll(/```yaml\n([\s\S]*?)```/g)) n += Buffer.byteLength(m[1]);
  return n;
}

const REF_LINE = /^\s*- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?[^\n]*?\[ref=([a-z0-9]+)\]/gm;

/** The role and name of every ref a snapshot shows, as `ref -> { role, name }`. */
function refsOf(text) {
  const out = new Map();
  for (const m of text.matchAll(REF_LINE)) out.set(m[3], { role: m[1], name: (m[2] ?? "").replace(/\\(.)/g, "$1") });
  return out;
}

/** Tools that act on an element, and the elements a call names (with the name the snapshot showed). */
const ACTION_TOOLS = new Set(["browser_click", "browser_type", "browser_fill_form", "browser_select_option"]);

/**
 * How the Agent reads a server's tools: the refs its results show, and for each action tool the
 * action it is in turno-browser's words (`kind`) and the element refs a call names. turno-browser
 * and Playwright MCP share this one; bench:compare gives other servers their own
 * (lib/subjects.mjs).
 */
export const PLAYWRIGHT_ADAPTER = {
  refsOf,
  /** `{ kind, refs: [{ ref, role?, name? }] }` for an action call, undefined for any other. */
  action(tool, args) {
    if (!ACTION_TOOLS.has(tool)) return undefined;
    const targets = tool === "browser_fill_form" ? (args.fields ?? []) : [args];
    return { kind: tool, refs: targets.map((f) => ({ ref: f.target, role: f.type, name: f.name ?? f.element })) };
  },
};

/** A call's arguments for the report, long strings cut (a run's typed text is fixture data). */
function shortArgs(args) {
  const cut = JSON.stringify(args ?? {}, (_, v) =>
    typeof v === "string" && v.length > 200 ? `${v.slice(0, 200)}...` : v,
  );
  return JSON.parse(cut);
}

/** Every tool call of one run: what the model would have sent and read. */
export class Agent {
  constructor(client, adapter = PLAYWRIGHT_ADAPTER) {
    this.client = client;
    this.adapter = adapter;
    this.steps = [];
    this.refs = new Map();
  }

  /** The action a call is, and the elements it names, by the role and name its snapshot showed. */
  intents(tool, args) {
    const batch = this.adapter.batch;
    if (batch && tool === batch.tool) {
      // A batch is checked as one call: its events must land on the elements its action steps
      // name. A step that names none (a selector, or a ref no snapshot showed) leaves the whole
      // batch unchecked, since its events could not be told apart from the others'.
      const parts = (Array.isArray(args?.[batch.list]) ? args[batch.list] : [])
        .map((step) => this.intents(step?.[batch.name], step?.[batch.args] ?? {}))
        .filter(Boolean);
      if (!parts.length) return undefined;
      const named = parts.every((p) => p.intents.some((x) => x.name));
      return {
        kind: "batch",
        kinds: [...new Set(parts.map((p) => p.kind))],
        count: parts.length,
        intents: named ? parts.flatMap((p) => p.intents) : [],
      };
    }
    const a = this.adapter.action(tool, args ?? {});
    if (!a) return undefined;
    return {
      kind: a.kind,
      intents: a.refs.map((r) => this.refs.get(r.ref) ?? { role: r.role ?? "", name: r.name ?? "" }),
    };
  }

  /**
   * Calls a tool. A tool error is a result (agents read it and go on), not an exception. The
   * result's content parts come back too, for a driver that hands them to a model.
   */
  async call(tool, args = {}) {
    const action = this.intents(tool, args);
    const start = Date.now();
    const t0 = performance.now();
    let res;
    try {
      res = await this.client.callTool({ name: tool, arguments: args }, undefined, { timeout: 90_000 });
    } catch (err) {
      res = { isError: true, content: [{ type: "text", text: String(err?.message ?? err) }] };
    }
    const ms = Math.round(performance.now() - t0);
    const text = textOf(res);
    for (const [ref, info] of this.adapter.refsOf(text)) this.refs.set(ref, info);
    const step = {
      tool,
      ms,
      start,
      end: start + ms,
      bytes: resultBytes(res),
      snapshotBytes: snapshotBytes(text),
      error: Boolean(res.isError),
      ...(res.isError ? { errorText: text.slice(0, 300) } : {}),
      args: shortArgs(args),
      ...(action
        ? {
            intents: action.intents,
            ...(action.kind !== tool ? { kind: action.kind } : {}),
            ...(action.kinds ? { kinds: action.kinds, count: action.count } : {}),
          }
        : {}),
    };
    this.steps.push(step);
    return { text, error: step.error, content: res.content ?? [] };
  }

  /** Like `call`, but a tool error throws: for steps a task cannot go on without. */
  async must(tool, args = {}) {
    const r = await this.call(tool, args);
    if (r.error) throw new Error(`${tool} failed: ${r.text.split("\n").slice(0, 3).join(" ")}`);
    return r.text;
  }

  summary() {
    const bytes = this.steps.reduce((n, s) => n + s.bytes, 0);
    const observed = this.steps.reduce((n, s) => n + s.snapshotBytes, 0);
    return {
      calls: this.steps.length,
      errors: this.steps.filter((s) => s.error).length,
      bytes,
      tokens: estimateTokens(bytes),
      observationTokens: estimateTokens(observed),
      snapshots: this.steps.filter((s) => s.snapshotBytes > 0).length,
    };
  }
}

export function ps() {
  return new Promise((resolveOut) => {
    execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,rss=,command="], { maxBuffer: 64 * 1024 * 1024 }, (err, out) =>
      resolveOut(err ? "" : out),
    );
  });
}

/** Processes of a run: the server, everything below it, and anything naming its HOME. */
export function runProcesses(psOutput, rootPid, home) {
  const rows = psOutput
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), rssKiB: Number(m[3]), command: m[4] }));
  const children = new Map();
  for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r]);
  const picked = new Map();
  const walk = (pid) => {
    for (const c of children.get(pid) ?? []) {
      if (picked.has(c.pid)) continue;
      picked.set(c.pid, c);
      walk(c.pid);
    }
  };
  const root = rows.find((r) => r.pid === rootPid);
  if (root) picked.set(root.pid, root);
  walk(rootPid);
  if (home) for (const r of rows) if (r.command.includes(home) && !picked.has(r.pid)) picked.set(r.pid, r);
  return [...picked.values()];
}

/**
 * Samples the resident memory of a run's processes every `intervalMs` until stopped, and keeps
 * the peak of their sum. RSS counts shared pages once per process, so the sum overstates real
 * pressure somewhat, the same way for every configuration.
 */
export function memorySampler(rootPid, home, intervalMs = 200) {
  let peakKiB = 0;
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const procs = runProcesses(await ps(), rootPid, home);
      const kib = procs.reduce((n, p) => n + p.rssKiB, 0);
      if (kib > peakKiB) peakKiB = kib;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();
  return {
    async stop() {
      stopped = true;
      await loop;
      return Math.round(peakKiB / 1024);
    },
  };
}

export async function killHomeProcesses(home) {
  for (const p of runProcesses(await ps(), -1, home)) {
    for (const sig of ["SIGCONT", "SIGKILL"]) {
      try {
        process.kill(p.pid, sig);
      } catch {
        /* already gone */
      }
    }
  }
}

/**
 * Starts the server for a configuration. Writes the configuration's identity.json keys with
 * the build's own settings module first, so a key that build does not know is reported as
 * unsupported (`UnsupportedConfig`) instead of being silently ignored.
 */
export async function startServer(config, { headed = false } = {}) {
  const bin = config.bin ?? DEFAULT_BIN;
  if (!existsSync(bin)) throw new Error(`${bin} does not exist; run pnpm build first`);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "turno-eval-")));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    // Where read mode finds Lightpanda when it is not on PATH.
    ...(process.env.TURNO_LIGHTPANDA_PATH ? { TURNO_LIGHTPANDA_PATH: process.env.TURNO_LIGHTPANDA_PATH } : {}),
    // The stock Playwright the camoufox engine runs on, when it is not next to the build.
    ...(process.env.TURNO_PLAYWRIGHT_CORE ? { TURNO_PLAYWRIGHT_CORE: process.env.TURNO_PLAYWRIGHT_CORE } : {}),
    ...config.env,
  };
  const cleanupHome = () => rmSync(home, { recursive: true, force: true });
  // Until the handle below exists, Ctrl-C still removes this HOME and anything running in it.
  let starting;
  const forget = onInterrupt(async () => {
    if (starting?.pid) {
      try {
        process.kill(starting.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    await killHomeProcesses(home);
    cleanupHome();
  });
  if (config.identity && Object.keys(config.identity).length) {
    const settings = await import(pathToFileURL(join(dirname(bin), "..", "settings.js")).href);
    try {
      try {
        settings.writeIdentitySettings(IDENTITY, config.identity, env);
      } catch (err) {
        // A task's own key this build does not know: it has nothing to turn off (`taskConfig`).
        const rest = withoutOptional(config.identity, config.optionalIdentity ?? [], String(err?.message ?? err));
        if (!rest) throw err;
        if (Object.keys(rest).length) settings.writeIdentitySettings(IDENTITY, rest, env);
      }
    } catch (err) {
      cleanupHome();
      const msg = String(err?.message ?? err);
      // An unknown key, or an engine this build does not have (`engine` is one key, its values grow).
      if (/unknown key|engine must be/.test(msg))
        throw new UnsupportedConfig(`${config.needs ?? "a newer turno-browser"}: ${msg}`);
      throw err;
    }
    if (config.identity.engine === "lightpanda") {
      const lightpanda = await import(pathToFileURL(join(dirname(bin), "..", "engine-lightpanda.js")).href);
      if (!lightpanda.findLightpanda(env)) {
        cleanupHome();
        throw new UnsupportedConfig(`${config.needs}: Lightpanda is not installed`);
      }
    }
    if (config.identity.engine === "camoufox") {
      const camoufox = await import(pathToFileURL(join(dirname(bin), "..", "engine-camoufox.js")).href);
      // Found with the real HOME (Camoufox's installer cache), then handed to the throwaway one.
      const found = camoufox.findCamoufox(process.env);
      if (found) env.TURNO_CAMOUFOX_PATH = found.path;
      const missing = !found
        ? "Camoufox is not installed"
        : !camoufox.findPlaywrightCore(env)?.ok
          ? "playwright-core is missing"
          : "";
      if (missing) {
        cleanupHome();
        throw new UnsupportedConfig(`${config.needs}: ${missing} (turno browser doctor says how to install it)`);
      }
    }
  }
  const { Client } = await sdk("client/index.js");
  const { StdioClientTransport } = await sdk("client/stdio.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", IDENTITY, ...(headed ? [] : ["--headless"]), ...(config.args ?? [])],
    env,
    cwd: home,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (d) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  starting = transport;
  const client = new Client({ name: "turno-browser-eval", version: "0.0.0" });
  try {
    await client.connect(transport);
  } catch (err) {
    await killHomeProcesses(home);
    cleanupHome();
    const why = stderr.trim().split("\n").slice(-3).join(" ") || String(err?.message ?? err);
    if (/unknown option|unknown argument/i.test(why)) throw new UnsupportedConfig(`${config.needs ?? "flags"}: ${why}`);
    throw new Error(`the server did not start: ${why}`);
  }
  let stopped = false;
  const handle = {
    client,
    home,
    bin,
    pid: transport.pid,
    agent: (adapter) => new Agent(client, adapter),
    stderrTail: () => stderr,
    async stop() {
      if (stopped) return;
      stopped = true;
      await client.close().catch(() => undefined);
      // The server closes Chrome on its way out; give it a moment, then make sure. The server
      // itself writes to the HOME as it exits, so the HOME goes only once it is gone too.
      const alive = (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const deadline = Date.now() + 3000;
      while (
        Date.now() < deadline &&
        ((transport.pid && alive(transport.pid)) || runProcesses(await ps(), -1, home).length)
      ) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (transport.pid && alive(transport.pid)) process.kill(transport.pid, "SIGKILL");
      await killHomeProcesses(home);
      cleanupHome();
      live.delete(handle);
      forget();
    },
  };
  live.add(handle);
  return handle;
}

/**
 * Launches Chrome before anything is measured and reads its user agent: the launch is not part
 * of any task, and the version goes in the report.
 */
export async function warmUp(client, blankUrl) {
  // A page on 127.0.0.1 is a secure context, where client hints (the full version) are readable.
  if (blankUrl) {
    const nav = await client.callTool({ name: "browser_navigate", arguments: { url: blankUrl } });
    if (nav.isError) throw new Error(`the browser did not start: ${textOf(nav).split("\n").slice(0, 3).join(" ")}`);
  }
  // The user agent string carries a reduced version (157.0.0.0); client hints carry the full one.
  const fn =
    "async () => [navigator.userAgent, navigator.userAgentData ? (await navigator.userAgentData.getHighEntropyValues(['uaFullVersion'])).uaFullVersion : ''].join(' | ')";
  const res = await client.callTool({ name: "browser_evaluate", arguments: { function: fn } });
  if (res.isError) throw new Error(`the browser did not start: ${textOf(res).split("\n").slice(0, 3).join(" ")}`);
  const [ua = "", full = ""] = (/"([^"]*Mozilla[^"]*)"/.exec(textOf(res))?.[1] ?? "").split(" | ");
  const m = /(HeadlessChrome|Chrome|Firefox)\/([\d.]+)/.exec(ua);
  const name = m?.[1] === "HeadlessChrome" ? "Chrome" : m?.[1];
  return { userAgent: ua, browser: m ? `${name} ${full || m[2]}` : "unknown" };
}
