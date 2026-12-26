import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFileSync } from "turno-core/paths";

/**
 * Chrome does not call password services from an identity's profile: after a sign-in form is sent,
 * Chrome would otherwise check the username and password with a Google service, and offer to save
 * them. Two of Chrome's preferences turn both off; no page script can read either:
 *
 * - the one under `profile`: the check with Google after a sign-in form is sent.
 * - `credentials_enable_service`: the offer to save. Chrome still fills the passwords the profile
 *   already keeps (measured with Chrome 159).
 *
 * Chrome keeps its preferences in `<profile folder>/Preferences` and writes the whole file again
 * when it exits, so they are set before every launch, in `Default` and in every other profile
 * folder that has the file; every other key stays as Chrome left it.
 */
const PASSWORD_PREFS = { credentials_enable_service: false, "profile.password_manager_leak_detection": false };

/**
 * Sets the preferences above in every profile folder of `userDataDir` before Chrome starts, and
 * hands the `Default` folder's to `editDefault` in the same pass (`window-color.ts`); the step it
 * returns runs once that file is written.
 */
export function quietPasswordServices(
  userDataDir: string,
  editDefault?: (prefs: Record<string, unknown>) => (() => void) | undefined,
): void {
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const folders = new Set(["Default"]);
  for (const entry of readdirSync(userDataDir, { withFileTypes: true }))
    if (entry.isDirectory() && existsSync(join(userDataDir, entry.name, "Preferences"))) folders.add(entry.name);
  for (const folder of folders) {
    const file = join(userDataDir, folder, "Preferences");
    let prefs: Record<string, unknown> = {};
    if (existsSync(file)) {
      let read: unknown;
      let why: string | undefined;
      try {
        read = JSON.parse(readFileSync(file, "utf8"));
      } catch (err) {
        why = (err as Error).message;
      }
      if (why === undefined && (typeof read !== "object" || read === null || Array.isArray(read)))
        why = `it holds ${Array.isArray(read) ? "an array" : read === null ? "null" : `a ${typeof read}`}, not an object`;
      if (why !== undefined)
        throw new Error(
          `Chrome's preferences in ${file} cannot be used (${why}): move the file aside, and Chrome writes a new one with its defaults at the next start; the rest of the profile stays`,
        );
      prefs = read as Record<string, unknown>;
    }
    for (const [path, value] of Object.entries(PASSWORD_PREFS)) {
      const keys = path.split(".");
      let at = prefs;
      for (const key of keys.slice(0, -1)) {
        if (typeof at[key] !== "object" || at[key] === null) at[key] = {};
        at = at[key] as Record<string, unknown>;
      }
      at[keys.at(-1)!] = value;
    }
    const afterWrite = folder === "Default" ? editDefault?.(prefs) : undefined;
    mkdirSync(join(userDataDir, folder), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(prefs), { mode: 0o600 });
    replaceFileSync(tmp, file);
    afterWrite?.();
  }
}
