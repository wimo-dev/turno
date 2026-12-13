import { randomBytes } from "node:crypto";
import { type FSWatcher, readFileSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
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

function maxBrowsers(env: NodeJS.ProcessEnv): number | undefined {
  const v = env.TURNO_BROWSER_MAX_BROWSERS;
  if (!v) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`TURNO_BROWSER_MAX_BROWSERS must be a whole number, 1 or more, not "${v}"`);
  return n;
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
  const max = maxBrowsers(env);
  if (max === undefined) return () => {};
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
      if (running.length + ahead < max) break;
      const who = running.map((e) => e.label || "a browser").join(", ");
      const queue = ahead > 0 ? `, ${ahead} ahead of it` : "";
      const message = `${running.length} of ${max} browsers run (TURNO_BROWSER_MAX_BROWSERS): ${who}; this launch waits for one to close${queue}`;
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
