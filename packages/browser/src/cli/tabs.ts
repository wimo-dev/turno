import { type FlagSpec, type Io, JSON_FLAG, bool, emit, fail, jsonOutput, ownerName, parseFlags } from "turno-core/cli";
import { readProcTable } from "turno-core/process";
import type { TabRow } from "../host.js";
import type { Ctx } from "./context.js";

/**
 * `turno-browser tabs <id>` and `sessions <id>`: what the identity's background server has open
 * and who holds it, read without opening a session or starting Chrome (`GET /tabs`). Only the
 * background server is read: an agent's own server is not reachable from another process.
 */

export const TABS_JSON = jsonOutput(["index", "url", "title", "parked", "session", "held", "idleMs", "closed"]);
export const SESSIONS_JSON = jsonOutput(["id", "owner", "command", "idleMs", "calls", "lease", "tabs"]);

export const TABS_DETAILS = `--close-blank closes the tabs that show about:blank (not parked ones), --close-ended those of ended
sessions; never a tab a session holds or works in, nor any while a session holds the browser
("sharing": "session"). A "closed" line for each, then what stays open.`;

/** 12s, 4m, 2h. */
function ago(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 3_600_000)}h`;
}

export async function tabsCommand(c: Ctx, what: "tabs" | "sessions", args: string[], io: Io): Promise<number> {
  const closing: FlagSpec =
    what === "tabs" ? { "close-blank": { type: "boolean" }, "close-ended": { type: "boolean" } } : {};
  const p = parseFlags(args, { ...JSON_FLAG, ...closing }, 1);
  const id = p.positionals[0];
  if (!id) return fail(`${what} needs an identity id (for example: ${c.names.browser} ${what} school)`);
  try {
    c.api.assertIdentityId(id);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (!c.api.identityExists(id, io.env)) return fail(`identity "${id}" does not exist (${c.names.browser} add ${id})`);
  const close = { blank: bool(p, "close-blank"), ended: bool(p, "close-ended") };
  // First the closes, then the read: the list shows what stays open.
  const done = close.blank || close.ended ? await c.api.closeBackgroundTabs(id, close, { env: io.env }) : undefined;
  const read = await c.api.backgroundTabs(id, { env: io.env });
  const table = read?.sessions.some((s) => s.owner !== null) ? readProcTable() : undefined;
  const sessions = (read?.sessions ?? []).map((s) => {
    const info = s.owner === null ? undefined : table?.get(s.owner);
    return {
      ...s,
      command: info ? ownerName({ pid: info.pid, command: info.command }) : null,
      tabs: read!.tabs.filter((t) => t.session === s.id).length,
    };
  });
  const json = bool(p, "json");
  if (what === "sessions") {
    if (json) emit(io, p, SESSIONS_JSON, sessions);
    else if (!sessions.length) io.out(read ? `No session of the background server of "${id}".` : notRunning(c, id));
    else
      for (const s of sessions)
        io.out(
          `${s.id}  ${s.owner === null ? "owner unknown" : `${s.command ?? "exited"} (pid ${s.owner})`}  ` +
            `${s.calls ? `running ${s.calls} call${s.calls === 1 ? "" : "s"}` : `idle ${ago(s.idleMs)}`}  ` +
            `${s.tabs} tab${s.tabs === 1 ? "" : "s"}${s.lease ? "  holds the browser" : ""}`,
        );
    return 0;
  }
  const closed = done?.closed ?? [];
  const tabs = read?.tabs ?? [];
  // A closed tab's number is gone: another tab may have it now.
  const rows = [
    ...closed.map((t) => ({ ...t, index: null, closed: true })),
    ...tabs.map((t) => ({ ...t, closed: false })),
  ];
  if (json) emit(io, p, TABS_JSON, rows);
  else if (!tabs.length && !closed.length)
    io.out(read ? `The background server of "${id}" has no tab open.` : notRunning(c, id));
  const line = (t: TabRow) => {
    const s = sessions.find((x) => x.id === t.session);
    const who =
      t.session === null
        ? "no session"
        : !s
          ? `session ${t.session} (ended)`
          : `session ${t.session} (${s.owner === null ? "owner unknown" : `${s.command ?? "exited"}, pid ${s.owner}`}${t.held ? ", holds it" : ""})`;
    return (
      `${t.index}  ${t.url}${t.parked ? " (parked)" : ""}${t.title ? `  "${t.title}"` : ""}  ${who}` +
      `${t.idleMs === null ? "" : `  idle ${ago(t.idleMs)}`}`
    );
  };
  for (const t of json ? [] : closed) io.out(`closed ${line(t)}`);
  for (const t of json ? [] : tabs) io.out(line(t));
  if (done?.refused)
    io.err(`${c.names.program}: ${closed.length ? "stopped closing" : "closed nothing"}: ${done.refused}`);
  for (const f of done?.failed ?? [])
    io.err(`${c.names.program}: could not close tab ${f.row.index} (${f.row.url}): ${f.error}`);
  return done?.failed.length || done?.refused ? 1 : 0;
}

function notRunning(c: Ctx, id: string): string {
  return `No background server of "${id}" runs, so it has nothing open (${c.names.browser} do ${id} <action> starts one).`;
}
