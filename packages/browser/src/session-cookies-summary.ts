import { readHealth } from "./health.js";
import { readLoginRecord } from "./login.js";
import { readSessionCookieNote, sessionCookieLine, signInHosts, signInOnSessionCookies } from "./session-cookies.js";
import type { IdentitySettings } from "./settings.js";
import { vaultHosts } from "./vault.js";

/** Where an identity signs in: its sign-ins by hand, its vault's sites, its health check. */
export function identitySignInHosts(
  id: string,
  env: NodeJS.ProcessEnv,
  settings: IdentitySettings | undefined,
): string[] {
  const health = (settings?.health || undefined)?.url ?? readHealth(id, env)?.url;
  return signInHosts(readLoginRecord(id, env)?.sites ?? [], vaultHosts(id, env) ?? [], health);
}

/**
 * What `show` and `status` say about an identity's session cookies (`session-cookies.ts`): kept,
 * or the sign-ins (by hand, in the vault, the health check) that ended up on cookies that end
 * when Chrome closes, by the note of the last close, on the `engines` it starts on. Undefined when
 * there is nothing to say.
 */
export function sessionCookieSummary(
  id: string,
  env: NodeJS.ProcessEnv,
  settings: IdentitySettings | undefined,
  browserCommand: string,
  engines: readonly string[],
): ReturnType<typeof sessionCookieLine> {
  const hosts = identitySignInHosts(id, env, settings);
  return sessionCookieLine(
    settings?.keepSessionCookies === true,
    signInOnSessionCookies(readSessionCookieNote(id, env), hosts),
    `${browserCommand} set ${id} --keep-session-cookies true`,
    engines,
  );
}
