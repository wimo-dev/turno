import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { browserPaths, replaceFileSync } from "turno-core/paths";
import { identityStateDir } from "./ids.js";
import { names } from "./names.js";
import { type ProxySettings, resolveProxy, type ResolvedProxy } from "./network.js";

/**
 * Named exits: where an identity's traffic may leave, declared once by the person, and chosen at
 * launch from a rotation.
 *
 * An identity holds one proxy in `identity.json`. A bench that must find whether a site rejects
 * one network or one client needs the same identity over several exits, one per page load, with
 * nothing else changed between attempts. `egress` names several exits and a rotation, and
 * `chooseExit` picks one for each launch.
 *
 * The exits live in the person's home, not next to an identity: `exits.json` under the browser
 * data dir holds one record per exit, mode 0600. An exit never holds a password in the clear:
 * `password` is a `keychain:<item>` reference, as in `identity.json`. Only the person declares
 * and changes an exit, from their own terminal; an agent may only use the ones the identity
 * already lists.
 *
 *     {
 *       "office": {
 *         "server": "http://192.0.2.10:8080",
 *         "country": "MX", "asn": "AS00000", "kind": "isp",
 *         "provider": "own office",
 *         "roles": ["login", "run"]
 *       }
 *     }
 *
 * `egress` in `identity.json` (format 21) names the exits and how to rotate:
 *
 *     "egress": { "rotation": "round-robin", "rows": ["office", "peer-dc-1"],
 *                 "stickyTtl": "30m", "roles": ["login"] }
 *
 * Never a fallback: a rotation with no usable exit fails loud. Which row a launch takes is decided
 * by the identity's rotation alone, from its state file: nothing in an agent's environment picks it.
 */

const EXITS_FILE = "exits.json";
const KEYCHAIN = "keychain:";
const EXIT_ID = /^[a-z0-9][a-z0-9_-]*$/;
const ROTATIONS = ["round-robin", "sticky", "on-demand", "single"] as const;
const KINDS = ["hosting", "isp", "residential", "other"] as const;
const ROLES = ["login", "run"] as const;
const EXIT_KEYS = new Set([
  "server",
  "username",
  "password",
  "country",
  "asn",
  "kind",
  "provider",
  "roles",
  "notes",
  "termsAcceptedAt",
  "enabled",
  "maxBytes",
  "bytesUsed",
]);
const EGRESS_KEYS = new Set(["rotation", "rows", "stickyTtl", "roles", "kind"]);

export type ExitKind = (typeof KINDS)[number];
export type ExitRole = (typeof ROLES)[number];
type Rotation = (typeof ROTATIONS)[number];

/**
 * What a launch is to the rotation. The exit changes on each new start, and nothing inside one moves
 * it. How the server was started decides, never the MCP client's name.
 *
 * - `start`: the first browser of a background server (`shareHost`, `background.ts`), whatever
 *   started it: `turno-browser do`, an agent through `--connect` (named or not), or teach.
 * - `login`: a hand login (`login.ts`).
 * - `cdp`: a CDP endpoint (`cli/cdp.ts`).
 * - `server`: anything else. An agent's own server takes the exit the rotation is on for its first
 *   browser, and every browser a server opens after it chose an exit goes out through that same row
 *   (`ExitPlan.pinned`): after an agent joins it, after the idle limit closed the last one, or after
 *   a crash (`host.ts`).
 */
export type LaunchKind = "server" | "start" | "login" | "cdp";

/**
 * What a server tells the rotation besides the launch kind, so it keeps its own exit.
 *
 * A server remembers the row its rotation chose (`chosen`) and gives it back on every later launch
 * (`pinned`): it never reads the rotation's last row, which a hand login, a CDP endpoint or a sticky
 * TTL can move while the server's browser is closed.
 */
export interface ExitPlan {
  /** The row this server already chose: a `server` launch goes out through it again, or fails. */
  pinned?: string;
  /**
   * Called once the rotation chose a row (or a pinned row was taken), before its proxy is read and
   * before the browser starts: from then on the server's start is spent, whether or not the browser
   * opens.
   */
  chosen?: (row: string) => void;
}

