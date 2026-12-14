import { parseHostPattern } from "./policy.js";
import { parseDuration } from "./units.js";

/**
 * The `pace` key of identity.json (format 16): a pace for your own sessions on a site, written
 * only by the command line; nothing is paced by default. `budgets`: at most `limit` requests whose
 * URL matches `match` in any `window`; `match` is a host as in `policy.allowedDomains` and an
 * optional path without the query, where `*` matches anything, `/` included. `default`: the least
 * time between two requests the agent drives to one site, give or take `jitter` percent.
 */
export interface PaceSettings {
  budgets?: { match: string; limit: number; window: string }[];
  default?: { interval: string; jitter?: number };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const inRange = (v: unknown, min: number, max: number) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const durationIn = (v: unknown, min: number, max: number) =>
  inRange(typeof v === "string" ? parseDuration(v) : undefined, min, max);

function unknownKeys(v: Record<string, unknown>, allowed: string[], prefix: string, out: string[]): void {
  for (const k of Object.keys(v)) if (!allowed.includes(k)) out.push(`unknown key "${prefix}.${k}"`);
}

/** A match as the CLI stores and compares it: trimmed, its host in lowercase. */
export const paceMatch = (m: string) => m.trim().replace(/^[^/]+/, (host) => host.trim().toLowerCase());

/** Problems with the `pace` key. */
export function paceProblems(p: unknown, engine: string, out: string[]): void {
  if (p === undefined) return;
  if (!isObject(p)) return void out.push('pace must be an object, like { "budgets": [...], "default": {...} }');
  const budgets = p.budgets;
  const seen = new Set<string>();
  if (budgets !== undefined && (!Array.isArray(budgets) || !inRange(budgets.length, 1, 50)))
    out.push("pace.budgets must be a list of 1 to 50 budgets");
  else
    for (const b of (budgets ?? []) as unknown[]) {
      if (!isObject(b) || typeof b.match !== "string") {
        out.push('pace.budgets: each is { "match": "<host/path>", "limit": <n>, "window": "<duration>" }');
        continue;
      }
      const [host, ...path] = b.match.split("/");
      if ("error" in parseHostPattern(host!))
        out.push(`pace: "${b.match}" is not a host with an optional path (like "example.com/search/*")`);
      if (/[?#\s]/.test(path.join("/")))
        out.push(`pace: "${b.match}": the path is matched without the query, so it cannot have "?", "#" or spaces`);
      if (/\/\/|\\/.test(`/${path.join("/")}`))
        out.push(
          `pace: "${b.match}": a path with // or \\ is almost always a typo; write the path as the browser shows it`,
        );
      if (seen.size === seen.add(paceMatch(b.match)).size) out.push(`pace: two budgets have the match "${b.match}"`);
      if (!inRange(b.limit, 1, 10_000))
        out.push(`pace: the limit of "${b.match}" must be a whole number from 1 to 10000`);
      if (!durationIn(b.window, 1_000, 24 * 3_600_000))
        out.push(`pace: the window of "${b.match}" must be a duration from "1s" to "24h", like "1m"`);
      unknownKeys(b, ["match", "limit", "window"], "pace.budgets[]", out);
    }
  const d = p.default;
  if (d !== undefined) {
    if (!isObject(d) || !durationIn(d.interval, 0, 10 * 60_000))
      out.push('pace.default.interval must be a duration from "0" to "10m", like "3s"');
    if (isObject(d) && d.jitter !== undefined && !inRange(d.jitter, 0, 100))
      out.push("pace.default.jitter must be a whole percent from 0 to 100");
    if (isObject(d)) unknownKeys(d, ["interval", "jitter"], "pace.default", out);
  }
  unknownKeys(p, ["budgets", "default"], "pace", out);
  if (engine === "lightpanda") out.push('pace does not go with engine "lightpanda": read mode is not paced');
}

/** A pace in a few words, for `show`. */
export function describePace(p: PaceSettings): string {
  const parts = (p.budgets ?? []).map((b) => `${b.match} at most ${b.limit} per ${b.window}`);
  const d = p.default;
  if (d)
    parts.push(`at least ${d.interval}${d.jitter ? ` (±${d.jitter}%)` : ""} between the agent's requests to one site`);
  return parts.join("; ");
}
