import { loadavg } from "node:os";
import { type Command, type Io, JSON_FLAG, bool, emit, fail, group, jsonOutput, parseFlags, str } from "turno-core/cli";
import {
  type HostSettings,
  hostSettingsFile,
  maxBrowsers,
  readHostSettings,
  slotCounts,
  writeHostSettings,
} from "../browser-slots.js";
import { serverViews } from "../runtime-stats.js";
import type { Ctx } from "./context.js";
import { serverLine } from "./identity.js";

/**
 * `host --json`: the cap, where it comes from, the load limit and the 1-minute load, the browsers the
 * cap counts (`running`: attach mode's are the person's and apart, `attached`; `beforeLimit` started
 * with no cap and hold no slot), the launches waiting, and each running server.
 */
export const HOST_JSON = jsonOutput([
  "maxBrowsers",
  "from",
  "maxLoad",
  "load",
  "running",
  "attached",
  "beforeLimit",
  "waiting",
  "servers",
]);

/** A broken host.json is a one-line error, not a stack trace. */
function settled<T>(read: () => T): T {
  try {
    return read();
  } catch (err) {
    return fail((err as Error).message);
  }
}

function show(c: Ctx, args: string[], io: Io): number {
  const p = parseFlags(args, JSON_FLAG, 0);
  const cap = settled(() => maxBrowsers(io.env));
  const servers = c.api
    .listIdentities(io.env)
    .flatMap((i) => serverViews(i.id, io.env).map((v) => ({ ...v, identity: i.id })));
  const all = servers.flatMap((s) => s.browsers.map((b) => ({ id: s.identity, attached: b.engine === "attach" })));
  const running = all.filter((b) => !b.attached).length;
  const attached = all.length - running;
  const { holders, waiting } = slotCounts(io.env);
  // A browser launched while no cap was set holds no slot: the cap does not see it.
  const ids = new Set(all.filter((b) => !b.attached).map((b) => b.id));
  const held = (id: string) => holders.filter((h) => h === id).length;
  const counted = (id: string) => all.filter((b) => !b.attached && b.id === id).length;
  const beforeLimit = cap ? [...ids].reduce((n, id) => n + Math.max(0, counted(id) - held(id)), 0) : 0;
  const maxLoad = settled(() => readHostSettings(io.env)).maxLoad ?? null;
  const load = process.platform === "win32" ? null : (loadavg()[0] ?? 0);
  if (bool(p, "json")) {
    const limits = { maxBrowsers: cap?.max ?? null, from: cap?.from ?? null, maxLoad, load };
    emit(io, p, HOST_JSON, { ...limits, running, attached, beforeLimit, waiting, servers });
    return 0;
  }
  io.out(`max browsers: ${cap ? `${cap.max} (${cap.from}); a launch over it waits for a slot` : "no limit"}`);
  if (load !== null)
    io.out(`1-minute load: ${load.toFixed(2)}${maxLoad ? `; a launch over ${maxLoad} is refused` : ", no limit"}`);
  const notes = [
    beforeLimit ? `${beforeLimit} started before the limit and hold${beforeLimit === 1 ? "s" : ""} no slot` : "",
    attached ? `${attached} attached (your own Chrome, not counted)` : "",
    waiting ? `${waiting} launch${waiting === 1 ? "" : "es"} waiting` : "",
  ].filter(Boolean);
  io.out(`browsers running: ${running}${notes.length ? `, ${notes.join(", ")}` : ""}`);
  const width = Math.max(0, ...servers.map((s) => s.identity.length));
  for (const s of servers) io.out(`${s.identity.padEnd(width)}  ${serverLine(s)}`);
  return 0;
}

const SET_FLAGS = { "max-browsers": { type: "string" }, "max-load": { type: "string" } } as const;

function set(c: Ctx, args: string[], io: Io): number {
  const p = parseFlags(args, SET_FLAGS, 0);
  const browsers = str(p, "max-browsers");
  const load = str(p, "max-load");
  if (browsers === undefined && load === undefined)
    return fail(
      `host set needs --max-browsers <n|none> or --max-load <x|none> (${c.names.browser} host set --max-browsers 2)`,
    );
  const n = Number(browsers);
  if (browsers !== undefined && browsers !== "none" && !(Number.isInteger(n) && n >= 1))
    return fail(`--max-browsers takes a whole number, 1 or more, or none, not "${browsers}"`);
  const x = Number(load);
  if (load !== undefined && load !== "none" && !(Number.isFinite(x) && x > 0))
    return fail(`--max-load takes a number over 0, or none, not "${load}"`);
  // `none` only clears the setting, which needs no load average: it works on Windows too.
  if (load !== undefined && load !== "none" && process.platform === "win32")
    return fail("--max-load needs the system's load average, which Windows does not have");
  // A file that does not hold the settings is replaced, and said so: the error a launch gives sends here.
  let replaced = false;
  let settings: HostSettings = {};
  try {
    settings = readHostSettings(io.env);
  } catch {
    replaced = true;
  }
  if (browsers === "none") delete settings.maxBrowsers;
  else if (browsers !== undefined) settings.maxBrowsers = n;
  if (load === "none") delete settings.maxLoad;
  else if (load !== undefined) settings.maxLoad = x;
  writeHostSettings(settings, io.env);
  const file = hostSettingsFile(io.env);
  if (replaced) io.err(`replaced ${file}, which did not hold turno-browser's host settings`);
  if (browsers !== undefined) io.out(`max browsers: ${browsers === "none" ? "no limit" : n}, kept in ${file}`);
  if (load !== undefined) io.out(`max load: ${load === "none" ? "no limit" : x}, kept in ${file}`);
  if (browsers !== undefined && io.env.TURNO_BROWSER_MAX_BROWSERS)
    io.err("warning: TURNO_BROWSER_MAX_BROWSERS is set here and wins over it");
  return 0;
}

/** The `host` group: this machine's limits for turno-browser, and the browsers running on it. */
export function hostCommand(c: Ctx): Command {
  const b = c.names.browser;
  return group(
    `${c.names.subject}host`,
    "this machine's browser limit and the browsers running on it",
    {
      show: {
        summary: "the limits on browsers at once and on load, and every running browser with its identity",
        synopsis: "[--json]",
        flags: ["--json"],
        json: HOST_JSON,
        run: async (args, io) => show(c, args, io),
      },
      set: {
        summary: "keep this machine's limits across restarts: browsers at once, and the load a launch is refused over",
        synopsis: "[--max-browsers <n|none>] [--max-load <x|none>]",
        flags: ["--max-browsers", "--max-load"],
        run: async (args, io) => set(c, args, io),
      },
    },
    { fallback: "show", prefix: `${b} host`, examples: [`${b} host`, `${b} host set --max-browsers 2`] },
  );
}
