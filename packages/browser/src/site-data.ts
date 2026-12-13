import { readScriptOrigins, scriptOriginsFile, writeScriptOrigins } from "./agent-code.js";
import { withProfile } from "./session-export.js";

/**
 * What `clearSiteData` clears for an origin (`Storage.clearDataForOrigin`'s storage types): its
 * site storage, not its cookies, so a sign-in kept in cookies stays. Chrome keeps its HTTP cache
 * and the names of its storage buckets either way.
 */
const SITE_DATA_TYPES = [
  "file_systems",
  "indexeddb",
  "local_storage",
  "websql",
  "service_workers",
  "cache_storage",
  "shader_cache",
  "interest_groups",
  "shared_storage",
  "storage_buckets",
  "other",
] as const;

/** The origin of an http(s) URL or origin as given, or an error that says what is expected. */
function siteOrigin(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`"${text}" is not a URL; give the site's origin, like https://app.example.com`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error(`"${text}" is not an http or https origin, like https://app.example.com`);
  return url.origin;
}

/** The origins the identity keeps as reached by a script of the agent (`AgentCode.persistTo`). */
export function markedOrigins(id: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return readScriptOrigins(scriptOriginsFile(id, env));
}

export interface ClearedSite {
  origin: string;
  /** The origin was kept as reached by a script of the agent; its mark is gone now. */
  wasMarked: boolean;
}

/**
 * Clears the site storage the identity's profile keeps for each origin (`SITE_DATA_TYPES`:
 * service workers, Cache Storage, IndexedDB, local storage, file systems and the rest) and removes
 * the origin's mark, so browser_login fills its pages again. Its cookies stay, and so do its HTTP
 * cache and the names of its storage buckets, emptied. Opens the profile headless, with the
 * identity's lock: its servers have to be stopped. A page Chrome restored that shows or embeds
 * one of the origins is closed first, so it does not register anything again. The marks are read
 * and written inside the lock, after the clearing: if it fails, they stay.
 */
export async function clearSiteData(
  id: string,
  origins: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClearedSite[]> {
  if (origins.length === 0) throw new Error("name at least one origin to clear");
  const wanted = [...new Set(origins.map(siteOrigin))];
  const file = scriptOriginsFile(id, env);
  // A file that cannot be read stops here, before Chrome starts, with nothing cleared.
  readScriptOrigins(file);
  return await withProfile(id, env, "clear-site", async (ctx) => {
    for (const page of ctx.pages()) {
      const shown = page.frames().some((frame) => {
        try {
          return wanted.includes(new URL(frame.url()).origin);
        } catch {
          return false;
        }
      });
      if (shown) await page.close();
    }
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const cdp = await ctx.newCDPSession(page);
    try {
      for (const origin of wanted)
        await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: SITE_DATA_TYPES.join(",") });
    } finally {
      await cdp.detach().catch(() => undefined);
    }
    const marked = new Set(readScriptOrigins(file));
    const cleared = wanted.map((origin) => ({ origin, wasMarked: marked.has(origin) }));
    for (const origin of wanted) marked.delete(origin);
    writeScriptOrigins(file, marked);
    return cleared;
  });
}
