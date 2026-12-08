import { createPrivateKey, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SecretStore } from "turno-core/secrets";
import { MIN_PASSPHRASE } from "./sealed.js";
import { sealBitwardenExport } from "./bitwarden-crypto.js";
import type { PasskeyExportFormat } from "./passkey-import.js";
import { readIdentitySettings } from "./settings.js";
import {
  type PasskeyCredential,
  type PasskeyRemoval,
  VaultError,
  readCredential,
  rpIdCovers,
  vaultSite,
} from "./vault.js";

/**
 * `vault passkey export`: a site's passkeys out of the vault, in the formats `vault passkey import`
 * reads, for a password manager. A person's command only: no MCP tool calls it.
 *
 * - **bitwarden**: Bitwarden's password-protected JSON export (`bitwarden-crypto.ts`), one login
 *   item per passkey with the site's username and origins, and its password with `withPassword`.
 *   One item per passkey because Bitwarden signs in with the first passkey of an item only.
 * - **keepassxc**: KeePassXC's `.passkey` file, one per passkey, in the clear: the caller has the
 *   person agree first. Files are written with mode 600 and never over an existing file.
 *
 * Revoked passkeys are left out unless named by their label. Nothing here prints, logs or puts a
 * key in an error.
 */

export interface PasskeyExportOptions {
  which: PasskeyRemoval;
  format: PasskeyExportFormat;
  /** bitwarden: the file to write; keepassxc: the folder the `.passkey` files go to. */
  to: string;
  /** bitwarden: the export's password (12 characters or more), asked once the export can go ahead. */
  password?: () => Promise<string>;
  /** bitwarden: put the site's password in the login items too. */
  withPassword?: boolean;
  /** Every check of a real export (policy, site, passkeys, files there), then nothing written or asked. */
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  store?: SecretStore;
  now?: Date;
}

/** What an export wrote: the files, the passkeys in them, and the revoked ones left out. Never a value. */
export interface PasskeyExport {
  files: string[];
  exported: { label: string; rpId: string }[];
  /** Labels of revoked passkeys left out (`--all`). */
  revoked: string[];
  /** bitwarden with `withPassword`: whether the site had a password to put in. */
  password?: boolean;
}

/** base64 to base64url without padding, as Bitwarden and KeePassXC write binary values. */
const url64 = (b64: string) => Buffer.from(b64, "base64").toString("base64url");

/** A credential ID as Bitwarden writes one: a GUID for 16 bytes, else `b64.` and base64url. */
function bitwardenCredentialId(b64: string): string {
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length !== 16) return `b64.${bytes.toString("base64url")}`;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The origin a passkey's item points at: the first of the site's that its relying party covers. */
function originFor(p: PasskeyCredential, origins: readonly string[]): string {
  return origins.find((o) => rpIdCovers(p.rpId, new URL(o).hostname)) ?? origins[0]!;
}

/** The unencrypted Bitwarden JSON export of these passkeys, which `sealBitwardenExport` then encrypts. */
function bitwardenJson(
  site: string,
  origins: readonly string[],
  passkeys: readonly PasskeyCredential[],
  login: { username?: string; password?: string },
  now: string,
): string {
  const items = passkeys.map((p) => ({
    id: randomUUID(),
    organizationId: null,
    folderId: null,
    type: 1,
    reprompt: 0,
    name: passkeys.length > 1 ? `${site} (${p.label})` : site,
    notes: null,
    favorite: false,
    fields: [],
    passwordHistory: [],
    creationDate: p.created,
    revisionDate: now,
    login: {
      uris: origins.map((uri) => ({ match: null, uri })),
      username: login.username ?? p.userName ?? null,
      password: login.password ?? null,
      totp: null,
      fido2Credentials: [
        {
          credentialId: bitwardenCredentialId(p.credentialId),
          keyType: "public-key",
          keyAlgorithm: "ECDSA",
          keyCurve: "P-256",
          keyValue: url64(p.privateKey),
          rpId: p.rpId,
          userHandle: p.userHandle ? url64(p.userHandle) : null,
          userName: p.userName ?? null,
          counter: String(Math.max(p.signCount, 0)),
          rpName: p.rpId,
          userDisplayName: p.displayName ?? null,
          discoverable: String(p.discoverable),
          creationDate: p.created,
        },
      ],
    },
    collectionIds: null,
  }));
  return JSON.stringify({ encrypted: false, folders: [], items }, null, "  ");
}

/** KeePassXC's `.passkey` file of one passkey. */
function keepassxcJson(p: PasskeyCredential, origins: readonly string[], username: string | undefined): string {
  const pem = createPrivateKey({ key: Buffer.from(p.privateKey, "base64"), format: "der", type: "pkcs8" })
    .export({ format: "pem", type: "pkcs8" })
    .toString();
  return `${JSON.stringify(
    {
      relyingParty: p.rpId,
      url: originFor(p, origins),
      username: p.userName ?? username ?? "",
      credentialId: url64(p.credentialId),
      userHandle: p.userHandle ? url64(p.userHandle) : "",
      privateKey: pem,
    },
    null,
    4,
  )}\n`;
}

