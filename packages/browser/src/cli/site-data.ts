import { Exit, type Io, JSON_FLAG, bool, emit, fail, jsonOutput, parseFlags, style } from "turno-core/cli";
import { clearSiteData, markedOrigins } from "../site-data.js";
import type { Ctx } from "./context.js";

export const SITE_DATA_JSON = jsonOutput(["id", "cleared", "marked"]);

export const SITE_DATA_DETAILS = `browser_login does not fill a page of an origin where a script of the agent ran, a
browser_request_human step there tells the person that the page can read what they type, and an
identity keeps those origins after its servers stop: something a script left installed for a
site, such as a service worker, can stay active after the browser restarts. With no origin,
this lists them. With origins, it opens the identity's profile headless, clears each one's site
storage (service workers, Cache Storage, IndexedDB, local storage, file systems and the rest)
and removes its mark: browser_login fills there again, and a step there no longer says so. Its
cookies stay, so a sign-in kept in them stays, and so do its HTTP cache and the names of its
storage buckets, emptied. Stop the identity's servers first.`;

/** `clear-site <id> [<origin>]... [--json]`. */
export async function siteData(
  c: Ctx,
  args: string[],
  io: Io,
  checkId: (id: string | undefined) => string,
): Promise<number> {
  const p = parseFlags(args, { ...JSON_FLAG }, Number.POSITIVE_INFINITY);
  const id = checkId(p.positionals[0]?.replace(/^browser:/, ""));
  if (!c.api.identityExists(id, io.env))
    return fail(`identity "${id}" does not exist (${c.names.identity("add", id)})`);
  const origins = p.positionals.slice(1);
  const s = style(io);
  const attempt = async <T>(run: () => Promise<T> | T): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      return fail((err as Error).message);
    }
  };
  if (origins.length === 0) {
    const marked = await attempt(() => markedOrigins(id, io.env));
    if (bool(p, "json")) {
      emit(io, p, SITE_DATA_JSON, { id: `browser:${id}`, cleared: [], marked });
      return Exit.ok;
    }
    if (marked.length === 0) io.out(`No origin is marked: browser_login fills every allowed page of "${id}".`);
    else {
      io.out(`browser_login refuses these origins of "${id}", where a script of the agent ran:`);
      for (const origin of marked) io.out(`  ${origin}`);
      io.out(s.muted(`Clear one, cookies kept: ${c.names.identity("clear-site", id)} <origin>`));
    }
    return Exit.ok;
  }
  const busy = c.api.inUseBy(id, io.env);
  if (busy) return fail(`${busy}; stop it first, so its Chrome does not hold the profile`);
  const cleared = await attempt(() => clearSiteData(id, origins, io.env));
  const marked = await attempt(() => markedOrigins(id, io.env));
  if (bool(p, "json")) {
    emit(io, p, SITE_DATA_JSON, { id: `browser:${id}`, cleared, marked });
    return Exit.ok;
  }
  for (const site of cleared)
    io.out(
      `Cleared the site storage of ${site.origin}, cookies kept${site.wasMarked ? "; browser_login fills its pages again" : " (it was not marked)"}.`,
    );
  if (marked.length) io.out(s.muted(`Still marked: ${marked.join(", ")}`));
  return Exit.ok;
}
