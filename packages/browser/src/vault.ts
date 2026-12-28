import { createPrivateKey } from "node:crypto";
import { hostname } from "node:os";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { browserPaths, writePrivateFile, replaceFileSync } from "turno-core/paths";
import { type SecretStore, requireSecretStore } from "turno-core/secrets";
import { IdentityError, assertIdentityId, identityDir } from "./ids.js";
import { type TotpParams, parseTotpSecret, totp } from "./totp.js";
import { names } from "./names.js";
import { Redactor, variantsOf } from "./redact.js";
import type { IdentityPolicy } from "./policy.js";
import { readIdentitySettings } from "./settings.js";

/**
 * The credential vault of a browser identity: a username, a password and optionally
 * a TOTP secret per site, so `browser_login` can fill a sign-in form without the model ever
 * seeing them.
 *
 * - The values live only in the OS secret store (turno-core: the macOS Keychain, the Linux
 *   Secret Service or DPAPI-encrypted files on Windows), one item per site named `turno-browser/vault/<identity>/<site>`, holding one
 *   line of JSON. Nothing here writes a value to a file, a log or an error message.
 * - An index next to identity.json (`<data>/browser/identities/<id>.vault.json`, mode 600) lists
 *   the sites with their origins and whether they have a TOTP secret, plus the identity's submit
 *   policy. It holds no password or secret, so `vault list` never reads the store.
 * - `browser_login` submits the form itself by default (`auto`). The index always carried a
 *   `submit` value, `confirm` when nobody chose, so a choice is marked apart (`submitChosen`):
 *   only a `vault submit` the person ran keeps `confirm`. An older turno-browser ignores the mark
 *   and reads `submit` as before.
 * - A site's origins bind its credentials: `browser_login` fills them only into frames of those
 *   origins, never into whatever page the model happens to be on.
 * - A site may hold passkeys too (`PasskeyCredential`), in the same item: `browser_login` gives
 *   them to Chrome's virtual authenticator for one ceremony (`virtual-authenticator.ts`). The
 *   index counts those not revoked (`passkeys`) and is then written as version 2 (also while a
 *   site has no password), which turno-browser 0.14 refuses ("update turno-browser") instead of
 *   reading the site as one with a password only.
 * - What a sign-in changes about a passkey (its sign count, when it was last used, the site
 *   dropping it, the user name the site gives it) goes to the index (`passkeyState`), written to
 *   a temporary file and renamed over it, never to the secret store: only `vault add` and adding
 *   a passkey write an item, so a sign-in can never lose the password or the keys.
 */

export class VaultError extends IdentityError {
  constructor(message: string) {
    super(message);
    this.name = "VaultError";
  }
}

/** `auto` (the default): browser_login fills and submits. `confirm`: the model clicks sign in itself. */
export type SubmitPolicy = "confirm" | "auto";

export interface VaultSite {
  site: string;
  /** The origins (scheme, host, port) the credentials may be filled into. */
  origins: string[];
  /** A TOTP secret is stored with the credentials. */
  totp: boolean;
  /** A username and password are stored; false on a site that holds passkeys only. */
  password: boolean;
  /** How many passkeys the site holds that it still offers (not revoked); never a value. */
  passkeys: number;
  /** The names of the site's extra fields (a PIN, an account code), in the order they were given; never a value. */
  fields: string[];
  /**
   * Those of `fields` that are a choice (a profile, a branch to pick: `--field <name>:choice`), not a
   * secret. A secret field goes only into a password input and is hidden anywhere in results; a
   * choice goes into a select or a text field and is hidden where it stands as a whole word.
   */
  choices: string[];
  created: string;
  updated: string;
}

/** What sign-ins changed about one stored passkey; never key material. */
interface PasskeyState {
  signCount?: number;
  lastUsed?: string;
  revoked?: true;
  userName?: string;
  displayName?: string;
}

/**
 * A site in the index file: `passkeys` is left out when there are none, and `passkeyState` holds
 * an entry for every passkey of the item, by credential ID.
 */
type IndexSite = Omit<VaultSite, "site" | "passkeys" | "password" | "fields" | "choices"> & {
  /** false on a site that holds passkeys only; left out otherwise. */
  password?: false;
  /** The names of the extra fields; left out when there are none. */
  fields?: string[];
  /** The extra fields that are a choice, not a secret; left out when there are none. */
  choices?: string[];
  passkeys?: number;
  passkeyState?: Record<string, PasskeyState>;
};

/** The index versions this turno-browser reads; it writes 2 only when a site holds a passkey not revoked, or no password. */
type IndexVersion = 1 | 2;

interface VaultIndex {
  version: IndexVersion;
  /** What an older turno-browser reads; this one reads it only with `submitChosen`. */
  submit: SubmitPolicy;
  /** The person chose `submit` with `vault submit`; without it the default (`auto`) applies. */
  submitChosen?: boolean;
  sites: Record<string, IndexSite>;
}

/**
 * A passkey of a site, as Chrome's virtual authenticator holds it (`WebAuthn.Credential`). Its
 * private key is a secret like a password: it lives only in the secret store item and in Chrome's
 * memory during a ceremony, never in a file, a log, a result or an error.
 */
export interface PasskeyCredential {
  /** Base64, as the DevTools protocol gives it. */
  credentialId: string;
  /** The relying party ID it was registered for: a host, or a registrable parent of it. */
  rpId: string;
  /** ECDSA P-256 (ES256) key in PKCS#8, base64: the only kind `WebAuthn.addCredential` takes. */
  privateKey: string;
  /** Base64; absent for a credential that is not discoverable. */
  userHandle?: string;
  /** A resident (discoverable) credential: the site can find it without a username first. */
  discoverable: boolean;
  signCount: number;
  /** user.name and user.displayName as the site set them. */
  userName?: string;
  displayName?: string;
  /** The backup eligibility and state flags (BE, BS) the authenticator reports. */
  backup: { eligible: boolean; state: boolean };
  origin: "registered" | "imported";
  /** What the site and the person know it by, for example "turno work@laptop". */
  label: string;
  /** The machine it was registered or imported on (its host name). */
  machine?: string;
  created: string;
  lastUsed?: string;
  /** The site said it no longer knows this passkey (`signalUnknownCredential`): it is not offered. */
  revoked?: true;
}

/** What the store holds for one site. Never logged, never returned to a model. */
export interface Credential {
  /** Absent on a site that holds passkeys only. */
  username?: string;
  password?: string;
  totp?: TotpParams;
  passkeys?: PasskeyCredential[];
  /** Extra named values the site's sign-in asks for (a PIN, an account code, a profile to choose). */
  fields?: Record<string, string>;
}

export interface VaultOptions {
  env?: NodeJS.ProcessEnv;
  /** The secret store (tests pass a fake); default: this machine's. */
  store?: SecretStore;
  now?: Date;
}

const SITE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
/** The name of an extra field: what `browser_login` takes it by, and looks for in the page. */
const FIELD = /^[a-z][a-z0-9_-]{0,31}$/;
/** Most extra fields one site holds. */
const MAX_FIELDS = 8;
/** Names an extra field cannot take: the values `browser_login` fills already. */
const BUILT_IN_FIELDS = new Set(["username", "password", "code", "totp", "passkey"]);
/** A vault site key, an extra field's name and the names a field cannot take, for checks elsewhere. */
export const VAULT_NAMES = { site: SITE, field: FIELD, builtIn: BUILT_IN_FIELDS } as const;
const MAX_ORIGINS = 10;
/** Most passkeys one site holds (a parent and a subdomain relying party, one per machine). */
export const MAX_PASSKEYS = 8;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function assertSiteKey(site: string): void {
  if (!SITE.test(site))
    throw new VaultError(
      `invalid site key "${site}": use lowercase letters, digits, ".", "-" and "_" (for example "github")`,
    );
}

/**
 * The origin of a sign-in URL, refusing what the vault must never fill into: anything but
 * https, except http on this machine (localhost, 127.0.0.1, [::1]) for local development.
 */
export function vaultOrigin(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new VaultError(`"${url}" is not a URL (for example https://github.com/login)`);
  }
  if (u.protocol === "https:") return u.origin;
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return u.origin;
  throw new VaultError(`${u.origin || url}: the vault fills only https:// pages (http:// only on localhost)`);
}

/** The item name of a site's credentials in the secret store. */
export function vaultItem(id: string, site: string): string {
  return `turno-browser/vault/${id}/${site}`;
}

export function vaultPath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  assertIdentityId(id);
  return join(browserPaths(env).identitiesDir, `${id}.vault.json`);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isIndex(v: unknown): v is VaultIndex {
  if (
    !isObject(v) ||
    (v.version !== 1 && v.version !== 2) ||
    (v.submit !== "confirm" && v.submit !== "auto") ||
    !isObject(v.sites)
  )
    return false;
  if (v.submitChosen !== undefined && typeof v.submitChosen !== "boolean") return false;
  return Object.entries(v.sites).every(
    ([k, s]) =>
      SITE.test(k) &&
      isObject(s) &&
      Array.isArray(s.origins) &&
      s.origins.every((o) => typeof o === "string") &&
      typeof s.totp === "boolean" &&
      (s.passkeys === undefined || (Number.isInteger(s.passkeys) && (s.passkeys as number) >= 0)) &&
      (s.password === undefined || s.password === false) &&
      (s.passkeyState === undefined || (isObject(s.passkeyState) && Object.values(s.passkeyState).every(isState))) &&
      (s.fields === undefined || (Array.isArray(s.fields) && s.fields.every((f) => typeof f === "string"))) &&
      (s.choices === undefined ||
        (Array.isArray(s.choices) && s.choices.every((f) => (s.fields as unknown[] | undefined)?.includes(f)))) &&
      typeof s.created === "string" &&
      typeof s.updated === "string",
  );
}

