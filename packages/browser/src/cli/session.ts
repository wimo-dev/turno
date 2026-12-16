import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DRY_RUN, type Io, bool, fail, needsAnswer, noInputReason, parseFlags, str, style } from "turno-core/cli";
import { replaceFileSync, tildify } from "turno-core/paths";
import { MIN_PASSPHRASE } from "../sealed.js";
import { type SettingsPlan, importSettingsPlan, recordExportFile } from "../session-export.js";
import type { IdentityPolicy } from "../policy.js";
import { readIdentitySettings } from "../settings.js";
import { type VaultTransfer, type VaultTransferPlan, vaultTransferPlan } from "../vault.js";
import { AGENT_PROXY, optInNotes } from "./identity.js";
import type { Ctx, VaultInput } from "./context.js";
import { terminalInput } from "./vault.js";
import { inAgentSession, refuseInAgentSession } from "./vault-export.js";

/**
 * `export` and `import`: an identity's signed-in session
 * (cookies, localStorage, IndexedDB) and its settings as one file encrypted under a passphrase,
 * with an expiry inside. The passphrase comes from a hidden prompt (asked twice on export) or
 * the first line of stdin, never from a flag. With `--with-vault` the file also carries the
 * identity's vault, so the file and its passphrase together sign in to each of its sites.
 */

const EXPORT_FLAGS = {
  out: { type: "string", short: "o" },
  expires: { type: "string" },
  force: { type: "boolean" },
  "with-vault": { type: "boolean" },
} as const;
const IMPORT_FLAGS = {
  as: { type: "string" },
  "take-policy": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  ...DRY_RUN,
} as const;

const DAY = 24 * 3600_000;

/** `7d`, `36h`: how long an export can be imported. */
export function parseExpiry(text: string): number {
  const m = /^(\d+)\s*(d|h)$/.exec(text.trim());
  const ms = m ? Number(m[1]) * (m[2] === "d" ? DAY : 3600_000) : Number.NaN;
  if (!(ms > 0 && ms <= 90 * DAY))
    return fail(`--expires takes hours or days up to 90d, like 7d or 12h, not "${text}"`);
  return ms;
}

/** How many times export asks for a passphrase on a terminal before it gives up. */
const PASSPHRASE_TRIES = 3;

/**
 * The passphrase: on a terminal a hidden prompt, and on export the length rule up front, the
 * length checked right after the first entry, and the whole question asked again (a few times)
 * when the passphrase is too short or the second entry differs. On a pipe, the first line of
 * stdin, read once.
 */
async function passphrase(
  io: Io,
  input: VaultInput,
  confirm: boolean,
  { subject, program }: { subject: string; program: string },
): Promise<string> {
  const short = `the passphrase needs at least ${MIN_PASSPHRASE} characters`;
  if (input.isTty()) {
    if (noInputReason(io.env))
      needsAnswer(`${subject}${confirm ? "export" : "import"}`, "the passphrase on stdin", {
        env: io.env,
        tty: true,
        program,
      });
    if (!confirm) return await input.hidden("Passphrase (input hidden): ");
    for (let tries = 1; ; tries++) {
      const first = await input.hidden(`Passphrase, ${MIN_PASSPHRASE} characters or more (input hidden): `);
      let problem = short;
      if (first.length >= MIN_PASSPHRASE) {
        if ((await input.hidden("Passphrase again: ")) === first) return first;
        problem = "the passphrases differ";
      }
      if (tries >= PASSPHRASE_TRIES) return fail(`${problem}; nothing was written`);
      io.err(`${problem}; try again`);
    }
  }
  const line = (await input.stdin()).split(/\r?\n/)[0] ?? "";
  if (confirm && line.length < MIN_PASSPHRASE) return fail(`${short} (the first line of stdin); nothing was written`);
  return line;
}

/**
 * Write the export with mode 600. With `force` an existing file is replaced by a new one (a
 * temporary file of its own name, renamed over it), so it never keeps the old file's mode; the
 * temporary file is removed when anything fails. Without it, an existing file is refused (EEXIST).
 */
