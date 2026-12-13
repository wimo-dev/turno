import { type Io, JSON_FLAG, bool, emit, fail, jsonOutput, ownerName, parseFlags } from "turno-core/cli";
import { readProcTable } from "turno-core/process";
import type { TabRow } from "../host.js";
import type { Ctx } from "./context.js";

/**
 * `turno-browser tabs <id>` and `sessions <id>`: what the identity's background server has open
 * and who holds it, read without opening a session or starting Chrome (`GET /tabs`). Only the
 * background server is read: an agent's own server is not reachable from another process.
 */

export const TABS_JSON = jsonOutput(["index", "url", "title", "parked", "session", "held", "idleMs"]);
export const SESSIONS_JSON = jsonOutput(["id", "owner", "command", "idleMs", "calls", "lease", "tabs"]);

/** 12s, 4m, 2h. */
function ago(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 3_600_000)}h`;
}

export async function tabsCommand(c: Ctx, what: "tabs" | "sessions", args: string[], io: Io): Promise<number> {
  const p = parseFlags(args, JSON_FLAG, 1);
  const id = p.positionals[0];
  if (!id) return fail(`${what} needs an identity id (for example: ${c.names.browser} ${what} school)`);
  try {
    c.api.assertIdentityId(id);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (!c.api.identityExists(id, io.env)) return fail(`identity "${id}" does not exist (${c.names.browser} add ${id})`);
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
  const tabs = read?.tabs ?? [];
  if (json) {
    emit(io, p, TABS_JSON, tabs);
    return 0;
  }
  if (!tabs.length) io.out(read ? `The background server of "${id}" has no tab open.` : notRunning(c, id));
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
  for (const t of tabs) io.out(line(t));
  return 0;
}

function notRunning(c: Ctx, id: string): string {
  return `No background server of "${id}" runs, so it has nothing open (${c.names.browser} do ${id} <action> starts one).`;
}