function isState(v: unknown): v is PasskeyState {
  return (
    isObject(v) &&
    (v.signCount === undefined || Number.isInteger(v.signCount)) &&
    (v.lastUsed === undefined || typeof v.lastUsed === "string") &&
    (v.revoked === undefined || v.revoked === true) &&
    (v.userName === undefined || typeof v.userName === "string") &&
    (v.displayName === undefined || typeof v.displayName === "string")
  );
}

/** The newest index version this turno-browser reads. */
const INDEX_VERSION = 2;

function readIndex(id: string, env: NodeJS.ProcessEnv): VaultIndex {
  const file = vaultPath(id, env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, submit: "confirm", sites: {} };
    throw err;
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    v = undefined;
  }
  if (isObject(v) && typeof v.version === "number" && v.version > INDEX_VERSION)
    throw new VaultError(`${file} is from a newer turno-browser; update turno-browser`);
  if (!isIndex(v))
    throw new VaultError(
      `${file} is not a valid vault index; fix or remove it (the credentials stay in the secret store)`,
    );
  return v;
}

/** The submit policy browser_login follows: the person's choice, else `auto`. */
function submitOf(index: VaultIndex): SubmitPolicy {
  return index.submitChosen === true ? index.submit : "auto";
}

function writeIndex(id: string, index: VaultIndex, env: NodeJS.ProcessEnv): void {
  const file = vaultPath(id, env);
  const sites = Object.fromEntries(
    Object.keys(index.sites)
      .sort()
      .map((k) => [k, index.sites[k]!]),
  );
  const tmp = `${file}.${process.pid}.tmp`;
  const chosen = index.submitChosen ? { submitChosen: true } : {};
  // Version 2 only when a site holds a passkey it still offers, or has no password: turno-browser
  // 0.14 refuses it, so it never takes such a site for one with a password only (or fails a
  // passkey-only site as "not a turno-browser credential"), and reads every other vault as
  // before. A site with a password whose passkeys are all revoked goes back to version 1: 0.14
  // keeps the `passkeyState` it does not know when it rewrites the index, and drops it only with
  // the site's item (`vault add`, `vault rm`), which then holds no passkey either.
  const version = Object.values(sites).some((s) => (s.passkeys ?? 0) > 0 || s.password === false) ? 2 : 1;
  writePrivateFile(tmp, `${JSON.stringify({ version, submit: index.submit, ...chosen, sites }, null, 2)}\n`, env);
  replaceFileSync(tmp, file);
}

/** A site of the index as the API gives it. */
function siteOf(site: string, s: IndexSite): VaultSite {
  return {
    site,
    origins: s.origins,
    totp: s.totp,
    password: s.password !== false,
    passkeys: s.passkeys ?? 0,
    fields: s.fields ?? [],
    choices: s.choices ?? [],
    created: s.created,
    updated: s.updated,
  };
}

function storeOf(options: VaultOptions): SecretStore {
  if (options.store) return options.store;
  try {
    return requireSecretStore(options.env ?? process.env);
  } catch (err) {
    throw new VaultError((err as Error).message);
  }
}

/** Store errors name the item, never the value; this keeps them that way and makes them VaultErrors. */
async function guarded<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw new VaultError(`${what}: ${(err as Error).message}`);
  }
}

export interface VaultInfo {
  identity: string;
  submit: SubmitPolicy;
  /** The person chose `submit`; false: it is the default. */
  chosen: boolean;
  sites: (VaultSite & { stored: boolean })[];
}

/** The sites of an identity's vault and whether each item is still in the store (values are never read). */
export async function vaultList(id: string, options: VaultOptions = {}): Promise<VaultInfo> {
  const env = options.env ?? process.env;
  const index = readIndex(id, env);
  const entries = Object.entries(index.sites);
  const store = entries.length ? storeOf(options) : undefined;
  const sites = [];
  for (const [site, s] of entries) {
    const stored = await guarded(`checking ${site}`, () => store!.has(vaultItem(id, site)));
    sites.push({ ...siteOf(site, s), stored });
  }
  return { identity: id, submit: submitOf(index), chosen: index.submitChosen === true, sites };
}

export interface VaultAddInput {
  /** The sign-in page, or any URL of each origin the credentials may be filled into. */
  urls: string[];
  username: string;
  password: string;
  /** A base32 TOTP secret or an otpauth://totp/ URI. */
  totp?: string;
  /** Extra named values, by field name (`FIELD`), at most `MAX_FIELDS`. */
  fields?: Record<string, string>;
  /** Those of `fields` that are a choice, not a secret (see `VaultSite.choices`). */
  choices?: string[];
}

/**
 * Shortest value of a secret field: the redactor hides nothing shorter (`redact.ts`), and a secret
 * the results could show is not stored.
 */
const MIN_SECRET_FIELD = 4;

/** Why a site's extra fields cannot be stored, or undefined; never names a value. */
function fieldsProblem(fields: Record<string, string>, choices: readonly string[]): string | undefined {
  const names = Object.keys(fields);
  if (names.length > MAX_FIELDS) return `at most ${MAX_FIELDS} fields per site`;
  const unknown = choices.find((c) => !names.includes(c));
  if (unknown) return `the choice ${unknown} is not one of the site's fields`;
  for (const name of names) {
    if (BUILT_IN_FIELDS.has(name)) return `"${name}" is a built-in value of the vault, not a field name`;
    if (!FIELD.test(name))
      return `field name "${name}": use lowercase letters, digits, - and _, starting with a letter (at most 32)`;
    const value = fields[name]!;
    if (!value) return `the field ${name} is empty`;
    if (/[\0\r\n]/.test(value)) return `the field ${name} has a line break`;
    if (!choices.includes(name) && value.trim().length < MIN_SECRET_FIELD)
      return `the field ${name} is a secret of fewer than ${MIN_SECRET_FIELD} characters, which results could not hide; store it as --field ${name}:choice if it is not a secret`;
  }
  return undefined;
}

export interface VaultAddOptions extends VaultOptions {
  /**
   * Write the username, password, TOTP secret and fields anew: a TOTP secret or a field the input
   * does not set goes. The passkeys stay (`vaultRemovePasskeys` removes them). An item that cannot
   * be read is written anew too, and everything it holds goes.
   */
  replace?: boolean;
  /** Asked before a replace drops something, with what it drops; no answer is a no. */
  confirmLoss?: (lost: string[]) => Promise<boolean>;
}

/**
 * How many passkeys, as a person reads it: every stored one, revoked ones too, with how many of
 * them the site revoked.
 */
function passkeyCount(total: number, revoked: number): string {
  return `${total} passkey${total === 1 ? "" : "s"}${revoked ? ` (${revoked} revoked)` : ""}`;
}

/** What the index says a site's item holds beyond its password; never a value. */
function indexHolds(s: IndexSite | undefined): string[] {
  if (!s) return [];
  const state = Object.values(s.passkeyState ?? {});
  const total = state.length || (s.passkeys ?? 0);
  return [
    ...(total ? [passkeyCount(total, state.filter((x) => x.revoked).length)] : []),
    ...(s.totp ? ["a TOTP secret"] : []),
    ...(s.fields ?? []).map((f) => `the field ${f}`),
  ];
}

/** The way out of a refused vault add, for its messages. */
function replaceHint(id: string, site: string): string {
  return `${names().browser} vault add ${id} ${site} --url <sign-in page> --replace writes it anew`;
}

/** The ways out for an item that is missing or cannot be read: write it anew, or remove the site. */
function rewriteHint(id: string, site: string): string {
  return `${replaceHint(id, site)}, or ${names().browser} vault rm ${id} ${site} removes the site`;
}

/**
 * Store a site's credentials and record it in the index. What the input does not set stays: the
 * passkeys always, and the TOTP secret and the other fields unless `replace` (after
 * `confirmLoss`). An item that cannot be read, or that is gone while the index lists more than a
 * password, is never taken for an empty one: without `replace` nothing is stored. A Keychain item
 * is deleted before it is written again (see `writeItem`).
 */
