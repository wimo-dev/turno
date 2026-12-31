import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFileSync } from "turno-core/paths";
import type { BrowserContext } from "patchright-core";
import { droppedChromeDefaults } from "./chrome-features.js";
import { identityBrowserLaunch } from "./browsers.js";
import { launchChrome } from "./chrome-launch.js";
import { clearHealth } from "./health.js";
import { IdentityError, addIdentity, assertIdentityId, identityDir, identityExists } from "./identities.js";
import { identityStateDir } from "./ids.js";
import { ensureProfileFree, startedChromePid } from "./lifecycle.js";
import { acquireRuntimeLock } from "./runtime-lock.js";
import { SEALED_FORMAT, SealError, seal, unseal } from "./sealed.js";
import { names } from "./names.js";
import type { SecretStore } from "turno-core/secrets";
import {
  type VaultTransfer,
  type VaultTransferNotes,
  vaultTransferIn,
  vaultTransferOut,
  vaultTransferProblem,
} from "./vault.js";
import {
  type IdentitySettings,
  SYSTEM_MEDIA,
  type SettingsPatch,
  chromeEnv,
  identityFormatVersion,
  keychainArgs,
  launchSettings,
  patchProblems,
  readIdentitySettings,
  systemTimezone,
  writeIdentitySettings,
} from "./settings.js";

/**
 * Session export and import: an identity's cookies, localStorage and IndexedDB, as
 * Playwright's storageState, and its identity.json settings, sealed under a passphrase
 * (sealed.ts) with an expiry inside the encrypted payload. For moving a signed-in identity to
 * another machine or account, or keeping a short-lived backup. The vault is part of it only
 * with `withVault` (`export --with-vault`): each site's secret store item and index entry
 * (`VaultTransfer`), which import writes into the target's secret store. Without it the export
 * does not read the secret store. Exports made before the settings were part of it hold only the
 * session, and still import.
 */

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

interface Payload {
  kind: "turno-browser-session";
  identity: string;
  createdAt: string;
  expiresAt: string;
  storageState: StorageState;
  /** identity.json as it was on export; absent in exports from older turno-browser releases. */
  settings?: Record<string, unknown>;
  /** The vault, only from `export --with-vault`. */
  vault?: VaultTransfer;
}

export interface ExportOptions {
  passphrase: string;
  /** How long the export can be imported, in milliseconds (default 7 days, at most 90). */
  expiresInMs?: number;
  /** Carry the identity's vault: every value it holds, which file and passphrase then sign in with. */
  withVault?: boolean;
  env?: NodeJS.ProcessEnv;
  /** The secret store the vault is read from (tests pass a fake); default: this machine's. */
  store?: SecretStore;
  now?: Date;
}

export interface SessionSummary {
  identity: string;
  createdAt: string;
  expiresAt: string;
  cookies: number;
  origins: number;
  /** True when the export carries the identity's settings (identity.json). */
  settings: boolean;
  /** What the export carries of the vault (`--with-vault`): counts only. */
  vault?: { sites: number; passkeys: number };
}

const DEFAULT_EXPIRY_MS = 7 * 24 * 3600_000;
const MAX_EXPIRY_MS = 90 * 24 * 3600_000;

