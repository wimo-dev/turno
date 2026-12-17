import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import type { BrowserContext } from "patchright-core";

/**
 * The person's own extensions (identity.json `extensions`, format 18): unpacked Manifest V3
 * folders on this machine, loaded at every agent launch (not `login`) as the side panel is
 * (`side-panel.ts`), never kept in the profile. Only the person sets them: one sees every page;
 * `extensions` in the policy's `disabled` makes a stored list load nothing, and a session export
 * never carries them.
 */

export const MAX_EXTENSIONS = 10;

/** Problems with the stored list's shape; Chrome says what is wrong with a folder at launch. */
export function extensionProblems(v: unknown, out: string[]): void {
  if (v === undefined) return;
  if (!Array.isArray(v) || v.some((d) => typeof d !== "string" || !isAbsolute(d)))
    out.push("extensions must be a list of absolute folder paths");
  else if (v.length > MAX_EXTENSIONS) out.push(`extensions holds at most ${MAX_EXTENSIONS} folders`);
  else if (new Set(v).size !== v.length) out.push("extensions names a folder twice");
}

/** Why `dir` is not an unpacked Manifest V3 extension (`set --extension` checks it), or undefined. */
export function extensionFolderProblem(dir: string): string | undefined {
  if (!isAbsolute(dir)) return `the extension folder ${dir} is not an absolute path`;
  let manifest: { manifest_version?: unknown };
  try {
    manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as typeof manifest;
  } catch {
    return existsSync(join(dir, "manifest.json"))
      ? `the manifest.json of ${dir} is not valid JSON`
      : `${dir} has no manifest.json: pass the folder of an unpacked extension`;
  }
  if (manifest.manifest_version !== 3)
    return `${dir} is not a Manifest V3 extension: Chrome no longer runs Manifest V2 extensions`;
  return undefined;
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
  return `identity.json extensions does not go with ${what}: only the Chrome turno launches loads them. Remove them (turno-browser set <id> --no-extensions) or let turno launch Chrome.`;
}