export async function vaultAdd(
  id: string,
  site: string,
  input: VaultAddInput,
  options: VaultAddOptions = {},
): Promise<VaultSite & { kept: string[] }> {
  const env = options.env ?? process.env;
  assertIdentityId(id);
  assertSiteKey(site);
  if (!existsDir(identityDir(id, env)))
    throw new VaultError(`identity "${id}" does not exist (${names().browser} add ${id})`);
  if (!input.urls.length)
    throw new VaultError("give the sign-in page with --url (for example --url https://github.com/login)");
  const origins = [...new Set(input.urls.map(vaultOrigin))];
  if (origins.length > MAX_ORIGINS) throw new VaultError(`at most ${MAX_ORIGINS} origins per site`);
  if (!input.username) throw new VaultError("the username is empty");
  if (!input.password) throw new VaultError("the password is empty");
  const policy = readIdentitySettings(id, env)?.policy;
  if (policy?.disabled?.includes("login"))
    throw new VaultError(
      `identity "${id}" has "login" in its policy's disabled list: browser_login does not exist for it`,
    );
  if (input.totp && policy?.disabled?.includes("totp"))
    throw new VaultError(`identity "${id}" has "totp" in its policy's disabled list: store the site without --totp`);
  if (/[\0\r\n]/.test(input.username)) throw new VaultError("the username has a line break");
  const extra = input.fields && Object.keys(input.fields).length ? input.fields : undefined;
  const choices = extra ? (input.choices ?? []) : [];
  const problem = extra ? fieldsProblem(extra, choices) : undefined;
  if (problem) throw new VaultError(problem);
  const totp = input.totp ? parseTotpSecret(input.totp) : undefined;
  const store = storeOf(options);
  const item = vaultItem(id, site);
  const given = (n: string) => !!extra && Object.hasOwn(extra, n);
  return await withItemLock(item, async () => {
    // Always read the item, not only when the index lists passkeys: an index that lost track of
    // them (removed, or written elsewhere) must not drop them.
    const known = readIndex(id, env).sites[site];
    const read = await itemState(store, item);
    const listed = indexHolds(known);
    let old: Credential | undefined;
    let lost: string[];
    if (read.kind === "unreadable" || (read.kind === "absent" && listed.length)) {
      const why =
        read.kind === "unreadable"
          ? `the secret store item of ${site} cannot be read (${read.why})`
          : `the secret store has no item for ${site}, though the vault index lists ${listed.join(", ")}`;
      const loss =
        read.kind === "unreadable"
          ? `everything the stored item holds${listed.length ? `, including what the index lists: ${listed.join(", ")}` : ""}`
          : `what the index lists for it: ${listed.join(", ")}`;
      if (!options.replace)
        throw new VaultError(`${why}; nothing was stored. ${replaceHint(id, site)}, and it drops ${loss}`);
      lost = [loss];
    } else {
      old = read.kind === "ok" ? read.credential : undefined;
      lost = options.replace
        ? [
            ...(old?.totp && !totp ? ["the TOTP secret"] : []),
            ...Object.keys(old?.fields ?? {})
              .filter((n) => !given(n))
              .map((n) => `the field ${n}`),
          ]
        : [];
    }
    if (lost.length && !(await options.confirmLoss?.(lost)))
      throw new VaultError(`replacing ${site} drops ${lost.join(", ")}; nothing was stored`);
    const passkeys = old?.passkeys ?? [];
    const fields = { ...(options.replace ? {} : old?.fields), ...extra };
    const fieldNames = Object.keys(fields);
    if (fieldNames.length > MAX_FIELDS)
      throw new VaultError(
        `at most ${MAX_FIELDS} fields per site, and ${site} would hold ${fieldNames.length} with the ones it holds now; --replace stores only the fields given`,
      );
    const allChoices = fieldNames.filter((n) => (given(n) ? choices : (known?.choices ?? [])).includes(n));
    const keptTotp = totp ?? (options.replace ? undefined : old?.totp);
    const credential: Credential = {
      username: input.username,
      password: input.password,
      ...(keptTotp ? { totp: keptTotp } : {}),
      ...(passkeys.length ? { passkeys } : {}),
      ...(fieldNames.length ? { fields } : {}),
    };
    await writeItem(store, item, site, credential, read.kind === "absent" ? undefined : read.raw);
    const stamp = (options.now ?? new Date()).toISOString();
    // Read again: a sign-in may have stored a sign count while the item was written.
    const index = readIndex(id, env);
    const before = index.sites[site];
    const entry: IndexSite = {
      origins,
      totp: !!keptTotp,
      ...passkeyEntry(passkeys, before?.passkeyState),
      ...(fieldNames.length ? { fields: fieldNames } : {}),
      ...(allChoices.length ? { choices: allChoices } : {}),
      created: before?.created ?? stamp,
      updated: stamp,
    };
    index.sites[site] = entry;
    writeIndex(id, index, env);
    const revoked = Object.values(entry.passkeyState ?? {}).filter((x) => x.revoked).length;
    const kept = [
      ...(passkeys.length ? [passkeyCount(passkeys.length, revoked)] : []),
      ...(keptTotp && !totp ? ["the TOTP secret"] : []),
      ...fieldNames.filter((n) => !given(n)).map((n) => `the field ${n}`),
    ];
    return { ...siteOf(site, entry), kept };
  });
}

/**
 * The index fields of a site's passkeys: a state entry for each one (what sign-ins stored for it
 * so far, else what its item says), and how many the site still offers.
 */
function passkeyEntry(
  passkeys: readonly PasskeyCredential[],
  previous: Record<string, PasskeyState> | undefined,
): Pick<IndexSite, "passkeys" | "passkeyState"> {
  if (!passkeys.length) return {};
  const state: Record<string, PasskeyState> = {};
  for (const p of passkeys)
    state[p.credentialId] = { ...stateOf(previous, p.credentialId), ...(p.revoked ? { revoked: true as const } : {}) };
  const count = Object.values(state).filter((s) => !s.revoked).length;
  return { ...(count ? { passkeys: count } : {}), passkeyState: state };
}

/** A passkey's entry in a site's state, as an own property only (an ID is any base64 text). */
function stateOf(state: Record<string, PasskeyState> | undefined, credentialId: string): PasskeyState | undefined {
  return state && Object.hasOwn(state, credentialId) ? state[credentialId] : undefined;
}

/** Passkeys as their item holds them, with what sign-ins stored in the index since. */
function withState(
  passkeys: readonly PasskeyCredential[],
  state: Record<string, PasskeyState> | undefined,
): PasskeyCredential[] {
  return passkeys.map((p) => {
    const s = stateOf(state, p.credentialId);
    if (!s) return p;
    return {
      ...p,
      signCount: Math.max(p.signCount, s.signCount ?? p.signCount),
      ...(s.lastUsed ? { lastUsed: s.lastUsed } : {}),
      ...(s.revoked ? { revoked: true as const } : {}),
      ...(s.userName !== undefined ? { userName: s.userName } : {}),
      ...(s.displayName !== undefined ? { displayName: s.displayName } : {}),
    };
  });
}

/**
 * The passkeys with the sign counts and the rest the index holds now: read right before a
 * ceremony gives them to Chrome, so it never starts from a count another sign-in passed.
 */
export function vaultPasskeysNow(
  id: string,
  site: string,
  passkeys: readonly PasskeyCredential[],
  env: NodeJS.ProcessEnv = process.env,
): PasskeyCredential[] {
  return withState(passkeys, readIndex(id, env).sites[site]?.passkeyState);
}

/** The locks of the items this process changes: a read, a change and a write never interleave. */
const itemLocks = new Map<string, Promise<unknown>>();

/** Runs `run` once the changes to `item` queued before it are done: two writes never interleave. */
async function withItemLock<T>(item: string, run: () => Promise<T>): Promise<T> {
  const before = itemLocks.get(item) ?? Promise.resolve();
  const mine = before.then(run, run);
  const tail = mine.catch(() => {});
  itemLocks.set(item, tail);
  try {
    return await mine;
  } finally {
    if (itemLocks.get(item) === tail) itemLocks.delete(item);
  }
}

/** What an item holds, as stored and as a credential (undefined when it is not one). A failed read throws. */
async function readItem(
  store: SecretStore,
  item: string,
  site: string,
): Promise<{ raw: string | undefined; credential: Credential | undefined }> {
  const raw = await guarded(`reading ${site}`, () => store.get(item));
  return { raw, credential: raw === undefined ? undefined : credentialOf(raw) };
}

/**
 * An item read under its lock, where a read that fails and a value this version cannot parse (a
 * newer item, a damaged passkey) are one state, `unreadable`: never taken for an empty item. The
 * value of one it cannot parse is kept in `raw`, so a failed write puts it back.
 */
type ItemState =
  | { kind: "absent" }
  | { kind: "ok"; raw: string; credential: Credential }
  | { kind: "unreadable"; why: string; raw?: string };

async function itemState(store: SecretStore, item: string): Promise<ItemState> {
  let raw: string | undefined;
  try {
    raw = await store.get(item);
  } catch (err) {
    // Store errors name the item, never its value.
    return { kind: "unreadable", why: `the secret store said: ${(err as Error).message}` };
  }
  if (raw === undefined) return { kind: "absent" };
  const credential = credentialOf(raw);
  if (!credential) return { kind: "unreadable", why: "this turno-browser cannot parse what it holds", raw };
  return { kind: "ok", raw, credential };
}

/**
 * Writes an item. libsecret, DPAPI and a secret helper replace an item in one step, so a write that
 * fails leaves the old one as it was. A Keychain item is deleted first, because replacing one in
 * place makes macOS ask for keychain access in a dialog that a server or a script cannot answer;
 * when the new value then cannot be stored, the `previous` one read under the same lock goes back,
 * and a failed restore is said in the error. Errors never hold a value.
 */
