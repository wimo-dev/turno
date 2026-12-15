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

/** `host --json`: the cap, where it comes from, the launches waiting, and each running server. */
export const HOST_JSON = jsonOutput(["maxBrowsers", "from", "running", "waiting", "servers"]);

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
  const running = servers.reduce((n, s) => n + s.browsers.length, 0);
  const { waiting } = slotCounts(io.env);
  if (bool(p, "json")) {
    emit(io, p, HOST_JSON, { maxBrowsers: cap?.max ?? null, from: cap?.from ?? null, running, waiting, servers });
    return 0;
  }
  io.out(`max browsers: ${cap ? `${cap.max} (${cap.from}); a launch over it waits for a slot` : "no limit"}`);
  io.out(`browsers running: ${running}${waiting ? `, ${waiting} launch${waiting === 1 ? "" : "es"} waiting` : ""}`);
  const width = Math.max(0, ...servers.map((s) => s.identity.length));
  for (const s of servers) io.out(`${s.identity.padEnd(width)}  ${serverLine(s)}`);
  return 0;
}

function set(c: Ctx, args: string[], io: Io): number {
  const p = parseFlags(args, { "max-browsers": { type: "string" } }, 0);
  const v = str(p, "max-browsers");
  if (v === undefined)
    return fail(`host set needs --max-browsers <n|none> (${c.names.browser} host set --max-browsers 2)`);
  const n = Number(v);
  if (v !== "none" && !(Number.isInteger(n) && n >= 1))
    return fail(`--max-browsers takes a whole number, 1 or more, or none, not "${v}"`);
  // A file that does not hold the settings is replaced, and said so: the error a launch gives sends here.
  let replaced = false;
  let settings: HostSettings = {};
  try {
    settings = readHostSettings(io.env);
  } catch {
    replaced = true;
  }
  if (v === "none") delete settings.maxBrowsers;
  else settings.maxBrowsers = n;
  writeHostSettings(settings, io.env);
  const file = hostSettingsFile(io.env);
  if (replaced) io.err(`replaced ${file}, which did not hold turno-browser's host settings`);
  io.out(`max browsers: ${v === "none" ? "no limit" : n}, kept in ${file}`);
  if (io.env.TURNO_BROWSER_MAX_BROWSERS) io.err("warning: TURNO_BROWSER_MAX_BROWSERS is set here and wins over it");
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
        summary: "the limit on browsers at once, and every running browser with its identity",
        synopsis: "[--json]",
        flags: ["--json"],
        json: HOST_JSON,
        run: async (args, io) => show(c, args, io),
      },
      set: {
        summary: "keep a limit on browsers at once for this machine, across restarts (none drops it)",
        synopsis: "--max-browsers <n|none>",
        flags: ["--max-browsers"],
        run: async (args, io) => set(c, args, io),
      },
    },
    { fallback: "show", prefix: `${b} host`, examples: [`${b} host`, `${b} host set --max-browsers 2`] },
  );
}
