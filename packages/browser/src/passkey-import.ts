import { createPrivateKey } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { SecretStore } from "turno-core/secrets";
import { BitwardenCryptoError, isPasswordProtected, openBitwardenExport } from "./bitwarden-crypto.js";
import {
  type PasskeyCredential,
  VaultError,
  passkeyMachine,
  plainName,
  rpIdCovers,
  vaultAddPasskey,
  vaultSite,
} from "./vault.js";

/**
 * `vault passkey import`: passkeys from a password manager that exports their private keys, into
 * the vault. The file is read once, here, and never copied, logged or named in an error with its
 * content; the command reminds the person to delete it:
 *
 * - Bitwarden's JSON export, unencrypted or password-protected (`bitwarden-crypto.ts`; the
 *   password comes from `password`, asked only for such a file): each login's `fido2Credentials`
 *   (`keyValue` is the PKCS#8 key in base64url, `credentialId` a GUID or `b64.` and base64url,
 *   `counter` and `discoverable` strings). An account-restricted export only Bitwarden reads.
 * - KeePassXC's passkey export (`.passkey`): `credentialId`, `privateKey` (PEM), `relyingParty`,
 *   `userHandle`, `username`; one object, or a list of them.
 *
 * Only the passkeys whose relying party covers an origin of the site are taken, and only ES256
 * (ECDSA P-256) keys, the kind Chrome's virtual authenticator takes; the others are named by
 * their relying party and user, never their key.
 */

export type PasskeyExportFormat = "bitwarden" | "keepassxc";

/** A passkey read from an export, or why it cannot be used. */
export interface ExportedPasskey {
  rpId: string;
  userName?: string;
  /** Undefined when `problem` says why it cannot be stored. */
  passkey?: Omit<PasskeyCredential, "label" | "created" | "machine">;
  problem?: string;
}

/** Most an export file may weigh: a vault holds a few passkeys, not a whole password manager's attachments. */
const MAX_FILE = 64 * 1024 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** base64url (or base64) to standard base64, or undefined when it is not one. */
function base64(value: string | undefined): string | undefined {
  if (!value || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return bytes.length ? bytes.toString("base64") : undefined;
}

/** A Bitwarden credential ID: a GUID (its 16 bytes), or `b64.` followed by base64url. */
function bitwardenId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    return Buffer.from(value.replace(/-/g, ""), "hex").toString("base64");
  return base64(value.startsWith("b64.") ? value.slice(4) : value);
}

/** A PKCS#8 key (DER bytes or PEM) as base64 DER, or why it is not an ES256 key. Never names the key. */
function es256Key(key: { der: string } | { pem: string }): { key: string } | { problem: string } {
  let parsed: ReturnType<typeof createPrivateKey>;
  try {
    parsed =
      "pem" in key
        ? createPrivateKey({ key: key.pem, format: "pem" })
        : createPrivateKey({ key: Buffer.from(key.der, "base64"), format: "der", type: "pkcs8" });
  } catch {
    return { problem: "its private key is not a PKCS#8 key" };
  }
  const kind = parsed.asymmetricKeyType;
  const curve = parsed.asymmetricKeyDetails?.namedCurve;
  if (kind !== "ec" || curve !== "prime256v1")
    return {
      problem: `only ECDSA P-256 (ES256) passkeys can be used, and this one is ${kind === "ec" ? `ECDSA on ${curve}` : (kind ?? "of an unknown kind")}`,
    };
  return { key: parsed.export({ format: "der", type: "pkcs8" }).toString("base64") };
}

function entry(
  fields: {
    credentialId: string | undefined;
    rpId: string | undefined;
    key: { der: string } | { pem: string } | undefined;
    userHandle: string | undefined;
    userName: string | undefined;
    displayName: string | undefined;
    signCount: number;
    discoverable: boolean;
  },
  out: ExportedPasskey[],
): void {
  const rpId = fields.rpId?.toLowerCase();
  if (!rpId) return;
  const userName = plainName(fields.userName);
  const displayName = plainName(fields.displayName);
  const named = { rpId, ...(userName ? { userName } : {}) };
  if (!fields.credentialId) {
    out.push({ ...named, problem: "its credential ID is not base64" });
    return;
  }
  if (!fields.key) {
    out.push({ ...named, problem: "it has no private key" });
    return;
  }
  const key = es256Key(fields.key);
  if ("problem" in key) {
    out.push({ ...named, problem: key.problem });
    return;
  }
  const userHandle = base64(fields.userHandle);
  if (fields.userHandle !== undefined && (!userHandle || userHandle.length > 100)) {
    out.push({ ...named, problem: "its user handle is not base64 of at most 64 bytes" });
    return;
  }
  out.push({
    ...named,
    passkey: {
      credentialId: fields.credentialId,
      rpId,
      privateKey: key.key,
      ...(userHandle ? { userHandle } : {}),
      discoverable: fields.discoverable,
      signCount: fields.signCount,
      ...(named.userName ? { userName: named.userName } : {}),
      ...(displayName ? { displayName } : {}),
      backup: { eligible: false, state: false },
      origin: "imported",
    },
  });
}