/** One named exit. `password` is a `keychain:<item>` reference, never a value. */
export interface ExitRecord {
  server: string;
  username?: string;
  password?: string;
  country?: string;
  asn?: string;
  kind?: ExitKind;
  provider?: string;
  roles?: ExitRole[];
  notes?: string;
  termsAcceptedAt?: string;
  enabled?: boolean;
  maxBytes?: number;
  bytesUsed?: number;
}

/** `identity.json` `egress`. */
export interface EgressSettings {
  rotation: Rotation;
  rows: string[];
  stickyTtl?: string;
  roles?: ExitRole[];
  /** Only exits of these kinds; a site that blocks hosting is served by `["isp", "residential"]`. */
  kind?: ExitKind[];
}

export interface ExitCatalog {
  version: 1;
  exits: Record<string, ExitRecord>;
}

class ExitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExitError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Why a server URL is refused for carrying credentials, or undefined. Fails closed: a URL this
 *  build cannot parse is refused too, so a password never slips into `exits.json` through it. */
function userinfoProblem(server: string): string | undefined {
  // The authority is what sits between "://" and the first "/", "?" or "#": any "@" in it is a
  // user name or a password, whether or not the URL parses.
  const authority = server.replace(/^[a-z0-9+.-]+:\/\//i, "").split(/[/?#]/, 1)[0]!;
  if (authority.includes("@"))
    return "server carries a user name or password in the URL: give them with --username and --password-stdin";
  try {
    new URL(server);
  } catch {
    return "the server URL could not be read: give a host and a port, like http://proxy.example.com:8080";
  }
  return undefined;
}

/** Where the shared catalog lives: `<data>/browser/exits.json`, beside the identities. */
export function exitsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(browserPaths(env).identitiesDir), EXITS_FILE);
}

/** Where an identity's rotation state (round-robin cursor, sticky choice) lives. */
function exitStatePath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(identityStateDir(id, env), "egress.json");
}

/** The names of the exits a person declared; empty when there is no catalog yet. */
export function readExits(env: NodeJS.ProcessEnv = process.env): ExitCatalog {
  const path = exitsPath(env);
  if (!existsSync(path)) return { version: 1, exits: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ExitError(`the exits file is not valid JSON: ${path}`);
  }
  const exits = isObject(raw) && isObject(raw.exits) ? raw.exits : isObject(raw) ? raw : {};
  const out: Record<string, ExitRecord> = {};
  for (const [id, v] of Object.entries(exits)) {
    const problems = exitRecordProblems(id, v);
    if (problems.length) throw new ExitError(`exit "${id}": ${problems.join("; ")}`);
    out[id] = v as ExitRecord;
  }
  return { version: 1, exits: out };
}

/** Replaces one record (an object) or deletes it (`null`). Refuses a record that does not validate. */
export function writeExit(id: string, record: ExitRecord | null, env: NodeJS.ProcessEnv = process.env): void {
  const problems = record ? exitRecordProblems(id, record) : [];
  if (problems.length) throw new ExitError(`exit "${id}": ${problems.join("; ")}`);
  const path = exitsPath(env);
  const current = readExits(env);
  if (record) current.exits[id] = record;
  else if (!(id in current.exits)) throw new ExitError(`there is no exit "${id}"`);
  else delete current.exits[id];
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // A temporary file with 0600, moved over the old one: the catalog never exists world-readable.
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  replaceFileSync(tmp, path);
}

/** Problems with one exit record; empty when it is valid. */
export function exitRecordProblems(id: string, v: unknown): string[] {
  if (!EXIT_ID.test(id)) return [`"${id}" is not a valid name (lowercase letters, digits, "-" and "_")`];
  if (!isObject(v)) return ["an exit must be an object"];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!EXIT_KEYS.has(k)) out.push(`unknown key "${k}"`);
  if (typeof v.server !== "string" || !/^(https?|socks[45]?):\/\/[^/\s]+/.test(v.server))
    out.push('server must be a URL like "http://proxy.example.com:8080"');
  else {
    const problem = userinfoProblem(v.server);
    if (problem) out.push(problem);
  }
  if (v.password !== undefined && (typeof v.password !== "string" || !v.password.startsWith(KEYCHAIN)))
    out.push("password must be a keychain:<item> reference, never a value");
  if (v.username === undefined && v.password !== undefined) out.push("a password needs a username");
  if (v.kind !== undefined && !KINDS.includes(v.kind as ExitKind)) out.push(`kind must be one of ${KINDS.join(", ")}`);
  if (v.roles !== undefined && (!Array.isArray(v.roles) || v.roles.some((r) => !ROLES.includes(r as ExitRole))))
    out.push(`roles must be a list of ${ROLES.join(", ")}`);
  if (v.enabled !== undefined && typeof v.enabled !== "boolean") out.push("enabled must be true or false");
  if (v.maxBytes !== undefined && (typeof v.maxBytes !== "number" || v.maxBytes <= 0))
    out.push("maxBytes must be a positive number of bytes");
  return out;
}