/** Names Windows keeps for devices, with any extension: a file cannot have one. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A file name from a label: letters, digits and a few marks, the rest as "-", and a "_" before a
 * name Windows keeps for a device (`con`, `nul`, `com1` and the like).
 */
function passkeyFileName(label: string, taken: ReadonlySet<string>): string {
  const cleaned =
    label
      .replace(/[^A-Za-z0-9 ._@()-]+/g, "-")
      .replace(/^[.\s-]+|[.\s]+$/g, "")
      .slice(0, 80) || "passkey";
  const base = WINDOWS_RESERVED.test(cleaned.split(".")[0]!.trim()) ? `_${cleaned}` : cleaned;
  let name = `${base}.passkey`;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n}).passkey`;
  return name;
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes each file with mode 600, never over one. When one fails, the ones written go again, and
 * so does the one being written, unless it failed because a file was there (EEXIST): that one is
 * someone else's.
 */
function writeNew(files: { path: string; text: string }[]): void {
  const written: string[] = [];
  let current: string | undefined;
  try {
    for (const f of files) {
      current = f.path;
      writeFileSync(f.path, f.text, { mode: 0o600, flag: "wx" });
      written.push(f.path);
      current = undefined;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    for (const path of written) rmSync(path, { force: true });
    if (current && code !== "EEXIST") rmSync(current, { force: true });
    throw new VaultError(
      code === "EEXIST"
        ? "a file appeared where the export writes; nothing was written"
        : `cannot write the export: ${code ?? "error"}; nothing was written`,
    );
  }
}

/** Writes a site's passkeys to `to` in `format`; see the module comment. */
export async function vaultExportPasskeys(
  id: string,
  site: string,
  options: PasskeyExportOptions,
): Promise<PasskeyExport> {
  const env = options.env ?? process.env;
  if (options.format !== "bitwarden" && options.format !== "keepassxc")
    throw new VaultError(`--format takes bitwarden or keepassxc, not "${String(options.format)}"`);
  if (readIdentitySettings(id, env)?.policy?.disabled?.includes("passkey"))
    throw new VaultError(`identity "${id}" has "passkey" in its policy's disabled list: its passkeys are not exported`);
  const found = vaultSite(id, site, env);
  if (!found) throw new VaultError(`"${site}" is not in the vault of identity "${id}"`);
  if (options.format === "keepassxc" && options.withPassword)
    throw new VaultError("--with-password is for bitwarden: a KeePassXC passkey file holds no password");
  const credential = await readCredential(id, site, { env, ...(options.store ? { store: options.store } : {}) });
  const all = credential.passkeys ?? [];
  const which = options.which;
  const named = "label" in which ? all.filter((p) => p.label === which.label) : all.filter((p) => !p.revoked);
  const revoked = "label" in which ? [] : all.filter((p) => p.revoked).map((p) => p.label);
  if (!named.length)
    throw new VaultError(
      "label" in which
        ? `${site} holds no passkey labelled "${which.label}" in identity "${id}" (vault passkey list ${id} ${site})`
        : `${site} holds no passkey to export in identity "${id}"${revoked.length ? ` (${revoked.length} revoked, left out: name one with --label)` : ""}`,
    );
  const to = resolve(options.to);
  const origins = found.site.origins;
  const exported = named.map((p) => ({ label: p.label, rpId: p.rpId }));
  if (options.format === "bitwarden") {
    if (exists(to)) throw new VaultError(`${options.to} exists; export never replaces a file`);
    if (options.dryRun)
      return {
        files: [to],
        exported,
        revoked,
        ...(options.withPassword ? { password: credential.password !== undefined } : {}),
      };
    const password = options.password ? await options.password() : "";
    if (password.length < MIN_PASSPHRASE)
      throw new VaultError(`the export password needs at least ${MIN_PASSPHRASE} characters; nothing was written`);
    const clear = bitwardenJson(
      site,
      origins,
      named,
      {
        ...(credential.username ? { username: credential.username } : {}),
        ...(options.withPassword && credential.password ? { password: credential.password } : {}),
      },
      (options.now ?? new Date()).toISOString(),
    );
    writeNew([{ path: to, text: await sealBitwardenExport(clear, password) }]);
    return {
      files: [to],
      exported,
      revoked,
      ...(options.withPassword ? { password: credential.password !== undefined } : {}),
    };
  }
  if (exists(to) && !statSync(to).isDirectory())
    throw new VaultError(`${options.to} is not a folder: --to names the folder the .passkey files go to`);
  const taken = new Set<string>();
  const paths = named.map((p) => {
    const name = passkeyFileName(p.label, taken);
    taken.add(name.toLowerCase());
    return join(to, name);
  });
  const there = paths.filter(exists);
  if (there.length)
    throw new VaultError(
      `${there.join(", ")} ${there.length === 1 ? "exists" : "exist"}; export never replaces a file, and wrote nothing`,
    );
  if (options.dryRun) return { files: paths, exported, revoked };
  mkdirSync(to, { recursive: true, mode: 0o700 });
  writeNew(named.map((p, i) => ({ path: paths[i]!, text: keepassxcJson(p, origins, credential.username) })));
  return { files: paths, exported, revoked };
}