async function writeItem(
  store: SecretStore,
  item: string,
  site: string,
  credential: Credential,
  previous: string | undefined,
): Promise<void> {
  const value = JSON.stringify({ v: 1, ...credential });
  if (store.kind !== "keychain") {
    await guarded(`storing ${site}`, () => store.set(item, value));
    return;
  }
  await guarded(`storing ${site}`, () => store.remove(item));
  try {
    await store.set(item, value);
  } catch (error) {
    const why = `storing ${site}: ${(error as Error).message}`;
    if (previous === undefined) throw new VaultError(why);
    try {
      await store.set(item, previous);
    } catch (restore) {
      throw new VaultError(
        `${why}; putting back the item it replaced failed too (${(restore as Error).message}), so the secret store no longer holds the credentials of ${site}`,
      );
    }
    throw new VaultError(`${why}; the item it replaced was put back`);
  }
}

/** A protocol binary value: standard base64, not empty. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** A relying party ID: a host name (lowercase, its labels and dots). */
const RP_ID = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** True when a passkey of `rpId` may sign in on `host`: the same host, or a subdomain of it. */
export function rpIdCovers(rpId: string, host: string): boolean {
  const h = host.toLowerCase();
  return h === rpId || h.endsWith(`.${rpId}`);
}

/** A user name or display name a site gives a passkey, as stored: at most 256 characters, no control characters. */
function passkeyName(value: unknown): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
  return typeof value === "string" && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;
}

/** A name from a site or an export, made storable: control characters removed, cut to 256 characters. */
export function plainName(value: string | undefined): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes.
  return passkeyName(value?.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 256)) || undefined;
}

const isTime = (v: unknown) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

/**
 * Why a passkey cannot be stored, or undefined: everything `isPasskey` reads back, and a key that
 * is ECDSA P-256 in PKCS#8, the only kind Chrome's virtual authenticator takes. Never names a value.
 */
function passkeyProblem(p: PasskeyCredential): string | undefined {
  if (!isObject(p)) return "it is not a passkey";
  if (typeof p.credentialId !== "string" || !BASE64.test(p.credentialId) || p.credentialId.length > 1400)
    return "the credential ID is not base64";
  if (typeof p.rpId !== "string" || !RP_ID.test(p.rpId))
    return `"${String(p.rpId)}" is not a relying party ID (a host name)`;
  if (
    p.userHandle !== undefined &&
    (typeof p.userHandle !== "string" || !BASE64.test(p.userHandle) || p.userHandle.length > 100)
  )
    return "the user handle is not base64";
  if (typeof p.discoverable !== "boolean") return "discoverable must be true or false";
  // -1: an authenticator with no counter.
  if (!Number.isInteger(p.signCount) || p.signCount < -1) return "the sign count is not a whole number";
  if (p.userName !== undefined && passkeyName(p.userName) === undefined)
    return "the user name must be text of at most 256 characters with no control characters";
  if (p.displayName !== undefined && passkeyName(p.displayName) === undefined)
    return "the display name must be text of at most 256 characters with no control characters";
  if (!isObject(p.backup) || typeof p.backup.eligible !== "boolean" || typeof p.backup.state !== "boolean")
    return "the backup flags must be true or false";
  if (p.origin !== "registered" && p.origin !== "imported") return 'origin must be "registered" or "imported"';
  if (typeof p.label !== "string" || !p.label || /[\0\r\n]/.test(p.label) || p.label.length > 100)
    return "the label must be one line of text";
  if (
    p.machine !== undefined &&
    (typeof p.machine !== "string" || /[\0\r\n]/.test(p.machine) || p.machine.length > 100)
  )
    return "the machine must be one line of text";
  if (!isTime(p.created) || (p.lastUsed !== undefined && !isTime(p.lastUsed)))
    return "created and lastUsed must be dates";
  if (p.revoked !== undefined && p.revoked !== true) return "revoked must be true or absent";
  if (typeof p.privateKey !== "string" || !BASE64.test(p.privateKey)) return "the private key is not base64";
  let kind: string | undefined;
  let curve: string | undefined;
  try {
    const key = createPrivateKey({ key: Buffer.from(p.privateKey, "base64"), format: "der", type: "pkcs8" });
    kind = key.asymmetricKeyType;
    curve = key.asymmetricKeyDetails?.namedCurve;
  } catch {
    return "the private key is not a PKCS#8 key";
  }
  if (kind !== "ec" || curve !== "prime256v1")
    return `only ECDSA P-256 (ES256) passkeys can be used, and this one is ${kind === "ec" ? `ECDSA on ${curve}` : (kind ?? "of an unknown kind")}`;
  return undefined;
}

export interface PasskeyAddOptions extends VaultOptions {
  /** The site's sign-in pages, to create a site that holds passkeys only. */
  urls?: string[];
  /** The site's passkeys with the same label go: a new registration on this machine replaces them. */
  replaceLabel?: boolean;
}

/** This machine's name as a passkey records it: the host name without a `.local` suffix. */
export function passkeyMachine(): string {
  return (hostname().replace(/\.local$/i, "") || "this machine").slice(0, 60);
}

/** The label a passkey of this identity made on this machine gets: `turno <identity>@<machine>`. */
export function passkeyLabel(id: string): string {
  return `turno ${id}@${passkeyMachine()}`.slice(0, 100);
}

/**
 * Store a passkey with a site's credentials (replacing one with the same credential ID), under
 * the item's lock, and count it in the index. A site the vault does not hold yet is created from
 * `urls`, with no password. The passkey's relying party must cover one of the site's origins.
 */
export async function vaultAddPasskey(
  id: string,
  site: string,
  passkey: PasskeyCredential,
  options: PasskeyAddOptions = {},
): Promise<VaultSite> {
  const env = options.env ?? process.env;
  assertIdentityId(id);
  assertSiteKey(site);
  if (!existsDir(identityDir(id, env)))
    throw new VaultError(`identity "${id}" does not exist (${names().browser} add ${id})`);
  const disabled = readIdentitySettings(id, env)?.policy?.disabled ?? [];
  for (const feature of ["login", "passkey"] as const)
    if (disabled.includes(feature))
      throw new VaultError(`identity "${id}" has "${feature}" in its policy's disabled list: it holds no passkeys`);
  const problem = passkeyProblem(passkey);
  if (problem) throw new VaultError(`cannot store the passkey for "${site}": ${problem}`);
  const known = readIndex(id, env).sites[site];
  let origins: string[];
  if (known) origins = known.origins;
  else {
    if (!options.urls?.length)
      throw new VaultError(`"${site}" is not in the vault of identity "${id}": give its sign-in page`);
    origins = [...new Set(options.urls.map(vaultOrigin))];
    if (origins.length > MAX_ORIGINS) throw new VaultError(`at most ${MAX_ORIGINS} origins per site`);
  }
  if (!origins.some((o) => rpIdCovers(passkey.rpId, new URL(o).hostname)))
    throw new VaultError(
      `the passkey is for ${passkey.rpId}, which covers none of the origins of "${site}" (${origins.join(", ")})`,
    );
  const store = storeOf(options);
  const item = vaultItem(id, site);
  return await withItemLock(item, async () => {
    const read = await itemState(store, item);
    if (read.kind === "unreadable")
      throw new VaultError(
        `the secret store item of ${site} cannot be read (${read.why}); nothing was stored. ${replaceHint(id, site)} (it drops everything the item holds), or ${names().browser} vault rm ${id} ${site} removes the site; then add the passkey again`,
      );
    const current = read.kind === "ok" ? read.credential : {};
    if (known && current.password === undefined && !current.passkeys?.length)
      throw new VaultError(
        `the credentials of "${site}" are missing from the secret store; nothing was stored. ${rewriteHint(id, site)}; then add the passkey again`,
      );
    const passkeys = (current.passkeys ?? []).filter(
      (p) => p.credentialId !== passkey.credentialId && !(options.replaceLabel && p.label === passkey.label),
    );
    if (passkeys.length >= MAX_PASSKEYS)
      throw new VaultError(`"${site}" holds ${MAX_PASSKEYS} passkeys already, the most a site keeps`);
    passkeys.push(passkey);
    await writeItem(store, item, site, { ...current, passkeys }, read.kind === "absent" ? undefined : read.raw);
    const stamp = (options.now ?? new Date()).toISOString();
    // Read again, as in vaultAdd; the passkey added or replaced starts from what its item says.
    const index = readIndex(id, env);
    const before = index.sites[site];
    const previous = { ...before?.passkeyState };
    delete previous[passkey.credentialId];
    const entry: IndexSite = {
      origins: before?.origins ?? origins,
      totp: before?.totp ?? false,
      ...(before ? (before.password === false ? { password: false as const } : {}) : { password: false as const }),
      ...passkeyEntry(passkeys, previous),
      // A passkey added to a site keeps the names and kinds of its extra fields.
      ...(before?.fields?.length ? { fields: before.fields } : {}),
      ...(before?.choices?.length ? { choices: before.choices } : {}),
      created: before?.created ?? stamp,
      updated: stamp,
    };
    index.sites[site] = entry;
    writeIndex(id, index, env);
    return siteOf(site, entry);
  });
}

