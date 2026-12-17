import { type ExitProxy, exitPoint } from "./exit-geo.js";
import type { Permissions } from "./permissions.js";

/**
 * Where the identity's pages are told they are (identity.json `geolocation`, format 18): fixed
 * coordinates, or `"exit"`, the proxy's exit point (`exit-geo.ts`). It grants nothing; only the
 * person sets it. With `"exit"` and no proxy or no exit point, every site is denied the location:
 * the computer's own would contradict the proxy.
 */
export type Geolocation = { latitude: number; longitude: number; accuracy?: number } | "exit";

const FORM = '"exit" or { "latitude": -90..90, "longitude": -180..180, "accuracy": 1..100000 (m, optional) }';

export function geolocationProblems(v: unknown, out: string[]): void {
  if (v === undefined || v === "exit") return;
  const g = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const within = (n: unknown, lo: number, hi: number) => typeof n === "number" && n >= lo && n <= hi;
  const extra = Object.keys(g).some((k) => k !== "latitude" && k !== "longitude" && k !== "accuracy");
  if (extra || !within(g.latitude, -90, 90) || !within(g.longitude, -180, 180)) out.push(`geolocation must be ${FORM}`);
  else if (g.accuracy !== undefined && !within(g.accuracy, 1, 100_000))
    out.push("geolocation.accuracy must be 1 to 100000 meters");
}

/** `--geolocation <lat>,<lon>[,<accuracy>]|exit|none`: the value to store, null to remove it. */
export function parseGeolocation(text: string): Geolocation | null {
  const t = text.trim().toLowerCase();
  if (t === "none") return null;
  if (t === "exit") return "exit";
  const parts = t.split(",");
  const [latitude, longitude, accuracy] = parts.map((p) => (p.trim() ? Number(p) : Number.NaN));
  if (parts.length < 2 || parts.length > 3 || [latitude, longitude, accuracy].some((n) => Number.isNaN(n)))
    throw new Error(`--geolocation takes <latitude>,<longitude>[,<accuracy in m>], exit or none, not "${text}"`);
  return { latitude: latitude!, longitude: longitude!, ...(accuracy === undefined ? {} : { accuracy }) };
}

/** One line for `show`. */
export function describeGeolocation(g: Geolocation): string {
  return g === "exit"
    ? "where the proxy exits; denied to every site without a proxy or an exit point"
    : `${g.latitude}, ${g.longitude} (within ${g.accuracy ?? 100} m)`;
}

/**
 * What a launch does with the setting: the coordinates for the context, or the permissions with
 * the location denied to every site and why.
 */
export async function launchGeolocation(
  identity: { id: string; env: NodeJS.ProcessEnv },
  geolocation: Geolocation | undefined,
  proxy: ExitProxy | undefined,
  permissions: Permissions | undefined,
): Promise<{ coordinates?: { latitude: number; longitude: number; accuracy: number }; permissions?: Permissions }> {
  if (geolocation === undefined) return { permissions };
  if (geolocation !== "exit") return { coordinates: { accuracy: 100, ...geolocation }, permissions };
  const point = proxy ? await exitPoint(identity, proxy) : { error: "no proxy is in use" };
  if ("latitude" in point) return { coordinates: { ...point, accuracy: 1000 }, permissions };
  process.stderr.write(`turno-browser-mcp: geolocation exit: ${point.error}; every site is denied the location\n`);
  return { permissions: { ...permissions, geolocation: "deny" } };
}

/** Why the stored geolocation does not go with `engine`, or undefined. */
export function geolocationEngineClash(engine: string, geolocation: unknown): string | undefined {
  if (geolocation === undefined || engine === "chrome") return undefined;
  const what = engine === "attach" ? "attach mode, where your Chrome reports its own location" : `the ${engine} engine`;
  return `identity.json geolocation does not go with ${what}: only the Chrome turno launches sets it. Remove it (turno-browser set <id> --geolocation none) or let turno launch Chrome.`;
}

/** Why `tool` is refused for an identity with a geolocation: code there can grant it to any site. */
export function geolocationToolRefusal(tool: string, id: string, geolocation: unknown): string | undefined {
  if (tool !== "browser_run_code_unsafe" || geolocation === undefined) return undefined;
  return `browser_run_code_unsafe is refused while identity "${id}" has a geolocation: code run there could grant any site the location, or open a context without it. turno-browser set ${id} --geolocation none, from your own terminal, lifts it.`;
}

/**
 * Why a Chrome with a geolocation is not launched in this server: code `browser_run_code_unsafe`
 * ran before it was set can have changed what Chrome is told, and it lasts as long as the server.
 */
export function geolocationLaunchRefusal(id: string, geolocation: unknown, codeRan: boolean): string | undefined {
  if (!codeRan || geolocation === undefined) return undefined;
  return `identity "${id}" has a geolocation, and browser_run_code_unsafe ran earlier in this server: code run there can grant any site the location in every Chrome this server opens, so none is opened. Restart the server (end the agent session, or reconnect the MCP server) to use the identity, or lift it with turno-browser set ${id} --geolocation none, from your own terminal.`;
}