function writeSealed(file: string, sealed: string, force: boolean): void {
  if (!force) {
    writeFileSync(file, sealed, { mode: 0o600, flag: "wx" });
    return;
  }
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, sealed, { mode: 0o600, flag: "wx" });
    replaceFileSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const STORAGE_STATE_FLAGS = { out: { type: "string", short: "o" }, force: { type: "boolean" } } as const;

/**
 * `storage-state <id> --out <file>`: the identity's cookies and site storage as Playwright's
 * storage state, unmasked and unencrypted, for the person's own tools. Only from their terminal:
 * an agent session is refused, as no MCP tool returns these values unmasked. Written with mode 600.
 */
export async function storageState(c: Ctx, args: string[], io: Io): Promise<number> {
  const command = `${c.names.subject}storage-state`;
  if (inAgentSession(io.env))
    return fail(
      `${command} writes session cookies unmasked, so it runs only in your own terminal, not in an agent session`,
    );
  const p = parseFlags(args, STORAGE_STATE_FLAGS, 1);
  const id = p.positionals[0];
  const out = str(p, "out");
  if (!id || !out) return fail(`usage: ${c.names.browser} storage-state <id> --out <file> [--force]`);
  const file = resolve(out);
  const state = await c.api.exportStorageState(id, io.env);
  try {
    writeSealed(file, `${JSON.stringify(state, null, 2)}\n`, bool(p, "force"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST" && !bool(p, "force"))
      return fail(`${tildify(file, io.env)} exists; pass --force to replace it`);
    throw err;
  }
  io.out(
    `wrote the storage state of "${id}" (${state.cookies.length} cookies, storage of ${state.origins.length} sites) to ${tildify(file, io.env)}`,
  );
  io.out(style(io).note("warn", "its values are not masked or encrypted: whoever reads the file is signed in as you"));
  return 0;
}

export async function exportSession(c: Ctx, args: string[], io: Io): Promise<number> {
  const mod = c.api;
  const input = c.deps.input ?? terminalInput;
  const p = parseFlags(args, EXPORT_FLAGS, 1);
  const id = p.positionals[0];
  if (!id) return fail(`usage: ${c.names.browser} export <id> --out <file> [--expires 7d] [--force] [--with-vault]`);
  mod.assertIdentityId(id);
  if (!mod.identityExists(id, io.env)) return fail(`browser identity "${id}" does not exist`);
  const out = str(p, "out");
  if (!out) return fail("give the file to write with --out (for example --out school.session)");
  const expiresInMs = parseExpiry(str(p, "expires") ?? "7d");
  const file = resolve(out);
  const withVault = bool(p, "with-vault");
  // Every value of the vault, keys included: never from an agent session, whatever stdin holds.
  if (withVault) refuseInAgentSession(`${c.names.subject}export --with-vault`, io.env);
  if (withVault)
    io.err(
      style(io).note(
        "warn",
        `--with-vault puts every value of the vault of "${id}" in the file (passwords, TOTP secrets, passkeys): the file and its passphrase together sign in to each of its sites. Keep them apart, and delete the file once it is imported.`,
      ),
    );
  const secret = await passphrase(io, input, true, c.names);
  const { sealed, summary, vaultNotes } = await mod.exportSession(id, {
    passphrase: secret,
    expiresInMs,
    withVault,
    env: io.env,
  });
  try {
    writeSealed(file, sealed, bool(p, "force"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST" && !bool(p, "force"))
      return fail(`${tildify(file, io.env)} exists; pass --force to replace it`);
    throw err;
  }
  try {
    recordExportFile(id, file, io.env);
  } catch (err) {
    // Only a hint for remove, which deletes the exports it knows of: say it, and go on.
    io.err(`note: remove will not know of this export: ${(err as Error).message}`);
  }
  io.out(
    `exported the session of "${id}" (${summary.cookies} cookies, storage of ${summary.origins} sites) to ${tildify(file, io.env)}`,
  );
  const vault = summary.vault
    ? `the vault (${summary.vault.sites} site${summary.vault.sites === 1 ? "" : "s"}, ${summary.vault.passkeys} passkey${summary.vault.passkeys === 1 ? "" : "s"})`
    : "no vault credentials";
  io.out(
    `it can be imported until ${summary.expiresAt}; it holds ${summary.settings ? "the identity's settings and " : ""}${vault}`,
  );
  for (const site of vaultNotes?.missing ?? [])
    io.out(style(io).note("warn", `left out ${site}: its credentials are missing from the secret store`));
  for (const site of vaultNotes?.withoutPasskeys ?? [])
    io.out(
      style(io).note(
        "warn",
        `left out the passkeys of ${site}: the identity's policy has "passkey" in its disabled list`,
      ),
    );
  if (summary.vault)
    io.out(
      `Both copies of each passkey now sign in. Delete ${tildify(file, io.env)} once it is imported: with its passphrase it signs in to every site in it.`,
    );
  return 0;
}

export async function importSession(c: Ctx, args: string[], io: Io): Promise<number> {
  const mod = c.api;
  const deps = c.deps;
  const input = c.deps.input ?? terminalInput;
  const p = parseFlags(args, IMPORT_FLAGS, 1);
  const path = p.positionals[0];
  if (!path) return fail(`usage: ${c.names.browser} import <file> [--as <id>] [--take-policy] [--yes] [--dry-run]`);
  let text: string;
  try {
    text = readFileSync(resolve(path), "utf8");
  } catch {
    return fail(`cannot read ${path}`);
  }
  const as = str(p, "as");
  if (as) mod.assertIdentityId(as);
  const takePolicy = bool(p, "take-policy");
  const secret = await passphrase(io, input, false, c.names);
  // Read once: the import below takes this instead of deriving the key a second time.
  const opened = await mod.readSessionExport(text, secret);
  const { payload, summary } = opened;
  const id = as ?? summary.identity;
  const exists = mod.identityExists(id, io.env);
  const holds = summary.settings
    ? `${summary.cookies} cookies, the storage of ${summary.origins} sites and its settings`
    : `${summary.cookies} cookies and the storage of ${summary.origins} sites`;
  const vault = (payload as { vault?: VaultTransfer }).vault;
  const vaultSites = Object.keys(vault?.sites ?? {});
  const withVault = vault !== undefined;
  const what = `${holds}${withVault ? `, and the vault (${vaultSites.length} site${vaultSites.length === 1 ? "" : "s"})` : ""}, exported from "${summary.identity}" on ${summary.createdAt}`;
  const exported = (payload as { settings?: Record<string, unknown> }).settings;
  const plan = exported ? importSettingsPlan(exported, id, io.env, { takePolicy }) : undefined;
  const dryRun = bool(p, "dry-run");
  // What the vault does here, under the policy the identity has once the settings apply: the
  // same filter and merge as the import itself.
  let vaultPlan: VaultTransferPlan | undefined;
  if (vault) {
    const patch = plan?.patch as Record<string, unknown> | undefined;
    const policy =
      patch && "policy" in patch
        ? ((patch.policy ?? undefined) as IdentityPolicy | undefined)
        : exists
          ? readIdentitySettings(id, io.env)?.policy
          : undefined;
    vaultPlan = await vaultTransferPlan(id, vault, { env: io.env, policy });
  }
  if (dryRun)
    io.out(`(dry run) would ${exists ? "replace the session of" : "create"} browser identity "${id}" with ${what}`);
  if (plan) {
    for (const line of planLines(plan, dryRun ? "would change" : "changes")) io.out(line);
    for (const note of optInNotes(c, id, plan.patch)) io.out(style(io).note("warn", note));
  }
  if (vaultPlan) for (const line of vaultPlanLines(vaultPlan, dryRun ? "would" : "will")) io.out(line);
  if (dryRun) return 0;
  // A person says yes before an import replaces sign-ins, or changes a setting that sends data
  // elsewhere or lets the agent do more, even on a new identity.
  const risky = plan?.risky ?? [];
  if (risky.includes("proxy") && inAgentSession(io.env)) return fail(`import changes the proxy: ${AGENT_PROXY}`);
  if ((exists || risky.length) && !bool(p, "yes")) {
    const why = risky.length ? ` (it changes ${risky.join(", ")})` : "";
    if (!deps.interactive(io))
      needsAnswer(`${c.names.subject}import${exists ? " into an existing identity" : ""}${why}`, "--yes", {
        env: io.env,
        program: c.names.program,
      });
    const replaced = [plan ? "settings" : "", withVault ? "the vault sites it holds" : ""].filter(Boolean);
    const question = exists
      ? `Replace the cookies, site storage${replaced.length ? `, ${replaced.join(" and ")}` : ""} of "${id}"? Its current sign-ins are lost. [y/N] `
      : `Create "${id}" with these settings${why}? [y/N] `;
    if (!(await deps.confirm(question, io))) {
      io.out("nothing imported");
      return 1;
    }
  }
  const done = await mod.importSession(text, {
    passphrase: secret,
    opened,
    ...(as ? { as } : {}),
    takePolicy,
    ...(plan ? { settingsPlan: plan } : {}),
    env: io.env,
  });
  io.out(`${done.created ? "created" : "replaced the session of"} browser identity "${done.identity}" with ${what}`);
  const restored = done.vaultRestored;
  if (restored) {
    if (restored.added.length) io.out(`vault sites restored: ${restored.added.join(", ")}`);
    if (restored.replaced.length) io.out(`vault sites replaced: ${restored.replaced.join(", ")}`);
    if (restored.kept.length) io.out(`passkeys kept here, which the export does not hold: ${restored.kept.join(", ")}`);
    for (const why of restored.skipped) io.out(style(io).note("warn", `not restored: ${why}`));
    io.out(
      `${path} holds the vault's values: delete it now that it is imported. Both copies of each passkey now sign in.`,
    );
  }
  const applied = done.settingsPlan;
  if (!applied) {
    io.out(
      `the export holds no settings (an older ${c.names.program} made it): "${done.identity}" keeps its own; change them with ${c.names.identity("set", done.identity)}`,
    );
    return 0;
  }
  if (!applied.changes.length) return 0;
  io.out(`updated identity.json of "${done.identity}"; the next Chrome start of browser-${done.identity} uses it`);
  return 0;
}

/**
 * What an import does to the vault here: the sites it adds, the ones it replaces (the export's
 * username, password and TOTP secret win; this machine's passkeys that the export does not hold
 * stay, by label) and what it leaves out. Never a value.
 */
function vaultPlanLines(plan: VaultTransferPlan, verb: string): string[] {
  const lines: string[] = [];
  if (plan.added.length) lines.push(`vault sites it ${verb} add: ${plan.added.join(", ")}`);
  for (const r of plan.replaced)
    lines.push(
      `vault site ${r.site} is here already: the export's username, password and TOTP secret ${verb} replace this machine's, the origins of both are kept${r.keeps.length ? `, and its passkeys here that the export does not hold stay (${r.keeps.map((l) => `"${l}"`).join(", ")})` : ""}`,
    );
  for (const why of plan.skipped) lines.push(`it ${verb} not restore ${why}`);
  if (!lines.length) lines.push("the vault it holds has no sites");
  return lines;
}

/**
 * A value of identity.json in one line, cut short past 80 characters unless `full`: a risky
 * value is always shown whole, so nothing in it (an endpoint after a long model name) is hidden
 * from the person who confirms it. identity.json never holds a secret.
 */
function shown(value: unknown, full: boolean): string {
  if (value === undefined) return "(not set)";
  const text = JSON.stringify(value);
  return !full && text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** Each change of a settings plan with its old and new value, then what it leaves out and why. */
function planLines(plan: SettingsPlan, verb: string): string[] {
  const lines = plan.changes.length ? [`settings it ${verb}:`] : ["the settings it holds change nothing here"];
  for (const ch of plan.changes) {
    const full = plan.risky.includes(ch.key);
    lines.push(`  ${ch.key}: ${shown(ch.from, full)} -> ${shown(ch.to, full)}`);
  }
  for (const { key, why } of plan.leftOut) lines.push(`left out ${key}: ${why}`);
  return lines;
}