/** A stored passkey as `vault passkey list` shows it: never its key or user handle. */
export interface PasskeyInfo {
  label: string;
  rpId: string;
  credentialId: string;
  discoverable: boolean;
  userName?: string;
  origin: PasskeyCredential["origin"];
  machine?: string;
  created: string;
  lastUsed?: string;
  signCount: number;
  revoked?: true;
}

/** The passkeys of a site, with what sign-ins stored since; reads the secret store item. */
export async function vaultPasskeys(id: string, site: string, options: VaultOptions = {}): Promise<PasskeyInfo[]> {
  const env = options.env ?? process.env;
  assertIdentityId(id);
  assertSiteKey(site);
  const known = readIndex(id, env).sites[site];
  if (!known) throw new VaultError(`"${site}" is not in the vault of identity "${id}"`);
  if (!(known.passkeys ?? 0) && !known.passkeyState) return [];
  const credential = await readCredential(id, site, options);
  return (credential.passkeys ?? []).map((p) => ({
    label: p.label,
    rpId: p.rpId,
    credentialId: p.credentialId,
    discoverable: p.discoverable,
    ...(p.userName !== undefined ? { userName: p.userName } : {}),
    origin: p.origin,
    ...(p.machine ? { machine: p.machine } : {}),
    created: p.created,
    ...(p.lastUsed ? { lastUsed: p.lastUsed } : {}),
    signCount: p.signCount,
    ...(p.revoked ? { revoked: true as const } : {}),
  }));
}

/** Which passkeys `vaultRemovePasskeys` deletes: those with a label, or all of them. */
export type PasskeyRemoval = { label: string } | { all: true };

/**
 * Deletes passkeys of a site from the vault (they stay registered on the site, which must forget
 * them on its own security page). A site left with no password and no passkey is removed whole.
 */
export async function vaultRemovePasskeys(
  id: string,
  site: string,
  which: PasskeyRemoval,
  options: VaultOptions = {},
): Promise<{ removed: string[]; siteRemoved: boolean }> {
  const env = options.env ?? process.env;
  assertIdentityId(id);
  assertSiteKey(site);
  if (!readIndex(id, env).sites[site]) throw new VaultError(`"${site}" is not in the vault of identity "${id}"`);
  const store = storeOf(options);
  const item = vaultItem(id, site);
  return await withItemLock(item, async () => {
    const read = await readItem(store, item, site);
    const current = read.credential;
    if (!current)
      throw new VaultError(
        `the credentials of "${site}" ${read.raw === undefined ? "are missing from the secret store" : "cannot be read: this turno-browser cannot parse what the item holds"}; ${rewriteHint(id, site)}`,
      );
    const all = current.passkeys ?? [];
    const gone = all.filter((p) => "all" in which || p.label === which.label);
    if (!gone.length) return { removed: [], siteRemoved: false };
    const kept = all.filter((p) => !gone.includes(p));
    const removed = gone.map((p) => p.label);
    if (!kept.length && current.password === undefined) {
      await vaultRemove(id, site, options);
      return { removed, siteRemoved: true };
    }
    const { passkeys: _dropped, ...rest } = current;
    await writeItem(store, item, site, kept.length ? { ...rest, passkeys: kept } : rest, read.raw);
    const index = readIndex(id, env);
    const before = index.sites[site];
    if (before) {
      const { passkeys: _count, passkeyState, ...other } = before;
      index.sites[site] = { ...other, ...passkeyEntry(kept, passkeyState), updated: new Date().toISOString() };
      writeIndex(id, index, env);
    }
    return { removed, siteRemoved: false };
  });
}

/** What a ceremony changes about a stored passkey. */
export interface PasskeyUse {
  /** The authenticator's count after the ceremony: kept only when it is higher. */
  signCount?: number;
  lastUsed?: string;
  revoked?: true;
  userName?: string;
  displayName?: string;
}

/**
 * Records what a ceremony did to a stored passkey (its sign count, when it was used, the site
 * dropping it) in the index, never in the secret store: one synchronous read and write of the
 * file, so a count never goes back. False when the site or the passkey is not in the index.
 */
export function vaultUpdatePasskey(
  id: string,
  site: string,
  credentialId: string,
  use: PasskeyUse,
  options: Pick<VaultOptions, "env"> = {},
): boolean {
  const env = options.env ?? process.env;
  assertSiteKey(site);
  const index = readIndex(id, env);
  const entry = index.sites[site];
  const before = stateOf(entry?.passkeyState, credentialId);
  if (!entry?.passkeyState || !before) return false;
  const userName = passkeyName(use.userName);
  const displayName = passkeyName(use.displayName);
  const next: PasskeyState = {
    ...before,
    ...(use.signCount !== undefined &&
    Number.isInteger(use.signCount) &&
    use.signCount > (before.signCount ?? Number.NEGATIVE_INFINITY)
      ? { signCount: use.signCount }
      : {}),
    ...(use.lastUsed && isTime(use.lastUsed) ? { lastUsed: use.lastUsed } : {}),
    ...(use.revoked ? { revoked: true as const } : {}),
    ...(userName !== undefined ? { userName } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
  };
  entry.passkeyState[credentialId] = next;
  const count = Object.values(entry.passkeyState).filter((s) => !s.revoked).length;
  if (count) entry.passkeys = count;
  else delete entry.passkeys;
  writeIndex(id, index, env);
  return true;
}

/** Delete a site's credentials and its index entry; false when the vault had neither. */
export async function vaultRemove(id: string, site: string, options: VaultOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env;
  assertSiteKey(site);
  const index = readIndex(id, env);
  const removed = await guarded(`removing ${site}`, () => storeOf(options).remove(vaultItem(id, site)));
  const listed = site in index.sites;
  if (listed) {
    delete index.sites[site];
    writeIndex(id, index, env);
  }
  return removed || listed;
}

/** Delete every credential of an identity and its index (before the identity itself is removed). */
export async function vaultClear(id: string, options: VaultOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const index = readIndex(id, env);
  const sites = Object.keys(index.sites);
  if (sites.length) {
    const store = storeOf(options);
    for (const site of sites) await guarded(`removing ${site}`, () => store.remove(vaultItem(id, site)));
  }
  rmSync(vaultPath(id, env), { force: true });
  return sites.length;
}

/** Choose whether browser_login submits the form itself (`auto`) or leaves that to the model. */
export function vaultSetSubmit(
  id: string,
  submit: SubmitPolicy,
  options: Pick<VaultOptions, "env"> = {},
): SubmitPolicy {
  const env = options.env ?? process.env;
  if (submit !== "confirm" && submit !== "auto") throw new VaultError(`submit must be "confirm" or "auto"`);
  if (!existsDir(identityDir(id, env)))
    throw new VaultError(`identity "${id}" does not exist (${names().browser} add ${id})`);
  if (submit === "auto" && readIdentitySettings(id, env)?.policy?.autoSubmit === false)
    throw new VaultError(
      `identity "${id}" has "autoSubmit": false in its policy: browser_login never submits the form`,
    );
  const index = readIndex(id, env);
  index.submit = submit;
  index.submitChosen = true;
  writeIndex(id, index, env);
  return submit;
}

/** One site's entry and the identity's submit policy, for browser_login; undefined when the site is not in the vault. */
export function vaultSite(
  id: string,
  site: string,
  env: NodeJS.ProcessEnv = process.env,
): { site: VaultSite; submit: SubmitPolicy } | undefined {
  assertSiteKey(site);
  const index = readIndex(id, env);
  const s = index.sites[site];
  return s ? { site: siteOf(site, s), submit: submitOf(index) } : undefined;
}

function isPasskey(v: unknown): v is PasskeyCredential {
  return (
    isObject(v) &&
    typeof v.credentialId === "string" &&
    typeof v.rpId === "string" &&
    typeof v.privateKey === "string" &&
    (v.userHandle === undefined || typeof v.userHandle === "string") &&
    typeof v.discoverable === "boolean" &&
    typeof v.signCount === "number" &&
    (v.userName === undefined || typeof v.userName === "string") &&
    (v.displayName === undefined || typeof v.displayName === "string") &&
    isObject(v.backup) &&
    typeof v.backup.eligible === "boolean" &&
    typeof v.backup.state === "boolean" &&
    (v.origin === "registered" || v.origin === "imported") &&
    typeof v.label === "string" &&
    (v.machine === undefined || typeof v.machine === "string") &&
    typeof v.created === "string" &&
    (v.lastUsed === undefined || typeof v.lastUsed === "string") &&
    (v.revoked === undefined || v.revoked === true)
  );
}

function isCredential(v: unknown): v is Credential & { v: 1 } {
  if (!isObject(v) || v.v !== 1) return false;
  if (v.username !== undefined && typeof v.username !== "string") return false;
  if (v.password !== undefined && typeof v.password !== "string") return false;
  if (v.passkeys !== undefined && !(Array.isArray(v.passkeys) && v.passkeys.every(isPasskey))) return false;
  if (v.fields !== undefined && !(isObject(v.fields) && Object.values(v.fields).every((f) => typeof f === "string")))
    return false;
  // A password, or passkeys only.
  if (typeof v.password !== "string" && !(v.passkeys as unknown[] | undefined)?.length) return false;
  if (v.totp === undefined) return true;
  const t = v.totp;
  return (
    isObject(t) &&
    typeof t.secret === "string" &&
    typeof t.digits === "number" &&
    typeof t.period === "number" &&
    ["SHA1", "SHA256", "SHA512"].includes(t.algorithm as string)
  );
}

/** A site's credentials from the store, for browser_login only. Errors never include the item's content. */
export async function readCredential(id: string, site: string, options: VaultOptions = {}): Promise<Credential> {
  const store = storeOf(options);
  let raw: string | undefined;
  try {
    raw = await store.get(vaultItem(id, site));
  } catch (err) {
    throw new VaultError(`reading ${site}: ${(err as Error).message}; ${rewriteHint(id, site)}`);
  }
  if (raw === undefined)
    throw new VaultError(`the credentials of "${site}" are missing from the secret store; ${rewriteHint(id, site)}`);
  const credential = credentialOf(raw);
  if (!credential)
    throw new VaultError(
      `the secret store item of "${site}" is not a credential this turno-browser can read; ${rewriteHint(id, site)}`,
    );
  if (!credential.passkeys) return credential;
  return { ...credential, passkeys: vaultPasskeysNow(id, site, credential.passkeys, options.env ?? process.env) };
}

/** The credential a secret store item holds; undefined when it is not one. */
function credentialOf(raw: string): Credential | undefined {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isCredential(v)) return undefined;
  return {
    ...(v.username !== undefined ? { username: v.username } : {}),
    ...(v.password !== undefined ? { password: v.password } : {}),
    ...(v.totp ? { totp: v.totp } : {}),
    ...(v.passkeys?.length ? { passkeys: v.passkeys } : {}),
    ...(v.fields && Object.keys(v.fields).length ? { fields: { ...(v.fields as Record<string, string>) } } : {}),
  };
}

