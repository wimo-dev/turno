import type { IdentityPolicy } from "./policy.js";
import type { IdentitySettings } from "./settings.js";

/**
 * Consent (identity.json `consent`, format 17): the person who automates their own accounts says
 * so with `turno-browser set <id> --consent full`, refused in an agent session, and the agent stops
 * handing them steps that only protect them from their own agent: it types one-time codes
 * (`typeCodes`) and makes the last click (`lastClick`) itself; a key the file sets wins. The server reads it as it starts; `consent` in the policy's `disabled` forbids it,
 * and the rest of the policy wins over it. It never lifts what keeps vault values, cookies or
 * tokens from the model or another site.
 */

/** True when the identity's consent is on as the server starts: set, and not forbidden by the policy. */
export function consented(settings: IdentitySettings | undefined, policy: IdentityPolicy | undefined): boolean {
  return settings?.consent === "full" && !policy?.disabled?.includes("consent");
}