/** Problems with `identity.json` `egress`; empty when it is valid or absent. */
export function egressProblems(e: unknown, out: string[]): void {
  if (e === undefined) return;
  if (!isObject(e)) {
    out.push("egress must be an object");
    return;
  }
  for (const k of Object.keys(e)) if (!EGRESS_KEYS.has(k)) out.push(`egress: unknown key "${k}"`);
  if (!ROTATIONS.includes(e.rotation as Rotation)) out.push(`egress.rotation must be one of ${ROTATIONS.join(", ")}`);
  if (!Array.isArray(e.rows) || e.rows.length === 0 || e.rows.some((r) => typeof r !== "string"))
    out.push("egress.rows must be a non-empty list of exit names");
  if (e.roles !== undefined && (!Array.isArray(e.roles) || e.roles.some((r) => !ROLES.includes(r as ExitRole))))
    out.push(`egress.roles must be a list of ${ROLES.join(", ")}`);
  if (e.kind !== undefined && (!Array.isArray(e.kind) || e.kind.some((k) => !KINDS.includes(k as ExitKind))))
    out.push(`egress.kind must be a list of ${KINDS.join(", ")}`);
}

/** The identity's stored rotation state. */
interface EgressState {
  /** Next row to try, for `round-robin`. */
  cursor?: number;
  /** The exit a site (or anything else) used last, with when. */
  last?: { row: string; at: number };
}

function readState(id: string, env: NodeJS.ProcessEnv): EgressState {
  const path = exitStatePath(id, env);
  if (!existsSync(path)) return {};
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return isObject(v) ? (v as EgressState) : {};
  } catch {
    return {};
  }
}

function writeState(id: string, state: EgressState, env: NodeJS.ProcessEnv): void {
  const path = exitStatePath(id, env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state));
}

/** The exit the identity's last launch chose, from its state file; undefined before the first launch. */
export function lastExit(id: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readState(id, env).last?.row;
}

/** Why an exit may not be used now; empty when it can. */
function exitRefusal(record: ExitRecord, role: ExitRole | undefined): string | undefined {
  if (record.enabled === false) return "disabled";
  if (role && record.roles && !record.roles.includes(role)) return `not for role ${role}`;
  if (record.maxBytes !== undefined && (record.bytesUsed ?? 0) >= record.maxBytes) return "over its byte budget";
  return undefined;
}

/** One row of the rotation and its record, or why it cannot be used now. */
function rowUse(
  row: string,
  egress: EgressSettings,
  catalog: ExitCatalog,
): { record: ExitRecord; why?: undefined } | { record?: undefined; why: string } {
  const record = catalog.exits[row];
  if (!record) return { why: `not declared (${names().program} exits add ${row})` };
  const refusal = exitRefusal(record, egress.roles?.[0]);
  if (refusal) return { why: refusal };
  if (egress.kind && record.kind && !egress.kind.includes(record.kind))
    return { why: `kind ${record.kind} is not in egress.kind` };
  return { record };
}

/**
 * The row a server already chose, for its later browser. Throws, naming the exit, when it can no
 * longer be used: never another row, which would move a running server to another network.
 */
function keptExit(
  id: string,
  row: string,
  egress: EgressSettings,
  catalog: ExitCatalog,
): { row: string; record: ExitRecord } {
  const again = "stop the server and start it again to take the rotation's next exit";
  if (!egress.rows.includes(row))
    throw new ExitError(
      `exit "${row}", which this server of "${id}" went out through, is no longer in its egress rows: ${again}`,
    );
  const use = rowUse(row, egress, catalog);
  if (!use.record)
    throw new ExitError(
      `exit "${row}", which this server of "${id}" went out through, cannot be used now (${use.why}): ${again}`,
    );
  return { row, record: use.record };
}