/** True when the identity's vault lists any site (an unreadable index counts as yes). */
export function vaultHasSites(id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return Object.keys(readIndex(id, env).sites).length > 0;
  } catch {
    return true;
  }
}

/** The host names of the vault's sites that keep a one-time code (TOTP) secret, from the index alone. */
export function vaultTotpHosts(id: string, env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const sites = Object.values(readIndex(id, env).sites).filter((s) => s.totp);
    return [...new Set(sites.flatMap((s) => s.origins.map((o) => new URL(o).hostname)))];
  } catch {
    return [];
  }
}

/**
 * The host names of the sites in the vault with a password and no TOTP secret (the ones
 * browser_login asks a one-time code helper for), from the index alone; none when it is unreadable.
 */
export function vaultHostsWithoutTotp(id: string, env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const sites = Object.values(readIndex(id, env).sites).filter((s) => !s.totp && s.password !== false);
    return [...new Set(sites.flatMap((s) => s.origins.map((o) => new URL(o).hostname)))];
  } catch {
    return [];
  }
}

/** The host names of every origin in the vault, from the index alone; undefined when it is unreadable. */
export function vaultHosts(id: string, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  try {
    const hosts = Object.values(readIndex(id, env).sites).flatMap((s) => s.origins.map((o) => new URL(o).hostname));
    return [...new Set(hosts)];
  } catch {
    return undefined;
  }
}

/** True when `url` is on one of the site's origins. */
export function originAllowed(site: Pick<VaultSite, "origins">, url: string): boolean {
  try {
    return site.origins.includes(new URL(url).origin);
  } catch {
    return false;
  }
}

function existsDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The vault's sites and submit policy from the index alone (the store is never read); undefined when the index is unreadable. */
export function vaultSummary(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): { sites: string[]; submit: SubmitPolicy; chosen: boolean } | undefined {
  try {
    const index = readIndex(id, env);
    return { sites: Object.keys(index.sites).sort(), submit: submitOf(index), chosen: index.submitChosen === true };
  } catch {
    return undefined;
  }
}

/** A password shorter than this is matched only as the whole of what was typed, never inside it. */
const MIN_INNER = 4;

/** One site's values, for `VaultValues`. */
interface SiteValues {
  site: string;
  username?: string;
  password?: string;
  /** The private keys of its passkeys. */
  keys?: string[];
  totpValues?: string[];
  /** Its extra fields, by name. */
  fields?: Record<string, string>;
  /** Those of `fields` that are a choice, not a secret. */
  choices?: string[];
}

/** The redactor label of a site's extra field: a secret one reads as secret to `recordings.ts`. */
function fieldLabel(site: string, name: string, choice: boolean): string {
  return choice ? `${site} ${name}` : `${site} secret ${name}`;
}

/** Adds a site's extra field values to `redactor`: a secret anywhere, a choice as a whole word. */
export function redactFields(
  redactor: Redactor,
  site: string,
  fields: Record<string, string> | undefined,
  choices: readonly string[] = [],
): void {
  for (const [name, value] of Object.entries(fields ?? {})) {
    const choice = choices.includes(name);
    if (choice) redactor.addName(value, fieldLabel(site, name, true));
    else redactor.add(value, fieldLabel(site, name, false));
  }
}

/**
 * The usernames and passwords of an identity's vault, held in memory for a flow being recorded or
 * taught, so a vault value typed by hand keeps no default even before `browser_login` filled it.
 * Nothing here writes, logs or returns a value: `holds` and `shows` answer yes or no, and `text`
 * hides them (in its own redactor, never the server's) in what a flow keeps of an element.
 */
export class VaultValues {
  static readonly none = new VaultValues([]);
  private readonly usernames: readonly string[];
  private readonly passwords: readonly string[];
  private readonly sites: readonly SiteValues[];
  /** A redactor of these values alone, for the locators, fingerprints and names a flow keeps. */
  private readonly redactor = new Redactor();
  /** Each user name in the forms a page gives it, lowercased: a page may show it in any case. */
  private readonly names: { variants: string[]; mark: string }[] = [];

  /**
   * @param complete false when the secret store could not be read for some site (an error, not a
   *   missing item): a later read may find more, so a caller does not keep these for good.
   */
  constructor(
    sites: readonly SiteValues[],
    readonly complete = true,
    /** Why the values are not complete: the secret store's error, without any value. */
    readonly problem?: string,
  ) {
    this.sites = sites;
    this.usernames = [...new Set(sites.map((s) => (s.username ?? "").trim().toLowerCase()).filter(Boolean))];
    // An extra field (a PIN, an account code) is matched like a password.
    this.passwords = [
      ...new Set(
        sites
          .flatMap((s) => [s.password ?? "", ...Object.values(s.fields ?? {}), ...(s.totpValues ?? [])])
          .filter(Boolean),
      ),
    ];
    for (const s of sites) {
      if (s.username) this.redactor.addName(s.username, `${s.site} username`);
      if (s.password) this.redactor.add(s.password, `${s.site} password`);
      for (const key of s.keys ?? []) this.redactor.add(key, `${s.site} passkey`);
      for (const value of s.totpValues ?? []) this.redactor.add(value, `${s.site} one-time code`);
      redactFields(this.redactor, s.site, s.fields, s.choices);
      if (!s.username) continue;
      const variants = [...new Set(variantsOf(s.username.trim()).map((v) => v.toLowerCase()))];
      if (variants.length) this.names.push({ variants, mark: `[vault: ${s.site} username]` });
    }
  }

  /**
   * True when `typed` is a vault value. A user name counts as the whole value (surrounding spaces
   * and case aside): one inside other text is too often ordinary text. A password counts as the
   * whole value, or inside it when it has at least `MIN_INNER` characters.
   */
  holds(typed: string): boolean {
    if (!typed) return false;
    const trimmed = typed.trim();
    if (this.usernames.includes(trimmed.toLowerCase())) return true;
    return this.passwords.some((v) => v === typed || v === trimmed || (v.length >= MIN_INNER && typed.includes(v)));
  }

  /** Which exported literals contain or can be joined to recover known values. */
  literalFragments(literals: readonly string[], extra: readonly string[]): Set<number> {
    const values = new Set([
      ...this.sites.flatMap((site) => [site.username ?? "", ...(site.keys ?? [])]),
      ...this.passwords,
      ...extra,
    ]);
    const joined = literals.join("");
    const hits = new Set<number>();
    let offset = 0;
    const ranges = literals.map((literal) => {
      const start = offset;
      offset += literal.length;
      return { start, end: offset };
    });
    for (const value of values) {
      if (value.length < MIN_INNER) continue;
      for (const [index, literal] of literals.entries()) {
        if (literal.length >= MIN_INNER && (value.includes(literal) || literal.includes(value))) hits.add(index);
      }
      for (let at = joined.indexOf(value); at !== -1; at = joined.indexOf(value, at + 1)) {
        for (const [index, range] of ranges.entries()) {
          if (range.start < at + value.length && range.end > at) hits.add(index);
        }
      }
    }
    return hits;
  }

