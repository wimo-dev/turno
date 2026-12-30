import { fail, type Io } from "turno-core/cli";
import type { Ctx } from "./cli/context.js";
import { inAgentSession } from "./cli/vault-export.js";
import type { CdpConsent, IdentitySettings } from "./settings.js";
import { vaultSite, vaultSummary } from "./vault.js";

const WARNING = 1;

function currentGrant(id: string, settings: Pick<IdentitySettings, "policy"> | undefined, io: Io): CdpConsent {
  const sites = vaultSummary(id, io.env)?.sites;
  if (!sites) return fail("The identity's vault index could not be read.");
  return {
    allow: new Date().toISOString(),
    warning: WARNING,
    named: {
      vaultSites: sites.length,
      passkeys: sites.reduce((count, site) => count + (vaultSite(id, site, io.env)?.site.passkeys ?? 0), 0),
      policy: settings?.policy !== undefined,
    },
  };
}

function showAccess(id: string, grant: CdpConsent, io: Io, full: boolean): void {
  io.err(
    `A program connected through CDP controls the browser for "${id}" and can read its signed-in sessions and site data.`,
  );
  if (full) {
    io.err("It can submit forms, send messages and change account data through the browser.");
    if (grant.named.vaultSites || grant.named.passkeys)
      io.err(`This identity has ${grant.named.vaultSites} vault sites and ${grant.named.passkeys} passkeys.`);
    if (grant.named.policy)
      io.err(
        "When the policy lists allowed domains, the endpoint prevents the program from creating another browser context.",
      );
  }
}

function policyAllows(settings: Pick<IdentitySettings, "policy"> | undefined): void {
  if (settings?.policy?.disabled?.includes("cdp")) fail("The identity's policy turns CDP endpoints off.");
}

export async function authorizeCdp(
  c: Ctx,
  id: string,
  settings: IdentitySettings | undefined,
  yes: boolean,
  io: Io,
): Promise<void> {
  policyAllows(settings);
  if (settings?.cdp === false)
    fail(`CDP is off for "${id}". Use ${c.names.browser} set ${id} --cdp ask to ask each time.`);
  const grant = currentGrant(id, settings, io);
  const prior = settings?.cdp;
  const allowed =
    prior &&
    prior.warning === WARNING &&
    prior.named.vaultSites >= grant.named.vaultSites &&
    prior.named.passkeys >= grant.named.passkeys &&
    (prior.named.policy || !grant.named.policy);
  if (!allowed && inAgentSession(io.env)) fail("Approve CDP access from your own terminal.");
  showAccess(id, grant, io, !allowed);
  if (allowed || yes) return;
  if (!c.deps.interactive(io))
    fail("Approve this CDP endpoint with --yes from your own terminal, or record consent first.");
  if (!(await c.deps.confirm("Open the CDP endpoint?", io))) fail("CDP endpoint declined.");
}

export async function cdpSetting(
  c: Ctx,
  id: string,
  settings: Pick<IdentitySettings, "policy"> | undefined,
  value: string,
  dry: boolean,
  io: Io,
): Promise<CdpConsent | false | null> {
  if (value === "off") return false;
  if (value === "ask") return null;
  if (value !== "allow") return fail("--cdp takes allow, ask or off.");
  policyAllows(settings);
  if (inAgentSession(io.env)) return fail("Record CDP consent from your own terminal.");
  const grant = currentGrant(id, settings, io);
  if (dry) return grant;
  if (!c.deps.interactive(io)) return fail("Record CDP consent in an interactive terminal.");
  showAccess(id, grant, io, true);
  io.err("This choice lets programs and agents open the endpoint without another prompt while consent is current.");
  if (!(await c.deps.confirm("Allow CDP for this identity?", io))) return fail("CDP consent declined.");
  return grant;
}