/** The passkeys of an export's text. Throws a VaultError that never quotes the text. */
export function parsePasskeyExport(text: string, format: PasskeyExportFormat): ExportedPasskey[] {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new VaultError(
      `the file is not ${format === "bitwarden" ? "a Bitwarden JSON export" : "a KeePassXC passkey export"} (it is not JSON)`,
    );
  }
  const out: ExportedPasskey[] = [];
  if (format === "bitwarden") {
    // A password-protected export has `encrypted` and no items (vaultImportPasskeys opens it
    // first), an account-restricted one both, encrypted under the account's key.
    if (isObject(v) && v.encrypted === true)
      throw new VaultError(
        isPasswordProtected(v)
          ? "the file is a password-protected Bitwarden export: give its password"
          : "the file is an account-restricted Bitwarden export, which only that Bitwarden account reads: export it again password-protected, or as unencrypted JSON",
      );
    if (!isObject(v) || !Array.isArray(v.items))
      throw new VaultError("the file is not a Bitwarden JSON export (it has no items)");
    for (const item of v.items) {
      const fido = isObject(item) && isObject(item.login) ? item.login.fido2Credentials : undefined;
      if (!Array.isArray(fido)) continue;
      for (const c of fido) {
        if (!isObject(c)) continue;
        const counter = Number(c.counter ?? 0);
        entry(
          {
            credentialId: bitwardenId(str(c.credentialId)),
            rpId: str(c.rpId),
            key: str(c.keyValue) ? { der: base64(str(c.keyValue)) ?? "" } : undefined,
            userHandle: str(c.userHandle),
            userName: str(c.userName),
            displayName: str(c.userDisplayName),
            signCount: Number.isInteger(counter) && counter >= 0 ? counter : 0,
            discoverable: String(c.discoverable) !== "false",
          },
          out,
        );
      }
    }
  } else {
    const list = Array.isArray(v) ? v : [v];
    if (!list.every((e) => isObject(e) && typeof e.relyingParty === "string"))
      throw new VaultError("the file is not a KeePassXC passkey export (it has no relyingParty)");
    for (const e of list as Record<string, unknown>[]) {
      const pem = str(e.privateKey);
      entry(
        {
          credentialId: base64(str(e.credentialId)),
          rpId: str(e.relyingParty),
          key: pem ? { pem } : undefined,
          userHandle: str(e.userHandle),
          userName: str(e.username),
          displayName: undefined,
          signCount: 0,
          // KeePassXC keeps resident (discoverable) credentials only.
          discoverable: true,
        },
        out,
      );
    }
  }
  return out;
}

/**
 * The unencrypted export inside a password-protected Bitwarden export, with the password
 * `password` gives; any other text as it is (parsePasskeyExport says what it is not).
 */
async function openProtected(text: string, password: (() => Promise<string>) | undefined): Promise<string> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isPasswordProtected(v) || !password) return text;
  try {
    return await openBitwardenExport(v as Record<string, unknown>, await password());
  } catch (error) {
    if (error instanceof BitwardenCryptoError) throw new VaultError(error.message);
    throw error;
  }
}

/** What an import did: the passkeys stored and, for the others, why not (never a value). */
export interface PasskeyImport {
  stored: { label: string; rpId: string }[];
  skipped: string[];
  /** Passkeys of other relying parties in the file, left out. */
  others: number;
}

/** Imports the passkeys of `file` that belong to `site` into the vault. */
export async function vaultImportPasskeys(
  id: string,
  site: string,
  options: {
    file: string;
    format: PasskeyExportFormat;
    /** The password of a password-protected Bitwarden export: called only for one. */
    password?: () => Promise<string>;
    env?: NodeJS.ProcessEnv;
    store?: SecretStore;
    now?: Date;
  },
): Promise<PasskeyImport> {
  const env = options.env ?? process.env;
  if (options.format !== "bitwarden" && options.format !== "keepassxc")
    throw new VaultError(`--format takes bitwarden or keepassxc, not "${String(options.format)}"`);
  const found = vaultSite(id, site, env);
  if (!found)
    throw new VaultError(
      `"${site}" is not in the vault of identity "${id}"; add the site first (vault add, with its sign-in page)`,
    );
  let size: number;
  try {
    size = statSync(options.file).size;
  } catch (error) {
    throw new VaultError(`cannot read ${options.file}: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
  }
  if (size > MAX_FILE) throw new VaultError(`${options.file} is larger than an export of passkeys can be`);
  let text = readFileSync(options.file, "utf8");
  if (options.format === "bitwarden") text = await openProtected(text, options.password);
  const entries = parsePasskeyExport(text, options.format);
  const hosts = found.site.origins.map((o) => new URL(o).hostname);
  const mine = entries.filter((e) => hosts.some((h) => rpIdCovers(e.rpId, h)));
  const result: PasskeyImport = { stored: [], skipped: [], others: entries.length - mine.length };
  const source = options.format === "bitwarden" ? "Bitwarden" : "KeePassXC";
  const now = (options.now ?? new Date()).toISOString();
  for (const e of mine) {
    const who = `${e.rpId}${e.userName ? ` (${e.userName})` : ""}`;
    if (!e.passkey) {
      result.skipped.push(`${who}: ${e.problem}`);
      continue;
    }
    const label = `${source} import${e.userName ? ` (${e.userName})` : ""}`.slice(0, 100).replace(/[\r\n\0]/g, " ");
    try {
      await vaultAddPasskey(
        id,
        site,
        { ...e.passkey, label, machine: passkeyMachine(), created: now },
        { env, ...(options.store ? { store: options.store } : {}) },
      );
      result.stored.push({ label, rpId: e.rpId });
    } catch (error) {
      result.skipped.push(`${who}: ${(error as Error).message}`);
    }
  }
  return result;
}