  /** True when a name or selector a flow would keep shows one of these values (a user name in any case). */
  shows(text: string): boolean {
    if (this.redactor.covers(text)) return true;
    const lower = text.toLowerCase();
    return this.names.some((n) => n.variants.some((v) => lower.includes(v)));
  }

  /** True when there is no value: no site, or none with a stored credential. */
  get empty(): boolean {
    return this.sites.length === 0;
  }

  /** Adds these values to `redactor` with the labels `browser_login` gives them. */
  redactInto(redactor: Redactor): void {
    for (const s of this.sites) {
      if (s.username) redactor.addName(s.username, `${s.site} username`);
      if (s.password) redactor.add(s.password, `${s.site} password`);
      for (const key of s.keys ?? []) redactor.add(key, `${s.site} passkey`);
      for (const value of s.totpValues ?? []) redactor.add(value, `${s.site} one-time code`);
      redactFields(redactor, s.site, s.fields, s.choices);
    }
  }

  /** `text` with these values replaced by their marks, a user name as a whole word in any case. */
  text(text: string): string {
    return this.redactor.text(text);
  }

  /** `text` as `text` hides it, a URL as a recorded flow saves it (`Redactor.flowText`). */
  flowText(text: string): string {
    return this.redactor.flowText(text);
  }
}

/**
 * The vault values of every site of the identity, read from the secret store once. A site whose
 * item is missing or not a credential is left out; one whose read fails is left out too, and the
 * result is then not `complete`. No vault, an unreadable index or no secret store gives none.
 */
export async function vaultValues(
  id: string,
  options: VaultOptions & { includeTotp?: boolean } = {},
): Promise<VaultValues> {
  const env = options.env ?? process.env;
  const sites = vaultSummary(id, env)?.sites ?? [];
  if (!sites.length) return VaultValues.none;
  let store: SecretStore;
  try {
    store = storeOf(options);
  } catch (err) {
    return new VaultValues([], false, `no secret store: ${firstLine(err)}`);
  }
  let choicesOf: Record<string, string[] | undefined> = {};
  try {
    choicesOf = Object.fromEntries(Object.entries(readIndex(id, env).sites).map(([k, v]) => [k, v.choices]));
  } catch {
    /* listed by the summary above: an index read again a moment later reads the same */
  }
  const values: SiteValues[] = [];
  const now = Date.now();
  let problem: string | undefined;
  for (const site of sites) {
    let raw: string | undefined;
    try {
      raw = await store.get(vaultItem(id, site));
    } catch (err) {
      problem ??= `the secret store item of "${site}": ${firstLine(err)}`;
      continue;
    }
    const credential = raw === undefined ? undefined : credentialOf(raw);
    const code = options.includeTotp ? credential?.totp : undefined;
    if (credential)
      values.push({
        site,
        ...(credential.username ? { username: credential.username } : {}),
        ...(credential.password ? { password: credential.password } : {}),
        ...(credential.passkeys?.length ? { keys: credential.passkeys.map((p) => p.privateKey) } : {}),
        ...(code
          ? {
              totpValues: [
                code.secret,
                code.secret.toLowerCase(),
                ...[-2, -1, 0, 1, 2].map((offset) => totp(code, now + offset * code.period * 1_000)),
              ],
            }
          : {}),
        ...(credential.fields ? { fields: credential.fields } : {}),
        ...(choicesOf[site]?.length ? { choices: choicesOf[site] } : {}),
      });
  }
  return new VaultValues(values, problem === undefined, problem);
}

function firstLine(err: unknown): string {
  return String((err as Error)?.message ?? err).split("\n")[0]!;
}

/** After a read of the secret store failed, how long before the next call reads it again. */
const REDACTION_RETRY_MS = 30_000;

/**
 * Keeps a server's redactor holding every value of its identity's vault from the server's first
 * call, not only from the `browser_login` that fills them: a page that shows the username of a
 * session kept from yesterday ("Signed in as ...") must not show it to the model either. The
 * index file is checked on each `refresh` (a stat), and the secret store is read again only when
 * the index changed (`vault add`, `vault rm` replace the file) or the last read failed.
 */
export class VaultRedaction {
  private stamp: string | undefined;
  private failedAt: number | undefined;
  private loading: Promise<void> | undefined;
  /**
   * Why the last read of the secret store missed values, while it does: each result says so
   * (the host adds it), and the server's stderr once per cause.
   */
  problem: string | undefined;

