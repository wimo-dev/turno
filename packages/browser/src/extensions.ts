import { basename, isAbsolute } from "node:path";
import type { BrowserContext } from "patchright-core";

/**
 * The person's own extensions (identity.json `extensions`, format 18): unpacked Manifest V3
 * folders on this machine, loaded at every launch as the side panel is (`side-panel.ts`), never
 * kept in the profile. Only the person sets them, since one sees every page of the identity;
 * `extensions` in the policy's `disabled` makes a stored list load nothing, and a session export
 * never carries them.
 */

const MAX_EXTENSIONS = 10;

/** Problems with the stored list's shape; Chrome says what is wrong with a folder at launch. */
export function extensionProblems(v: unknown, out: string[]): void {
  if (v === undefined) return;
  if (!Array.isArray(v) || v.some((d) => typeof d !== "string" || !isAbsolute(d)))
    out.push("extensions must be a list of absolute folder paths");
  else if (v.length > MAX_EXTENSIONS) out.push(`extensions holds at most ${MAX_EXTENSIONS} folders`);
  else if (new Set(v).size !== v.length) out.push("extensions names a folder twice");
}

/** The folders a launch loads: none when the policy turns extensions off. */
export function extensionsToLoad(settings: { extensions?: string[]; policy?: { disabled?: string[] } } | undefined) {
  return settings?.policy?.disabled?.includes("extensions") ? [] : (settings?.extensions ?? []);
}

/**
 * Loads each folder into the launched Chrome over the protocol (`Extensions.loadUnpacked`, which
 * needs `--enable-unsafe-extension-debugging`). Throws, naming the extension and Chrome's reason,
 * when one does not load: going on without an extension the person asked for would hide it.
 */
export async function loadExtensions(context: BrowserContext, dirs: readonly string[]): Promise<void> {
  if (!dirs.length) return;
  const browser = context.browser();
  if (!browser) throw new Error("the identity's extensions did not load: its browser cannot be reached");
  const cdp = await browser.newBrowserCDPSession();
  try {
    for (const path of dirs)
      await cdp.send("Extensions.loadUnpacked" as never, { path } as never).catch((error: Error) => {
        throw new Error(`Chrome did not load the identity's extension ${basename(path)}: ${error.message}`);
      });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** Why the stored extensions do not go with `engine`, or undefined. */
export function extensionsEngineClash(engine: string, extensions: readonly string[] | undefined): string | undefined {
  if (!extensions?.length || engine === "chrome") return undefined;
  const what = engine === "attach" ? "attach mode, where your Chrome has its own extensions" : `the ${engine} engine`;
  return `identity.json extensions does not go with ${what}: only the Chrome turno launches loads them. Remove them from identity.json or let turno launch Chrome.`;
}