/** Picks the exit that a launch of `id` uses. Throws when none is usable: never a fallback. */
export function chooseExit(
  id: string,
  egress: EgressSettings,
  catalog: ExitCatalog,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  advance: boolean = true,
): { row: string; record: ExitRecord } {
  const usable: { row: string; record: ExitRecord }[] = [];
  const why: string[] = [];
  for (const row of egress.rows) {
    const use = rowUse(row, egress, catalog);
    if (use.record) usable.push({ row, record: use.record });
    else why.push(`${row}: ${use.why}`);
  }
  if (usable.length === 0) throw new ExitError(`no usable exit for "${id}": ${why.join("; ")}`);
  const state = readState(id, env);
  const pick = (): { row: string; record: ExitRecord } | undefined => {
    switch (egress.rotation) {
      case "sticky": {
        const ttl = egress.stickyTtl ? parseMs(egress.stickyTtl) : 30 * 60_000;
        const last = state.last && usable.find((u) => u.row === state.last?.row);
        if (last && now - (state.last?.at ?? 0) < ttl) return last;
        return usable[0];
      }
      case "on-demand":
      case "single": {
        const last = state.last && usable.find((u) => u.row === state.last?.row);
        return last ?? usable[0];
      }
      default: {
        // `round-robin`: the next exit on every new start; a server's later browser keeps the one it had.
        if (!advance) {
          const last = state.last && usable.find((u) => u.row === state.last?.row);
          if (last) return last;
        }
        const i = Math.max(0, state.cursor ?? 0) % usable.length;
        return usable[i];
      }
    }
  };
  const chosen = pick();
  if (!chosen) throw new ExitError(`no usable exit for "${id}"`);
  const index = usable.findIndex((u) => u.row === chosen.row);
  if (advance) {
    writeState(
      id,
      {
        cursor: egress.rotation === "round-robin" ? (index + 1) % usable.length : state.cursor,
        last: { row: chosen.row, at: now },
      },
      env,
    );
  }
  return chosen;
}

/** `"30m"`, `"2h"`, `"1d"` or a number of milliseconds. */
function parseMs(value: string): number {
  const m = /^(\d+)\s*(ms|s|m|h|d)?$/.exec(value.trim());
  if (!m) throw new ExitError(`egress.stickyTtl must be like "30m" or "2h", not "${value}"`);
  const n = Number(m[1]);
  const unit = m[2] ?? "ms";
  return n * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as "ms"];
}

/**
 * The proxy a launch uses: the identity's own `proxy`, or the rotation's choice, resolved with
 * the same secret store read as any proxy. Throws when the chosen exit cannot be read.
 *
 * With `plan.pinned` (a server's later browser) the launch goes out through that row and the
 * rotation is not read or moved; a pinned row that can no longer be used fails the launch.
 * `plan.chosen` hears the row as soon as it is chosen, before the proxy is read.
 */
export async function resolveEgressProxy(
  id: string,
  own: ProxySettings | false | undefined,
  egress: EgressSettings | undefined,
  env: NodeJS.ProcessEnv,
  secret: (value: string, label: string) => void,
  kind: LaunchKind = "start",
  plan: ExitPlan = {},
): Promise<{ proxy: ResolvedProxy; row?: string } | undefined> {
  if (plan.pinned !== undefined && kind !== "server")
    throw new ExitError(`a ${kind} launch takes the rotation's next exit and cannot keep exit "${plan.pinned}"`);
  if (!egress) {
    if (plan.pinned !== undefined)
      throw new ExitError(
        `exit "${plan.pinned}", which this server of "${id}" went out through, is gone: identity.json has no egress rotation now. Stop the server and start it again`,
      );
    if (!own) return undefined;
    return { proxy: await resolveProxy(own, env, secret) };
  }
  const catalog = readExits(env);
  const { row, record } =
    plan.pinned !== undefined
      ? keptExit(id, plan.pinned, egress, catalog)
      : chooseExit(id, egress, catalog, env, Date.now(), kind !== "server");
  plan.chosen?.(row);
  const settings: ProxySettings = {
    server: record.server,
    username: record.username,
    password: record.password,
  };
  try {
    return { proxy: await resolveProxy(settings, env, secret), row };
  } catch (e) {
    throw new ExitError(`exit "${row}": ${(e as Error).message}`);
  }
}