  constructor(
    private readonly identity: { id: string; env: NodeJS.ProcessEnv },
    private readonly redactor: Redactor,
    private readonly store?: SecretStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** Resolves once the redactor holds the vault's values as the index lists them now. */
  refresh(): Promise<void> {
    if (this.loading) return this.loading;
    const stamp = indexStamp(this.identity.id, this.identity.env);
    const retry = this.failedAt !== undefined && this.now() - this.failedAt >= REDACTION_RETRY_MS;
    if (stamp === this.stamp && !retry) return Promise.resolve();
    const load = this.load(stamp).finally(() => {
      if (this.loading === load) this.loading = undefined;
    });
    this.loading = load;
    return load;
  }

  private async load(stamp: string): Promise<void> {
    let values: VaultValues;
    try {
      values = await vaultValues(this.identity.id, {
        env: this.identity.env,
        ...(this.store ? { store: this.store } : {}),
      });
    } catch (err) {
      values = new VaultValues([], false, firstLine(err));
    }
    // A value once hidden stays hidden: a site removed from the vault may still be on a page.
    values.redactInto(this.redactor);
    this.stamp = stamp;
    this.failedAt = values.complete ? undefined : this.now();
    const problem = values.complete ? undefined : (values.problem ?? "the secret store could not be read");
    if (problem && problem !== this.problem)
      process.stderr.write(
        `turno-browser-mcp: the vault values of "${this.identity.id}" could not be read (${problem}); results may show them until they are\n`,
      );
    this.problem = problem;
  }
}

/** What changes when the vault index is written (each write replaces the file), or "none". */
export function indexStamp(id: string, env: NodeJS.ProcessEnv): string {
  try {
    const st = statSync(vaultPath(id, env));
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "none";
  }
}

/**
 * A vault as `export --with-vault` carries it to another machine: each site's index entry (its
 * origins, its TOTP and password flags, and its passkeys' state: sign counts, last use, revoked,
 * names) and its secret store item, and the submit policy when the person chose one. It holds
 * every value of the vault, so it lives only inside a sealed export.
 */
export interface VaultTransfer {
  submit?: SubmitPolicy;
  sites: Record<string, { entry: IndexSite; credential: Credential }>;
}

/** What `vaultTransferOut` left out, by site, and why; never a value. */
export interface VaultTransferNotes {
  missing: string[];
  withoutPasskeys: string[];
}

/**
 * The identity's vault for a sealed export, read from the secret store. A site whose item is
 * missing is left out (`missing`); with "passkey" in the policy's `disabled` list the passkeys
 * are (`withoutPasskeys`), and a site that holds nothing else goes with them.
 */
export async function vaultTransferOut(
  id: string,
  options: VaultOptions = {},
): Promise<{ transfer: VaultTransfer; notes: VaultTransferNotes }> {
  const env = options.env ?? process.env;
  assertIdentityId(id);
  const index = readIndex(id, env);
  const noPasskeys = readIdentitySettings(id, env)?.policy?.disabled?.includes("passkey") ?? false;
  const transfer: VaultTransfer = { ...(index.submitChosen ? { submit: index.submit } : {}), sites: {} };
  const notes: VaultTransferNotes = { missing: [], withoutPasskeys: [] };
  const entries = Object.entries(index.sites);
  const store = entries.length ? storeOf(options) : undefined;
  for (const [site, entry] of entries) {
    const credential = (await readItem(store!, vaultItem(id, site), site)).credential;
    if (!credential) {
      notes.missing.push(site);
      continue;
    }
    if (noPasskeys && credential.passkeys?.length) {
      notes.withoutPasskeys.push(site);
      if (credential.password === undefined) continue;
      const { passkeys: _left, ...rest } = credential;
      const { passkeys: _count, passkeyState: _state, ...kept } = entry;
      transfer.sites[site] = { entry: kept, credential: rest };
      continue;
    }
    transfer.sites[site] = { entry, credential };
  }
  return { transfer, notes };
}

/** Why a vault read from an export cannot be restored, or undefined; never names a value. */
export function vaultTransferProblem(v: unknown): string | undefined {
  if (!isObject(v) || !isObject(v.sites)) return "it is not a vault";
  if (v.submit !== undefined && v.submit !== "confirm" && v.submit !== "auto") return "its submit policy is not valid";
  for (const [site, s] of Object.entries(v.sites)) {
    if (!SITE.test(site)) return `"${site}" is not a site key`;
    if (!isObject(s) || !isIndex({ version: 2, submit: "auto", sites: { [site]: s.entry } }))
      return `the index entry of ${site} is not valid`;
    const entry = s.entry as IndexSite;
    try {
      entry.origins.forEach(vaultOrigin);
    } catch (error) {
      return `an origin of ${site}: ${(error as Error).message}`;
    }
    if (!isObject(s.credential) || !isCredential({ ...s.credential, v: 1 }))
      return `the credentials of ${site} are not valid`;
    for (const p of (s.credential as Credential).passkeys ?? []) {
      const problem = passkeyProblem(p);
      if (problem) return `a passkey of ${site}: ${problem}`;
      if (!entry.origins.some((o) => rpIdCovers(p.rpId, new URL(o).hostname)))
        return `a passkey of ${site} is for ${p.rpId}, which covers none of its origins`;
    }
    if (((s.credential as Credential).passkeys?.length ?? 0) > MAX_PASSKEYS)
      return `${site} holds more than ${MAX_PASSKEYS} passkeys`;
  }
  return undefined;
}

/** What a policy leaves of an exported site: the credential to restore (none to skip it), and why. */
function transferSite(
  id: string,
  site: string,
  given: Credential,
  policy: IdentityPolicy | undefined,
): { credential?: Credential; notes: string[] } {
  if (policy?.disabled?.includes("login"))
    return { notes: [`${site}: identity "${id}" has "login" in its policy's disabled list`] };
  if (!policy?.disabled?.includes("passkey") || !given.passkeys?.length) return { credential: given, notes: [] };
  if (given.password === undefined)
    return {
      notes: [`${site}: identity "${id}" has "passkey" in its policy's disabled list, and it holds only passkeys`],
    };
  const { passkeys: _left, ...rest } = given;
  return {
    credential: rest,
    notes: [`the passkeys of ${site}: identity "${id}" has "passkey" in its policy's disabled list`],
  };
}

/**
 * How a restored site merges with the same site here: the export's origins and this machine's
 * (each checked, no repeats), and the export's passkeys, then this machine's that the export does
 * not hold (by credential ID). Nothing of this machine's is dropped: a merge that would hold more
 * than MAX_PASSKEYS passkeys, or more than MAX_ORIGINS origins, leaves the site as it is here
 * (`keep` says why). `kept` names this machine's passkeys that stay, by label; never a key.
 */
function mergeSite(
  site: string,
  exportedOrigins: readonly string[],
  localOrigins: readonly string[],
  exported: readonly PasskeyCredential[],
  local: readonly PasskeyCredential[],
): { keep: string } | { origins: string[]; passkeys: PasskeyCredential[]; kept: string[] } {
  const origins = [...new Set([...exportedOrigins, ...localOrigins].map(vaultOrigin))];
  const ids = new Set(exported.map((p) => p.credentialId));
  const mine = local.filter((p) => !ids.has(p.credentialId));
  const passkeys = [...exported, ...mine];
  if (passkeys.length > MAX_PASSKEYS)
    return { keep: `${site}: kept as it is here, the merge would hold more than ${MAX_PASSKEYS} passkeys` };
  if (origins.length > MAX_ORIGINS)
    return { keep: `${site}: kept as it is here, the merge would hold more than ${MAX_ORIGINS} origins` };
  return { origins, passkeys, kept: mine.map((p) => p.label) };
}

/** Why a restore leaves a site as it is here: its item is one this version cannot parse. */
function unreadableTransfer(site: string): string {
  return `${site}: kept as it is here, this turno-browser cannot read its secret store item`;
}

/** What `vaultTransferIn` would do, site by site; never a value. */
export interface VaultTransferPlan {
  /** Sites the vault here does not hold yet. */
  added: string[];
  /**
   * Sites it holds: the export's username, password and TOTP secret replace this machine's, the
   * origins are both sides', and `keeps` names this machine's passkeys that the export does not
   * hold, which stay.
   */
  replaced: { site: string; keeps: string[] }[];
  /** Sites and passkeys not restored, and why (a site kept as it is here among them). */
  skipped: string[];
}

function checkTransfer(id: string, transfer: VaultTransfer, env: NodeJS.ProcessEnv, mustExist = true): void {
  assertIdentityId(id);
  if (mustExist && !existsDir(identityDir(id, env)))
    throw new VaultError(`identity "${id}" does not exist (${names().browser} add ${id})`);
  const problem = vaultTransferProblem(transfer);
  if (problem) throw new VaultError(`the vault in the export is damaged: ${problem}`);
}

/**
 * What restoring an exported vault would do here, without changing anything: the same policy
 * filter and merge as `vaultTransferIn`. `policy` stands for the identity's own (the one an
 * import's settings would bring, say); without it the identity's current policy applies. The
 * identity need not exist yet: then every site is added.
 */
export async function vaultTransferPlan(
  id: string,
  transfer: VaultTransfer,
  options: VaultOptions & { policy?: IdentityPolicy } = {},
): Promise<VaultTransferPlan> {
  const env = options.env ?? process.env;
  checkTransfer(id, transfer, env, false);
  const policy = "policy" in options ? options.policy : readIdentitySettings(id, env)?.policy;
  const plan: VaultTransferPlan = { added: [], replaced: [], skipped: [] };
  const index = readIndex(id, env);
  const sites = Object.entries(transfer.sites);
  // The items are read whatever the index says, as `vaultTransferIn` does; an identity that does
  // not exist yet holds none.
  const store = sites.length && existsDir(identityDir(id, env)) ? storeOf(options) : undefined;
  for (const [site, { entry, credential: given }] of sites) {
    const { credential, notes } = transferSite(id, site, given, policy);
    plan.skipped.push(...notes);
    if (!credential) continue;
    const read = store ? await readItem(store, vaultItem(id, site), site) : { raw: undefined, credential: undefined };
    if (read.raw !== undefined && !read.credential) {
      plan.skipped.push(unreadableTransfer(site));
      continue;
    }
    const known = Object.hasOwn(index.sites, site);
    if (!known && read.raw === undefined) {
      plan.added.push(site);
      continue;
    }
    const local = read.credential?.passkeys ?? [];
    const merged = mergeSite(
      site,
      entry.origins,
      known ? index.sites[site]!.origins : [],
      credential.passkeys ?? [],
      local,
    );
    if ("keep" in merged) plan.skipped.push(merged.keep);
    else plan.replaced.push({ site, keeps: merged.kept });
  }
  return plan;
}

/**
 * Restores an exported vault into the identity: each site's item goes to this machine's secret
 * store and its index entry keeps the export's state. A site the vault holds already takes the
 * export's username, password and TOTP secret, both sides' origins, and its passkeys merged by
 * credential ID: the export's, then this machine's that the export does not hold (with their own
 * state). A merge that would hold too many passkeys or origins leaves that site as it is here,
 * so nothing of this machine's is ever dropped. Sites only here stay. The export's submit policy
 * applies only when the person did not choose one here. A policy with "login" disabled restores
 * nothing, and one with "passkey" disabled restores no passkey. `kept` names this machine's passkeys that stayed, as `<site>: "<label>"`.
 */
export async function vaultTransferIn(
  id: string,
  transfer: VaultTransfer,
  options: VaultOptions = {},
): Promise<{ added: string[]; replaced: string[]; skipped: string[]; kept: string[] }> {
  const env = options.env ?? process.env;
  checkTransfer(id, transfer, env);
  const done = { added: [] as string[], replaced: [] as string[], skipped: [] as string[], kept: [] as string[] };
  const sites = Object.entries(transfer.sites);
  const policy = readIdentitySettings(id, env)?.policy;
  const store = sites.length ? storeOf(options) : undefined;
  for (const [site, { entry, credential: given }] of sites) {
    const { credential, notes } = transferSite(id, site, given, policy);
    done.skipped.push(...notes);
    if (!credential) continue;
    const item = vaultItem(id, site);
    await withItemLock(item, async () => {
      const read = await readItem(store!, item, site);
      // An item this version cannot parse stays as it is; one it can keeps its passkeys, whatever
      // the index says (an index that lost the site must not drop them).
      if (read.raw !== undefined && !read.credential) {
        done.skipped.push(unreadableTransfer(site));
        return;
      }
      const index = readIndex(id, env);
      const known = Object.hasOwn(index.sites, site);
      const local = read.credential?.passkeys ?? [];
      const localOrigins = known ? index.sites[site]!.origins : [];
      const merged = mergeSite(site, entry.origins, localOrigins, credential.passkeys ?? [], local);
      if ("keep" in merged) {
        done.skipped.push(merged.keep);
        return;
      }
      const { passkeys: _given, ...values } = credential;
      await writeItem(
        store!,
        item,
        site,
        { ...values, ...(merged.passkeys.length ? { passkeys: merged.passkeys } : {}) },
        read.raw,
      );
      const { passkeys: _count, passkeyState, ...rest } = entry;
      const state = { ...(known ? index.sites[site]?.passkeyState : undefined), ...passkeyState };
      index.sites[site] = { ...rest, origins: merged.origins, ...passkeyEntry(merged.passkeys, state) };
      writeIndex(id, index, env);
      (known || read.raw !== undefined ? done.replaced : done.added).push(site);
      done.kept.push(...merged.kept.map((label) => `${site}: "${label}"`));
    });
  }
  // With "login" disabled nothing was restored, and the export's submit policy does not apply either.
  if (transfer.submit && !policy?.disabled?.includes("login")) {
    const index = readIndex(id, env);
    if (!index.submitChosen && !(transfer.submit === "auto" && policy?.autoSubmit === false)) {
      index.submit = transfer.submit;
      index.submitChosen = true;
      writeIndex(id, index, env);
    }
  }
  return done;
}