/** Open the identity's profile headless, with its settings, hold its lock, and run `use`. */
export async function withProfile<T>(
  id: string,
  env: NodeJS.ProcessEnv,
  holder: "export" | "import" | "clear-site",
  use: (ctx: BrowserContext) => Promise<T>,
  offline = false,
): Promise<T> {
  await ensureProfileFree(id, env);
  const settings = readIdentitySettings(id, env);
  const held = acquireRuntimeLock(id, env, { holder });
  try {
    const dir = identityDir(id, env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const applied = launchSettings(settings, [], systemTimezone());
    const launchFor = { id, browser: settings?.browser, env };
    const ctx = await launchChrome(dir, launchFor, {
      ...identityBrowserLaunch(settings, env, names().browser),
      headless: true,
      viewport: null,
      ...(offline ? { offline: true, serviceWorkers: "block" } : {}),
      ...(applied.args.length ? { args: applied.args } : {}),
      ...(applied.timezoneId ? { timezoneId: applied.timezoneId } : {}),
      ...SYSTEM_MEDIA,
      ignoreDefaultArgs: [...droppedChromeDefaults(), ...(keychainArgs(settings).ignoreDefaultArgs ?? [])],
      // Chrome gets the caller's environment (HOME, XDG dirs), not this process's, and the
      // identity's time zone and locale (`launchSettings`).
      env: { ...chromeEnv(env), ...applied.env },
    });
    const pid = startedChromePid(dir);
    if (pid !== undefined) held.update({ chromePid: pid, pgid: pid });
    try {
      return await use(ctx);
    } finally {
      await ctx.close().catch(() => undefined);
    }
  } finally {
    held.release();
  }
}

/** Most origins an export visits; a profile with more keeps only these (the first found). */
const MAX_ORIGINS = 2_000;

function originOf(text: string): string | undefined {
  try {
    const u = new URL(text);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The origins that may hold site storage in a profile. Playwright's storageState reads
 * localStorage and IndexedDB only for origins the context opened since it started, which for a
 * profile just opened is none; these are what export opens first. They come from the IndexedDB
 * folder names (`https_example.com_0.indexeddb.leveldb`), the origin keys in the Local Storage
 * database (`META:https://example.com`), and the cookies' hosts.
 */
export function profileOrigins(profileDir: string, cookies: { domain: string; secure: boolean }[]): string[] {
  const found = new Set<string>();
  const add = (o: string | undefined) => {
    if (o && found.size < MAX_ORIGINS) found.add(o);
  };
  const base = join(profileDir, "Default");
  for (const name of listDir(join(base, "IndexedDB"))) {
    const m = /^(https?)_(.+)_(\d+)\.indexeddb\.(leveldb|blob)$/.exec(name);
    if (m) add(originOf(`${m[1]}://${m[2]}${m[3] === "0" ? "" : `:${m[3]}`}`));
  }
  const leveldb = join(base, "Local Storage", "leveldb");
  for (const name of listDir(leveldb)) {
    if (!/\.(log|ldb)$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(join(leveldb, name), "latin1");
    } catch {
      continue;
    }
    for (const m of text.matchAll(
      /(?:META:|_)(https?:\/\/[a-z0-9.-]+(?::\d{1,5})?|https?:\/\/\[[0-9a-f:]+\](?::\d{1,5})?)/gi,
    ))
      add(originOf(m[1]!));
  }
  for (const c of cookies) {
    const host = c.domain.replace(/^\./, "");
    add(originOf(`https://${host}`));
    if (!c.secure) add(originOf(`http://${host}`));
  }
  return [...found];
}

/**
 * Open each origin in one page whose requests are all answered locally with an empty
 * document, so the context knows them and storageState reads their storage. Nothing goes to
 * the network.
 */
async function visitOrigins(ctx: BrowserContext, origins: string[], strict = false): Promise<void> {
  if (!origins.length) return;
  const page = await ctx.newPage();
  try {
    await page.route("**/*", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title></title>" }),
    );
    for (const origin of origins) {
      await page.goto(`${origin}/`, { waitUntil: "commit", timeout: 10_000 }).catch((error) => {
        if (strict) throw error;
      });
    }
  } finally {
    await page.close().catch(() => undefined);
  }
}

/** Reads stored values for flow export without keeping a copy or sending requests to their sites. */
export async function readFlowExportStorage(
  id: string,
  env: NodeJS.ProcessEnv,
  addresses: readonly unknown[],
): Promise<StorageState | undefined> {
  const dir = identityDir(id, env);
  const defaultProfile = join(dir, "Default");
  if (!["Cookies", "Network/Cookies", "Local Storage"].some((item) => existsSync(join(defaultProfile, item))))
    return undefined;
  return await withProfile(
    id,
    env,
    "export",
    async (ctx) => {
      const origins = new Set(profileOrigins(dir, await ctx.cookies()));
      for (const address of addresses) {
        const origin = typeof address === "string" ? originOf(address) : undefined;
        if (origin) origins.add(origin);
      }
      await visitOrigins(ctx, [...origins], true);
      return await ctx.storageState();
    },
    true,
  );
}

function summary(p: Payload): SessionSummary {
  return {
    identity: p.identity,
    createdAt: p.createdAt,
    expiresAt: p.expiresAt,
    cookies: p.storageState.cookies.length,
    origins: p.storageState.origins.length,
    settings: p.settings !== undefined,
    ...(p.vault
      ? {
          vault: {
            sites: Object.keys(p.vault.sites).length,
            passkeys: Object.values(p.vault.sites).reduce((n, s) => n + (s.credential.passkeys?.length ?? 0), 0),
          },
        }
      : {}),
  };
}

/** The sealed export of an identity's session, and what it holds (counts only). */
export async function exportSession(
  id: string,
  options: ExportOptions,
): Promise<{ sealed: string; summary: SessionSummary; vaultNotes?: VaultTransferNotes }> {
  const env = options.env ?? process.env;
  assertIdentityId(id);
  if (!identityExists(id, env)) throw new IdentityError(`identity "${id}" does not exist`);
  const expiresIn = options.expiresInMs ?? DEFAULT_EXPIRY_MS;
  if (!(expiresIn > 0 && expiresIn <= MAX_EXPIRY_MS))
    throw new SealError("the expiry must be more than 0 and at most 90 days");
  const settings = readIdentitySettings(id, env);
  // Before Chrome opens: a secret store that cannot be read stops the export first.
  const vault = options.withVault
    ? await vaultTransferOut(id, { env, ...(options.store ? { store: options.store } : {}) })
    : undefined;
  const storageState = await withProfile(id, env, "export", async (ctx) => {
    await visitOrigins(ctx, profileOrigins(identityDir(id, env), await ctx.cookies()));
    return await ctx.storageState({ indexedDB: true });
  });
  const now = options.now ?? new Date();
  const payload: Payload = {
    kind: "turno-browser-session",
    identity: id,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + expiresIn).toISOString(),
    storageState,
    ...(settings ? { settings: exportedSettings(settings) } : {}),
    ...(vault ? { vault: vault.transfer } : {}),
  };
  return {
    sealed: await seal(payload, options.passphrase),
    summary: summary(payload),
    ...(vault ? { vaultNotes: vault.notes } : {}),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isPayload(v: unknown): v is Payload {
  if (!isObject(v) || v.kind !== "turno-browser-session" || typeof v.identity !== "string") return false;
  if (typeof v.createdAt !== "string" || typeof v.expiresAt !== "string" || Number.isNaN(Date.parse(v.expiresAt)))
    return false;
  const s = v.storageState;
  if (v.settings !== undefined && !isObject(v.settings)) return false;
  return isObject(s) && Array.isArray(s.cookies) && Array.isArray(s.origins);
}

function checkPayload(v: unknown, now: Date): Payload {
  if (!isPayload(v)) throw new SealError("this session export is damaged (its content is not a session)");
  const problem = v.vault === undefined ? undefined : vaultTransferProblem(v.vault);
  if (problem) throw new SealError(`this session export is damaged (its vault: ${problem})`);
  if (now.getTime() > Date.parse(v.expiresAt))
    throw new SealError(`this session export expired on ${v.expiresAt}; export it again`);
  return v;
}

/** What `readSessionExport` returned, with the text it read: `importSession` takes it only for that text. */
const opened = new WeakMap<object, string>();

/** Decrypt and check an export without touching any identity: what `import --dry-run` shows. */
export async function readSessionExport(
  text: string,
  passphrase: string,
  now: Date = new Date(),
): Promise<{ payload: Payload; summary: SessionSummary }> {
  const payload = checkPayload(await unseal(text, passphrase), now);
  const result = { payload, summary: summary(payload) };
  opened.set(result, text);
  return result;
}

export interface ImportOptions {
  passphrase: string;
  /** Import into this identity instead of the one the export came from. */
  as?: string;
  /** Use the export's policy instead of keeping this identity's own. */
  takePolicy?: boolean;
  /**
   * The settings plan the person saw and confirmed (`importSettingsPlan`): import stops before
   * changing anything when the plan it works out now differs from it.
   */
  settingsPlan?: SettingsPlan;
  /**
   * What `readSessionExport` returned for this same text: import takes the session from it
   * instead of deriving the key again (the expiry is checked again). Anything else is ignored.
   */
  opened?: Awaited<ReturnType<typeof readSessionExport>>;
  env?: NodeJS.ProcessEnv;
  /** The secret store an exported vault goes to (tests pass a fake); default: this machine's. */
  store?: SecretStore;
  now?: Date;
}

/** One identity.json key import changes: its value before and after (undefined: not set). */
interface SettingsChange {
  key: string;
  from?: unknown;
  to?: unknown;
}

/**
 * What import does with the settings an export carries, worked out before anything is written,
 * so the person sees it (and confirms the risky part) first.
 */
export interface SettingsPlan {
  /** The change to identity.json: a value sets a key, `null` removes it. */
  patch: SettingsPatch;
  /** The keys whose value changes, with the old and the new value. */
  changes: SettingsChange[];
  /** The keys left out, each with why; the identity keeps its own value of each. */
  leftOut: { key: string; why: string }[];
  /** The changed keys that send data elsewhere or loosen what the agent may do: import needs a person's yes. */
  risky: string[];
}

/** Keys of identity.json that belong to the machine, never carried from another one. */
const MACHINE_KEYS: Record<string, string> = {
  browser: "it names a browser on the machine the export came from (a path, or one installed there)",
  attach: "it connects to a Chrome running on the machine the export came from",
  keychain: "where Chrome keeps its cookie key belongs to each machine's secret store",
};

/**
 * Keys only the person sets, with `turno-browser set` on each machine: an export leaves them out,
 * an import never brings them, and the identity keeps its own value.
 */
const PERSON_KEYS: Record<string, string> = {
  cdp: "set CDP consent again from your own terminal",
  typeCodes: "off here: only turno-browser set <id> --type-codes, run in your own terminal, turns it on",
  consent: "off here: only turno-browser set <id> --consent full, run in your own terminal, turns it on",
  extensions:
    "none here: the folders are this machine's; turno-browser set <id> --extension <folder>, run in your own terminal, adds one",
  geolocation: "the system's here: only turno-browser set <id> --geolocation, run in your own terminal, sets one",
  windowColor: "off here: only turno-browser set <id> --window-color on, run in your own terminal, turns it on",
};

/** identity.json as an export holds it: without the keys only the person sets (`PERSON_KEYS`). */
const exportedSettings = (settings: IdentitySettings) =>
  Object.fromEntries(Object.entries(settings).filter(([key]) => !(key in PERSON_KEYS)));

/**
 * Keys whose change sends page content or traffic elsewhere, records it, lets the agent do
 * more, or shares the browser with more sessions: an import that changes one needs a person's
 * yes, even for a new identity.
 */
const RISKY_KEYS = ["lastClick", "proxy", "egress", "shape", "act", "live", "record", "policy", "sharing"];

/** Values that let the person see less of what the agent does: risky too. */
const RISKY_VALUES: Record<string, unknown> = { sidePanel: false, notify: false, cursor: "off", presence: "fast" };

const isRisky = (c: SettingsChange) =>
  RISKY_KEYS.includes(c.key) || (c.key in RISKY_VALUES && c.to === RISKY_VALUES[c.key]);

/** Keys whose value names secret store items (`keychain:<item>`), which an export never holds. */
const usesSecretStore = (value: unknown) => JSON.stringify(value).includes('"keychain:');

/** Keys turno writes itself: the format, and the dates (the importing identity keeps its `created`). */
const OWN_KEYS = new Set(["version", "created", "updated"]);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The plan that gives the identity the exported settings: every key the export has, and
 * removing the ones it does not have. Left out, keeping this identity's value: the keys that
 * belong to the machine, the keys only the person sets (`PERSON_KEYS`), an engine other than Chrome (the session is a Chrome profile), keys
 * that name secret store items, and the policy unless `takePolicy` (a bundle without a policy
 * never removes this identity's). A value this turno-browser refuses is left out alone, with
 * why. An older format goes through `writeIdentitySettings`, which writes the format its keys
 * need; a newer one is left out whole.
 */
export function planSettings(
  exported: Record<string, unknown>,
  current: IdentitySettings | undefined,
  options: { takePolicy?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): SettingsPlan {
  const version = exported.version;
  // A policy with a captcha kind is written as format 22 (settings.ts); an export carrying it is
  // read here the same way, whether or not the environment writes that format yet.
  const policy = exported.policy;
  const captchaEntry =
    typeof policy === "object" &&
    policy !== null &&
    Array.isArray((policy as { disabled?: unknown }).disabled) &&
    ((policy as { disabled: unknown[] }).disabled ?? []).some((f) => typeof f === "string" && f.startsWith("captcha:"));
  const maxVersion = Math.max(identityFormatVersion(env), captchaEntry ? 22 : 0);
  if (typeof version === "number" && version > maxVersion) {
    const why = `identity.json is format ${version}, from a newer turno-browser (this one reads up to ${maxVersion}); update turno-browser and import again`;
    const keys = Object.keys(exported).filter((k) => !OWN_KEYS.has(k));
    return { patch: {}, changes: [], risky: [], leftOut: keys.map((key) => ({ key, why })) };
  }
  const own = (current ?? {}) as Record<string, unknown>;
  const leftOut: SettingsPlan["leftOut"] = [];
  const kept = new Set<string>([...Object.keys(MACHINE_KEYS), ...Object.keys(PERSON_KEYS), "policy"]);
  const wanted: [string, unknown][] = [];
  for (const [key, value] of Object.entries(exported)) {
    if (OWN_KEYS.has(key) || value === undefined) continue;
    const why =
      MACHINE_KEYS[key] ??
      PERSON_KEYS[key] ??
      (key === "engine" && value !== "chrome"
        ? `the session is a Chrome profile, and engine "${String(value)}" does not open it; set it here if you want it`
        : undefined) ??
      (key === "policy" && !options.takePolicy && !same(value, own.policy)
        ? "this identity keeps its own policy; pass --take-policy to use the export's"
        : undefined) ??
      (usesSecretStore(value)
        ? "it uses secret store items (keychain:<item>), which an export never holds: store them here, then set it again"
        : undefined);
    if (why) {
      leftOut.push({ key, why });
      kept.add(key);
    } else wanted.push([key, value]);
  }
  for (const key of Object.keys(own))
    if (!OWN_KEYS.has(key) && !kept.has(key) && !(key in exported)) wanted.push([key, null]);
  // One value this turno-browser refuses leaves out only that key: add them one by one.
  const patch: Record<string, unknown> = {};
  const whole = Object.fromEntries(wanted);
  if (patchProblems(current, whole as SettingsPatch, env).length) {
    for (const [key, value] of wanted) {
      const problems = patchProblems(current, { ...patch, [key]: value } as SettingsPatch, env);
      if (problems.length) leftOut.push({ key, why: `this turno-browser refuses it: ${problems.join("; ")}` });
      else patch[key] = value;
    }
  } else Object.assign(patch, whole);
  const changes: SettingsChange[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (same(own[key], value === null ? undefined : value)) continue;
    changes.push({
      key,
      ...(own[key] !== undefined ? { from: own[key] } : {}),
      ...(value !== null ? { to: value } : {}),
    });
  }
  const risky = changes.filter(isRisky).map((c) => c.key);
  return { patch: patch as SettingsPatch, changes, leftOut, risky };
}

/** The settings plan of an export for identity `id` here, as import would apply it (`planSettings`). */
export function importSettingsPlan(
  exported: Record<string, unknown>,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { takePolicy?: boolean } = {},
): SettingsPlan {
  return planSettings(exported, readIdentitySettings(id, env), options, env);
}

/**
 * Replace an identity's cookies, localStorage and IndexedDB with an export's (creating the
 * identity when it does not exist), then apply its settings plan (`planSettings`, worked out
 * before anything changes) when the export has settings. The caller shows the plan and confirms
 * first when the identity exists or the plan is risky: what it had is gone afterwards. An export
 * with the vault restores it last (`vaultTransferIn`): its sites replace the same sites here.
 */
export async function importSession(
  text: string,
  options: ImportOptions,
): Promise<
  SessionSummary & {
    created: boolean;
    settingsPlan?: SettingsPlan;
    vaultRestored?: Awaited<ReturnType<typeof vaultTransferIn>>;
  }
> {
  const env = options.env ?? process.env;
  const reuse = options.opened !== undefined && opened.get(options.opened) === text ? options.opened : undefined;
  const payload = reuse
    ? checkPayload(reuse.payload, options.now ?? new Date())
    : (await readSessionExport(text, options.passphrase, options.now)).payload;
  const s = summary(payload);
  const id = options.as ?? payload.identity;
  assertIdentityId(id);
  const settingsPlan = payload.settings
    ? importSettingsPlan(payload.settings, id, env, { takePolicy: options.takePolicy === true })
    : undefined;
  if (options.settingsPlan && !same(options.settingsPlan.patch, settingsPlan?.patch))
    throw new IdentityError(
      `the settings of "${id}" changed after import showed what it would change; nothing was imported, run it again`,
    );
  const created = !identityExists(id, env);
  if (created) addIdentity(id, env);
  await withProfile(id, env, "import", (ctx) => ctx.setStorageState(payload.storageState));
  clearHealth(id, env);
  // After the session: the settings left out are the ones that change how the profile opens.
  if (settingsPlan && Object.keys(settingsPlan.patch).length) writeIdentitySettings(id, settingsPlan.patch, env);
  // Last: the policy it checks may be the one the settings just brought.
  const vaultRestored = payload.vault
    ? await vaultTransferIn(id, payload.vault, { env, ...(options.store ? { store: options.store } : {}) })
    : undefined;
  return {
    ...s,
    identity: id,
    created,
    ...(settingsPlan ? { settingsPlan } : {}),
    ...(vaultRestored ? { vaultRestored } : {}),
  };
}

/** `<state>/browser/identities/<id>/exports.json`: the files `export` wrote, for `remove`. */
function exportsRecordPath(id: string, env: NodeJS.ProcessEnv): string {
  return join(identityStateDir(id, env), "exports.json");
}

/**
 * The files recorded for the identity, and the record's file. `error` says why a record that is
 * there could not be read or parsed; it then has none.
 */
export function exportRecord(id: string, env: NodeJS.ProcessEnv): { file: string; files: string[]; error?: string } {
  const file = exportsRecordPath(id, env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { file, files: [] };
    return { file, files: [], error: (err as Error).message };
  }
  try {
    const v = JSON.parse(text) as { files?: unknown };
    if (!Array.isArray(v?.files)) return { file, files: [], error: "it has no list of files" };
    return { file, files: v.files.filter((f): f is string => typeof f === "string") };
  } catch (err) {
    return { file, files: [], error: `not valid JSON (${(err as Error).message})` };
  }
}

/**
 * Remember a file `export` wrote for the identity (an absolute path), so `remove` can delete it.
 * A record that is there and cannot be read is kept as it is (it names other exports): this throws.
 */
export function recordExportFile(id: string, file: string, env: NodeJS.ProcessEnv = process.env): void {
  const current = exportRecord(id, env);
  if (current.error) throw new Error(`${current.file} could not be read (${current.error}); it was left as it is`);
  const files = [...new Set([...current.files, file])];
  const record = current.file;
  mkdirSync(identityStateDir(id, env), { recursive: true, mode: 0o700 });
  const tmp = `${record}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, files }, null, 2)}\n`, { mode: 0o600 });
  replaceFileSync(tmp, record);
}

/**
 * The exports of the identity that are still where `export` wrote them and still hold a sealed
 * session: a file replaced by something else since is not one of them. `unreadable` lists the
 * recorded files that are there and cannot be read, so it is not known whether they still are.
 */
export function exportFiles(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): { files: string[]; unreadable: { file: string; error: string }[] } {
  const files: string[] = [];
  const unreadable: { file: string; error: string }[] = [];
  for (const file of exportRecord(id, env).files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") unreadable.push({ file, error: (err as Error).message });
      continue;
    }
    try {
      if ((JSON.parse(text) as { format?: unknown }).format === SEALED_FORMAT) files.push(file);
    } catch {
      /* not a sealed session: something else is there now */
    }
  }
  return { files, unreadable };
}
