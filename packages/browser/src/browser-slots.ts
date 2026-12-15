import { randomBytes } from "node:crypto";
import {
  type FSWatcher,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { browserPaths, ensurePrivateDir } from "turno-core/paths";
import { serverAlive } from "./runtime-stats.js";

/**
 * TURNO_BROWSER_MAX_BROWSERS: how many browsers turno-browser runs at once on this machine, across
 * its servers. Each running browser holds a file in <state>/browser/slots named after its process;
 * a launch past the cap leaves a ticket there and waits, first come first served, until a browser
 * closes or its process is gone (a change in the folder wakes it; a backoff up to 2 s notices a
 * process that died without a word). Each file holds its process's start, so a pid the system
 * gave to another process since does not hold a slot (Linux, macOS; on Windows a live pid does).
 */

/** This machine's settings for turno-browser (`host set`): the cap on browsers at once, the load. */
export interface HostSettings {
  maxBrowsers?: number;
  /** A launch is refused while the 1-minute load average is over this. */
  maxLoad?: number;
}

/** host.json, next to the identities: `host set` writes it, every launch reads it. */
export function hostSettingsFile(env: NodeJS.ProcessEnv): string {
  return join(browserPaths(env).browserDir, "host.json");
}

/** What `host set` saved; none when it never ran. A file that is not settings is an error that names it. */
export function readHostSettings(env: NodeJS.ProcessEnv): HostSettings {
  const file = hostSettingsFile(env);
  if (!existsSync(file)) return {};
  let s: HostSettings | undefined;
  try {
    s = JSON.parse(readFileSync(file, "utf8")) as HostSettings;
  } catch {}
  const max = s?.maxBrowsers;
  const load = s?.maxLoad;
  if (
    typeof s !== "object" ||
    s === null ||
    Array.isArray(s) ||
    (max !== undefined && !(Number.isInteger(max) && max >= 1)) ||
    (load !== undefined && !(typeof load === "number" && load > 0))
  )
    throw new Error(
      `${file} does not hold turno-browser's host settings: fix it, or replace it with turno-browser host set`,
    );
  return s;
}

export function writeHostSettings(s: HostSettings, env: NodeJS.ProcessEnv): void {
  ensurePrivateDir(browserPaths(env).browserDir, env);
  // Whole or not at all: a launch reading it meanwhile never sees half a file.
  const tmp = `${hostSettingsFile(env)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, hostSettingsFile(env));
}

/** The cap and where it comes from: TURNO_BROWSER_MAX_BROWSERS wins over `host set`. */
export function maxBrowsers(env: NodeJS.ProcessEnv): { max: number; from: string } | undefined {
  const v = env.TURNO_BROWSER_MAX_BROWSERS;
  if (!v) {
    const max = readHostSettings(env).maxBrowsers;
    return max === undefined ? undefined : { max, from: "host set --max-browsers" };
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`TURNO_BROWSER_MAX_BROWSERS must be a whole number, 1 or more, not "${v}"`);
  return { max: n, from: "TURNO_BROWSER_MAX_BROWSERS" };
}

/** The identity of each browser holding a slot, and how many launches wait for one; none without a cap. */
export function slotCounts(env: NodeJS.ProcessEnv): { holders: string[]; waiting: number } {
  const dir = join(browserPaths(env).state, "browser", "slots");
  const all = existsSync(dir) ? entries(dir) : [];
  return { holders: all.filter((e) => e.slot).map((e) => e.label), waiting: all.filter((e) => !e.slot).length };
}

/** The live slots and tickets, oldest first; a dead process's files are removed. */
function entries(dir: string): { name: string; slot: boolean; label: string }[] {
  const out: { name: string; at: number; slot: boolean; label: string }[] = [];
  for (const name of readdirSync(dir)) {
    const m = /^(slot|wait)-(\d+)-(\d+)-[0-9a-f]+$/.exec(name);
    if (!m) continue;
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue; // released meanwhile
    }
    const [startedAt = "", label = ""] = text.split("\n");
    if (!serverAlive(Number(m[3]), startedAt)) {
      rmSync(join(dir, name), { force: true });
      continue;
    }
    out.push({ name, at: Number(m[2]), slot: m[1] === "slot", label });
  }
  return out.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
}

/**
 * Waits for a slot under the cap (none without one) and holds it for `label`, the identity; returns
 * what gives it back. `onWait` gets a message at each check (`first` on the first), a progress note
 * that keeps a client's timeout from running out. `signal` (the server closing) gives up the place.
 */
export async function browserSlot(
  label: string,
  env: NodeJS.ProcessEnv,
  onWait: (message: string, first: boolean) => void,
  signal?: AbortSignal,
): Promise<() => void> {
  const { maxLoad } = readHostSettings(env);
  const load = loadavg()[0] ?? 0;
  if (maxLoad !== undefined && load > maxLoad)
    throw new Error(
      `BROWSER_LOAD: this machine's 1-minute load is ${load.toFixed(2)}, over the ${maxLoad} that host set --max-load keeps, so the browser does not launch; try again when it is lower, or drop the limit with turno-browser host set --max-load none`,
    );
  if (maxBrowsers(env) === undefined) return () => {};
  const dir = ensurePrivateDir(join(browserPaths(env).state, "browser", "slots"), env);
  const id = `${Date.now()}-${process.pid}-${randomBytes(4).toString("hex")}`;
  const ticket = join(dir, `wait-${id}`);
  const slot = join(dir, `slot-${id}`);
  const release = () => rmSync(slot, { force: true });
  const text = `${new Date(Date.now() - process.uptime() * 1000).toISOString()}\n${label}`;
  writeFileSync(ticket, text);
  // A process that exits while it waits takes its ticket with it.
  const dropTicket = () => rmSync(ticket, { force: true });
  process.once("exit", dropTicket);
  let wake = () => {};
  const abort = () => wake();
  signal?.addEventListener("abort", abort);
  let watcher: FSWatcher | undefined;
  try {
    // Without a watcher (a system out of them) the backoff alone notices a change.
    try {
      watcher = watch(dir, () => wake()).on("error", () => {});
    } catch {}
    for (let delay = 50, first = true; ; delay = Math.min(delay * 2, 2000), first = false) {
      if (signal?.aborted) throw new Error("the server closed while its browser waited for a slot");
      const now = entries(dir);
      const running = now.filter((e) => e.slot);
      const ahead = now.filter((e) => !e.slot).findIndex((e) => e.name === `wait-${id}`);
      // Read again on each pass: host set can change the cap or drop it while a launch waits.
      const cap = maxBrowsers(env);
      if (!cap || running.length + ahead < cap.max) break;
      const { max, from } = cap;
      const who = running.map((e) => e.label || "a browser").join(", ");
      const queue = ahead > 0 ? `, ${ahead} ahead of it` : "";
      const message = `${running.length} of ${max} browsers run (${from}): ${who}; this launch waits for one to close${queue}`;
      onWait(message, first);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        wake = () => resolve(clearTimeout(timer));
      });
    }
    writeFileSync(slot, text);
  } finally {
    signal?.removeEventListener("abort", abort);
    watcher?.close();
    process.off("exit", dropTicket);
    dropTicket();
  }
  process.once("exit", release);
  return () => {
    process.off("exit", release);
    release();
  };
}
