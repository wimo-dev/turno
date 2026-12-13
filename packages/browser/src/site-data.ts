import { readScriptOrigins, scriptOriginsFile, writeScriptOrigins } from "./agent-code.js";
import { withProfile } from "./session-export.js";

/**
 * What `clearSiteData` clears for an origin: everything Chrome keeps for it except its cookies,
 * so a sign-in kept in cookies stays (`Storage.clearDataForOrigin`'s storage types).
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
 * Clears the data the identity's profile keeps for each origin except its cookies (service
 * workers, caches, IndexedDB, local storage and the rest of `SITE_DATA_TYPES`) and removes the
 * origin's mark, so browser_login fills its pages again. Opens the profile headless, with the
 * identity's lock: its servers have to be stopped. A page of one of the origins that Chrome
 * restored is closed first, so it does not register anything again.
 */
export async function clearSiteData(
  id: string,
  origins: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClearedSite[]> {
  if (origins.length === 0) throw new Error("name at least one origin to clear");
  const wanted = [...new Set(origins.map(siteOrigin))];
  const file = scriptOriginsFile(id, env);
  // Read before Chrome starts: a file that cannot be read stops here, with nothing cleared.
  const marked = new Set(readScriptOrigins(file));
  await withProfile(id, env, "clear-site", async (ctx) => {
    for (const page of ctx.pages()) {
      let pageOrigin: string | undefined;
      try {
        pageOrigin = new URL(page.url()).origin;
      } catch {
        pageOrigin = undefined;
      }
      if (pageOrigin && wanted.includes(pageOrigin)) await page.close();
    }
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const cdp = await ctx.newCDPSession(page);
    try {
      for (const origin of wanted)
        await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: SITE_DATA_TYPES.join(",") });
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  });
  const cleared = wanted.map((origin) => ({ origin, wasMarked: marked.has(origin) }));
  for (const origin of wanted) marked.delete(origin);
  writeScriptOrigins(file, marked);
  return cleared;
}
