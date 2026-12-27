import { VAULT_NAMES } from "./vault.js";

/**
 * Options that are off by default because they give up some of turno's protection: each one is
 * the person's choice, made with a warning that says what it exposes. Nothing here is read at
 * launch or by a tool yet: this module holds what every option shares, for the changes that turn
 * each one on.
 *
 * Two tiers, and two exports that ask on every run:
 *
 * - **Consent record.** Written only by `turno-browser set <id> --<option> allow` after the
 *   person reads the warning, as one record per option:
 *
 *       "chromeLaunch": {
 *         "singleRenderer": { "allow": "2026-12-27T09:12:00.000Z", "warning": 1, "from": "terminal" }
 *       }
 *
 *   `allow` is when the person answered (UTC), `warning` the version of the text they read,
 *   `answered: "yes"` that `--yes` gave the answer, `from` where it was given (`terminal`, or
 *   `script` for `--yes` without one; absent for a record no turno command wrote), and `named`
 *   what the warning named that can grow. A record never holds a value, a key or a path. An
 *   absent record is off: there is no `false`.
 * - **Warning line.** A plain setting (`true`), written from anywhere, with one line on `set`
 *   and at launch.
 * - **Per run.** The two exports (`flows export --literal-secrets`, `export --plaintext`) keep no
 *   setting: they show their warning and ask every time.
 *
 * A record counts as absent when its warning version is older than the option's, and, for the
 * secret options, when the vault gained a site or an item the record does not name.
 */

/** The options of the consent-record tier, by their path in identity.json. */
export const RECORD_OPTIONS = {
  mainWorld: {
    path: ["mainWorld"],
    flag: "--main-world-signals",
    feature: "main_world",
    yes: true,
    warning: 1,
    receipt: "main_world",
  },
  noSandbox: {
    path: ["chromeLaunch", "noSandbox"],
    flag: "--chrome-no-sandbox",
    feature: "chrome_launch",
    yes: false,
    warning: 1,
    receipt: "chrome.no_sandbox",
  },
  noSiteIsolation: {
    path: ["chromeLaunch", "noSiteIsolation"],
    flag: "--chrome-no-site-isolation",
    feature: "chrome_launch",
    yes: true,
    warning: 1,
    receipt: "chrome.no_site_isolation",
  },
  singleRenderer: {
    path: ["chromeLaunch", "singleRenderer"],
    flag: "--chrome-single-renderer",
    feature: "chrome_launch",
    yes: true,
    warning: 1,
    receipt: "chrome.single_renderer",
  },
  echo: {
    path: ["secretExposure", "echo"],
    flag: "--secret-echo",
    feature: "secret_exposure",
    yes: false,
    warning: 1,
    receipt: "secret.echo",
  },
  lengthMask: {
    path: ["secretExposure", "lengthMask"],
    flag: "--secret-length-mask",
    feature: "secret_exposure",
    yes: false,
    warning: 1,
    receipt: "secret.length_mask",
  },
  filledPageScripts: {
    path: ["secretExposure", "filledPageScripts"],
    flag: "--secret-filled-page-scripts",
    feature: "secret_exposure",
    yes: false,
    warning: 1,
    receipt: "secret.filled_page_scripts",
  },
  unredactedCaptions: {
    path: ["unredactedCaptions"],
    flag: "--unredacted-captions",
    feature: "unredacted_captions",
    yes: false,
    warning: 1,
    receipt: "video.unredacted_captions",
  },
} as const satisfies Record<
  string,
  { path: readonly string[]; flag: string; feature: string; yes: boolean; warning: number; receipt: string }
>;

export type RecordOption = keyof typeof RECORD_OPTIONS;

/** The options of the warning-line tier: a `true` setting each. */
export const LINE_OPTIONS = {
  instantAnimations: {
    flag: "--instant-animations",
    feature: "instant_animations",
    receipt: "input.instant_animations",
  },
  skipStableCheck: { flag: "--skip-stable-check", feature: "skip_stable_check", receipt: "input.skip_stable_check" },
  bloodAccounts: { flag: "--blood-accounts", feature: "blood_accounts", receipt: "engine.blood_accounts" },
} as const satisfies Record<string, { flag: string; feature: string; receipt: string }>;

export type LineOption = keyof typeof LINE_OPTIONS;

/** The two exports that ask on every run, with the version of their warnings. */
export const RUN_WARNINGS = { literalSecrets: 1, plaintextExport: 1 } as const;

/**
 * The policy features of these options, in the shape of `POLICY_FEATURES` (`policy.ts`): no
 * tools to remove, and the setting each one refuses while the policy names it. `plain_export`
 * has no setting: it refuses the two exports.
 */
export const RISK_POLICY_FEATURES = {
  main_world: { tools: [], setting: "mainWorld" },
  chrome_launch: { tools: [], setting: "chromeLaunch" },
  secret_exposure: { tools: [], setting: "secretExposure" },
  unredacted_captions: { tools: [], setting: "unredactedCaptions" },
  plain_export: { tools: [] },
  instant_animations: { tools: [], setting: "instantAnimations" },
  skip_stable_check: { tools: [], setting: "skipStableCheck" },
  blood_accounts: { tools: [], setting: "bloodAccounts" },
} as const satisfies Record<string, { tools: readonly string[]; setting?: string }>;

/** What the main world wrappers cover; a version that covers more raises the warning. */
export const MAIN_WORLD_SIGNALS = ["timers", "fetch", "xhr", "websocket"] as const;

/** One item of a vault site that the secret options name: `password`, `totp`, `field:<name>`. */
type VaultItem = "password" | "totp" | `field:${string}`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Where a record of `option` sits in `settings`, when it does. */
function recordAt(settings: Record<string, unknown>, option: RecordOption): unknown {
  const [first, second] = RECORD_OPTIONS[option].path as readonly string[];
  const top = settings[first!];
  return second === undefined ? top : isObject(top) ? top[second] : undefined;
}

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;
/** An identity's name, as turno-browser takes it (`cli/do.ts`); `others` counts the rest. */
const IDENTITY = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A time in UTC that names a real moment: `2025-02-30T...` is refused, not moved to March. */
function utcTime(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const m = ISO_TIME.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d &&
    t.getUTCHours() === h &&
    t.getUTCMinutes() === mi &&
    t.getUTCSeconds() === se
  );
}

/** A vault item a record names, by the vault's own rules for site keys and field names. */
function vaultItem(i: unknown): boolean {
  if (i === "password" || i === "totp") return true;
  if (typeof i !== "string" || !i.startsWith("field:")) return false;
  const name = i.slice("field:".length);
  return VAULT_NAMES.field.test(name) && !VAULT_NAMES.builtIn.has(name);
}

function namedProblems(option: RecordOption, at: string, named: unknown, out: string[]): void {
  if (named === undefined) return;
  if (!isObject(named)) {
    out.push(`${at}.named must be an object`);
    return;
  }
  const only = (keys: string[]) => {
    for (const k of Object.keys(named)) if (!keys.includes(k)) out.push(`${at}.named has a key it does not take`);
  };
  if (option === "mainWorld") {
    only(["signals"]);
    const s = named.signals;
    if (
      !Array.isArray(s) ||
      s.length === 0 ||
      new Set(s).size !== s.length ||
      !s.every((x) => (MAIN_WORLD_SIGNALS as readonly unknown[]).includes(x))
    )
      out.push(
        `${at}.named.signals must list some of ${MAIN_WORLD_SIGNALS.map((x) => `"${x}"`).join(", ")}, once each`,
      );
  } else if (option === "noSandbox") {
    only(["vaultSites"]);
    const v = named.vaultSites;
    if (
      !isObject(v) ||
      !Object.entries(v).every(([k, n]) => IDENTITY.test(k) && Number.isInteger(n) && (n as number) >= 0)
    )
      out.push(`${at}.named.vaultSites must map identity names (and "others") to whole numbers`);
  } else if (option === "echo" || option === "lengthMask" || option === "filledPageScripts") {
    only(["sites"]);
    const sites = named.sites;
    if (
      !isObject(sites) ||
      !Object.entries(sites).every(
        ([k, items]) =>
          VAULT_NAMES.site.test(k) &&
          Array.isArray(items) &&
          new Set(items).size === items.length &&
          items.every(vaultItem),
      )
    )
      out.push(`${at}.named.sites must map vault site keys to lists of "password", "totp" and "field:<name>"`);
  } else out.push(`${at}.named is not taken by ${at}`);
}

/**
 * Problems with one record: exactly its keys, each in its shape. A message never repeats what
 * the file holds, only the shape to use.
 */
function recordProblems(option: RecordOption, record: unknown, out: string[]): void {
  const at = RECORD_OPTIONS[option].path.join(".");
  const shape = `{ "allow": "<time>", "warning": ${RECORD_OPTIONS[option].warning} }`;
  if (!isObject(record)) {
    out.push(
      `${at} must be a record like ${shape}, written by turno-browser set <id> ${RECORD_OPTIONS[option].flag} allow`,
    );
    return;
  }
  for (const k of Object.keys(record))
    if (!["allow", "warning", "answered", "from", "named"].includes(k))
      out.push(`${at} has a key a record does not take: it holds only allow, warning, answered, from and named`);
  if (!utcTime(record.allow)) out.push(`${at}.allow must be a time in UTC, like "2026-12-27T09:10:00.000Z"`);
  if (typeof record.warning !== "number" || !Number.isInteger(record.warning) || record.warning < 1)
    out.push(`${at}.warning must be a whole number from 1`);
  if (record.answered !== undefined) {
    if (record.answered !== "yes") out.push(`${at}.answered must be "yes", or left out`);
    else if (!RECORD_OPTIONS[option].yes) out.push(`${at} is answered only in your own terminal, never with --yes`);
  }
  if (record.from !== undefined && record.from !== "terminal" && record.from !== "script")
    out.push(`${at}.from must be "terminal" or "script"`);
  namedProblems(option, at, record.named, out);
}

/** Why an engine does not go with an option, or undefined when it does. */
function engineClash(option: RecordOption | LineOption, engine: string): string | undefined {
  if (option === "mainWorld") {
    if (engine === "attach")
      return "main world signals do not go with attach mode: the wrappers would run in your own tabs too";
    if (engine === "lightpanda") return "main world signals do not go with read mode";
    if (engine === "camoufox")
      return "main world signals do not go with Camoufox: it runs stock Playwright, whose wait already runs in the page's world";
  }
  if (option === "noSandbox" || option === "noSiteIsolation" || option === "singleRenderer") {
    if (engine === "attach")
      return "chrome launch options do not go with attach mode: turno does not start your Chrome";
    if (engine === "lightpanda" || engine === "camoufox")
      return `chrome launch options do not go with the ${engine} engine: they are Chrome's switches`;
  }
  if (option === "skipStableCheck" && (engine === "lightpanda" || engine === "camoufox"))
    return `skipStableCheck does not go with the ${engine} engine yet`;
  if (option === "instantAnimations" && engine === "lightpanda")
    return "instantAnimations does not go with read mode: it has no animations to speed up";
  if (option === "bloodAccounts" && engine !== "blood") return 'bloodAccounts goes only with "engine": "blood"';
  return undefined;
}

/**
 * Problems with the keys of these options in identity.json: each record's shape, the warning
 * lines' values, and the engines they do not go with. `engine` is what `engineOf` says
 * (`attach` wins).
 */
export function riskOptionProblems(settings: Record<string, unknown>, engine: string, out: string[]): void {
  for (const group of ["chromeLaunch", "secretExposure"] as const) {
    const g = settings[group];
    if (g === undefined) continue;
    if (!isObject(g)) {
      out.push(`${group} must be an object of records`);
      continue;
    }
    const known = (Object.keys(RECORD_OPTIONS) as RecordOption[]).filter((o) => RECORD_OPTIONS[o].path[0] === group);
    for (const k of Object.keys(g))
      if (!known.some((o) => RECORD_OPTIONS[o].path[1] === k))
        out.push(`${group} has a key it does not take: ${known.map((o) => RECORD_OPTIONS[o].path[1]).join(", ")}`);
  }
  for (const option of Object.keys(RECORD_OPTIONS) as RecordOption[]) {
    const record = recordAt(settings, option);
    if (record === undefined) continue;
    recordProblems(option, record, out);
    const clash = engineClash(option, engine);
    if (clash) out.push(clash);
  }
  for (const option of Object.keys(LINE_OPTIONS) as LineOption[]) {
    const v = settings[option];
    if (v === undefined) continue;
    if (v !== true) {
      out.push(`${option} must be true, or left out`);
      continue;
    }
    const clash = engineClash(option, engine);
    if (clash) out.push(clash);
  }
}

/** Where an option's effective state comes from. */
type RiskSource = "person" | "flag" | "config" | "turno" | "file";

/** One option that is on, or a record that counts as absent and why. */
export interface RiskState {
  option: RecordOption | LineOption;
  on: boolean;
  source?: RiskSource;
  /** The record's time. */
  at?: string;
  warning?: number;
  /** The record's `from`; absent on a record: written outside turno's commands. */
  from?: "terminal" | "script" | "outside";
  /** Why a record counts as absent, or why a flag keeps the option off. */
  note?: string;
}

/** What the server is started with, for the options a flag or a config file can turn on. */
interface LaunchFacts {
  /** The server's arguments (`mcp.toml`). */
  args?: readonly string[];
  /** The server's environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Playwright MCP's config file, as read. */
  config?: { browser?: { launchOptions?: { chromiumSandbox?: unknown; args?: unknown } } };
  /** turno runs this Chrome without its sandbox itself (Chrome for Testing on Linux). */
  turnoNoSandbox?: boolean;
}

/** One vault site, as its index says: never a value. */
export interface VaultSite {
  key: string;
  host?: string;
  items: readonly VaultItem[];
}

function configArgs(facts: LaunchFacts): string[] {
  const a = facts.config?.browser?.launchOptions?.args;
  return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
}

/**
 * What other than a record turns a Chrome launch option on, as the launch resolves it: a server
 * flag wins over the environment and both over the config file, and `--sandbox` keeps the
 * sandbox on against all three. Only turno's own case (Chrome for Testing on Linux, which has no
 * helper for the sandbox there) runs without it whatever the flags say.
 */
function launchSource(option: RecordOption, facts: LaunchFacts): { source?: RiskSource; keptOn?: boolean } {
  const args = facts.args ?? [];
  const config = configArgs(facts);
  if (option === "noSandbox") {
    if (facts.turnoNoSandbox) return { source: "turno" };
    if (args.includes("--sandbox")) return { keptOn: true };
    if (args.includes("--no-sandbox")) return { source: "flag" };
    const env = facts.env?.PLAYWRIGHT_MCP_SANDBOX?.trim().toLowerCase();
    if (env === "false" || env === "0") return { source: "flag" };
    if (env === "true" || env === "1") return { keptOn: true };
    if (facts.config?.browser?.launchOptions?.chromiumSandbox === false || config.includes("--no-sandbox"))
      return { source: "config" };
  }
  if (option === "noSiteIsolation" && config.includes("--disable-site-isolation-trials")) return { source: "config" };
  if (option === "singleRenderer" && config.includes("--renderer-process-limit=1")) return { source: "config" };
  return {};
}

/** The sites and items of `vault` that `named.sites` of a record does not list. */
function gained(named: unknown, vault: readonly VaultSite[]): string[] {
  const sites = isObject(named) && isObject(named.sites) ? named.sites : {};
  const out: string[] = [];
  for (const site of vault) {
    const listed = sites[site.key];
    if (!Array.isArray(listed)) out.push(site.key);
    else if (site.items.some((i) => !listed.includes(i))) out.push(site.key);
  }
  return out;
}

/** The record's `named.sites` for `vault`, for a new record of a secret option. */
export function namedSites(vault: readonly VaultSite[]): { sites: Record<string, VaultItem[]> } {
  return { sites: Object.fromEntries(vault.map((s) => [s.key, [...s.items]])) };
}

/**
 * The effective state of every option that is on, from identity.json, the server's flags and
 * config, and the vault's index; and every record that counts as absent, with the reason.
 * Options that are off and have no record are left out.
 */
export function riskOptionStates(
  settings: Record<string, unknown>,
  facts: LaunchFacts = {},
  vault: readonly VaultSite[] = [],
): RiskState[] {
  const out: RiskState[] = [];
  for (const option of Object.keys(RECORD_OPTIONS) as RecordOption[]) {
    const spec = RECORD_OPTIONS[option];
    const record = recordAt(settings, option);
    const { source, keptOn } = launchSource(option, facts);
    // The record's own facts, kept next to whatever else turns the option on.
    let base: RiskState = { option, on: false };
    let stale: string | undefined;
    if (isObject(record)) {
      base = {
        option,
        on: false,
        ...(typeof record.allow === "string" ? { at: record.allow } : {}),
        ...(typeof record.warning === "number" ? { warning: record.warning } : {}),
        from: record.from === "terminal" || record.from === "script" ? record.from : "outside",
      };
      if (typeof record.warning !== "number" || record.warning < spec.warning)
        stale = `its warning changed since your allow (version ${spec.warning} now)`;
      else if (spec.feature === "secret_exposure") {
        const more = gained(record.named, vault);
        if (more.length) stale = `the vault gained what your allow did not name (${more.join(", ")})`;
      }
    } else if (!source) continue;
    if (source) {
      // A flag, the config file or turno turns it on whatever the record says: off the record
      // takes nothing away, so the row stays at the source's level.
      out.push({ ...base, on: true, source, ...(stale ? { note: stale } : {}) });
      continue;
    }
    if (keptOn) {
      out.push({ ...base, note: "a server flag (--sandbox or PLAYWRIGHT_MCP_SANDBOX) keeps the sandbox on" });
      continue;
    }
    out.push(stale ? { ...base, note: stale } : { ...base, on: true, source: "person" });
  }
  for (const option of Object.keys(LINE_OPTIONS) as LineOption[])
    if (settings[option] === true) out.push({ option, on: true, source: "file" });
  return out;
}

/** How a `doctor` row of a state reads: `info` for the person's own record, `warn` otherwise. */
export function riskLevel(state: RiskState): "info" | "warn" {
  if (!state.on) return "info";
  if (state.source === "person") return state.from === "terminal" ? "info" : "warn";
  if (state.source === "flag" || state.source === "config") return "warn";
  return "info";
}

// --- Warning texts --------------------------------------------------------------------------

const WIDTH = 80;

/**
 * `text` cut into lines of at most `WIDTH` columns, the first at `first`, the rest at `rest`. A
 * word is never cut: one longer than a line has a line of its own.
 */
function wrap(text: string, first = "", rest = first): string {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!empty && line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = rest + word;
    } else line += (empty ? "" : " ") + word;
    empty = false;
  }
  lines.push(line);
  return lines.join("\n");
}

const item = (text: string) => wrap(text, "  - ", "    ");

/** The warning's paragraphs, wrapped, with one blank line between them. */
const page = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join("\n\n");

const list = (names: readonly string[]) => names.join(", ");

/** The server an identity's agent uses, as `mcp.toml` names it. */
const serverOf = (id: string) => `browser-${id}`;

/**
 * A command on lines of at most `WIDTH` columns, joined with the shell's ` \` so it still runs
 * when copied whole.
 */
function command(words: readonly string[]): string {
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line && line.length + 1 + word.length > WIDTH - 2) {
      lines.push(`${line} \\`);
      line = `  ${word}`;
    } else line = line ? `${line} ${word}` : word;
  }
  lines.push(line);
  return lines.join("\n");
}

/** When the option applies, and the command that turns it off, after `before`. */
function offLines(id: string, flag: string, applies: "start" | "now", before?: string): string {
  const lead = [
    before,
    applies === "start" ? `It applies from the next start of ${serverOf(id)}.` : undefined,
    "To turn it off:",
  ]
    .filter(Boolean)
    .join(" ");
  return `${wrap(lead)}\n${command(["turno-browser", "set", id, flag, "off"])}`;
}

/** A vault site's items in words: `user name, password, one-time codes, pin`. */
function itemWords(site: VaultSite): string {
  const words = ["user name"];
  if (site.items.includes("password")) words.push("password");
  if (site.items.includes("totp")) words.push("one-time codes");
  for (const i of site.items) if (i.startsWith("field:")) words.push(i.slice("field:".length));
  return words.join(", ");
}

const askAgain = (id: string) =>
  `turno asks again when "${id}" gains a saved sign-in, a one-time code or a secret field.`;

/** The facts a warning names. Counts and names from the indexes only, never the secret store. */
interface WarningFacts {
  id: string;
  /** This identity's vault sites. */
  vault?: readonly VaultSite[];
  /** How many sign-ins the other identities have saved. */
  others?: number;
  /** The secret store as the person knows it: "the macOS Keychain", "the Secret Service". */
  store?: string;
  /** The other records of this identity, for the lines that depend on them. */
  with?: { noSiteIsolation?: boolean; singleRenderer?: boolean; echo?: boolean };
}

/** The warning `set <id> <flag> allow` shows, ending with the question. */
export function recordWarning(option: RecordOption, f: WarningFacts): string {
  const { id } = f;
  const vault = f.vault ?? [];
  const keys = list(vault.map((s) => s.key));
  const flag = RECORD_OPTIONS[option].flag;
  const ask = "Allow? [y/N]";
  switch (option) {
    case "mainWorld":
      return page(
        wrap(`Allow main world signals for browser identity "${id}"?`),
        wrap(
          "turno's wait after each action reads pages from a separate script world, which a page's own scripts cannot reach. This option also adds wrappers around setTimeout, setInterval, fetch, XMLHttpRequest and WebSocket inside every page's own JavaScript, so the wait knows about timers, requests and socket messages the page still has pending.",
        ),
        `${wrap(`If you allow it, on every page "${id}" opens:`)}\n\n${item("every call the site's code makes to those functions goes through turno's wrapper first")}\n${item("the site's scripts run next to the wrappers: they can call them, read the counts they keep and replace them, so a page can make turno's wait end early or run until its limit")}`,
        wrap(
          "The wrappers keep counts only: never an address, a request body, a message or a value typed into a page. They are added when a page starts and stay until it closes.",
        ),
        offLines(id, flag, "start"),
        ask,
      );
    case "noSandbox": {
      const store = f.store ?? "the secret store";
      const others = f.others ?? 0;
      const saved: string[] = [];
      if (vault.length)
        saved.push(`the ${vault.length} sign-in${vault.length === 1 ? "" : "s"} saved for "${id}" (${keys})`);
      if (others) saved.push(`the ${others} saved for your other identities`);
      const storeLine = saved.length
        ? `${store}: ${saved.join(", ")}, and the keys of your MCP servers`
        : `${store}, with the keys of your MCP servers`;
      return page(
        wrap(`Turn off Chrome's sandbox for browser identity "${id}"?`),
        wrap(
          `Chrome runs pages in processes the operating system confines, so a page that takes over one of them through a bug in Chrome still cannot reach the rest of the computer. With this option turno starts the Chrome of "${id}" with --no-sandbox.`,
        ),
        `${wrap(`If you allow it, a page that takes over a Chrome process of "${id}" gets your access to this computer:`)}\n\n${item("your files, turno's settings and the Chrome profiles of every identity, with the sessions of the sites they are signed in to")}\n${item(storeLine)}\n${item("every program you can run")}`,
        "Chrome asks you nothing before any of it.",
        offLines(id, flag, "start"),
        ask,
      );
    }
    case "noSiteIsolation":
      return page(
        wrap(`Turn off site isolation for browser identity "${id}"?`),
        wrap(
          `Chrome keeps pages of different sites in different processes, so a page cannot read another site's data out of memory they share. With this option turno starts the Chrome of "${id}" without site isolation.`,
        ),
        `${wrap("If you allow it, pages of different sites can share one process. A page that takes over that process through a bug in Chrome, or reads memory through the processor's side channels, can then read what the other sites in it hold:")}\n\n${[
          item("their pages, and what you or the agent type into them"),
          item(`their cookies and saved data, so the sessions of the sites "${id}" is signed in to`),
          vault.length ? item(`values browser_login fills into them from the vault (${keys})`) : undefined,
          f.with?.singleRenderer
            ? item(`one renderer per site is on for "${id}", so that can be every tab of every site it has open`)
            : undefined,
        ]
          .filter(Boolean)
          .join("\n")}`,
        offLines(id, flag, "start"),
        ask,
      );
    case "singleRenderer":
      return page(
        wrap(`Run one renderer per site for browser identity "${id}"?`),
        wrap(
          `With this option turno starts the Chrome of "${id}" with --renderer-process-limit=1, so the tabs of one site share a process instead of getting one each.${f.with?.noSiteIsolation ? "" : " Site isolation still keeps different sites apart."}`,
        ),
        `If you allow it:\n\n${[
          item(
            "one busy tab of a site slows its other tabs, and a crash or a hang of that process closes or freezes all of them at once",
          ),
          item(
            "a page that takes over that process through a bug in Chrome reaches every tab of its site, not only its own",
          ),
          f.with?.noSiteIsolation
            ? item(`site isolation is off for "${id}", so that can be every page it has open`)
            : undefined,
        ]
          .filter(Boolean)
          .join("\n")}`,
        offLines(id, flag, "start"),
        ask,
      );
    case "echo":
      return page(
        wrap(`Show vault values to the agent for browser identity "${id}"?`),
        wrap(
          "turno replaces every value it fills from the vault, and the values of password, one-time code and secret fields, with a mark such as [vault: github password] in everything the agent reads. With this option the agent reads them as they are.",
        ),
        `${wrap(`If you allow it, every agent session that uses "${id}" can read:`)}\n\n${[
          vault.length
            ? `${item(`each value saved for "${id}" that reaches a page, a request or a result:`)}\n${vault
                .map((s) => wrap(`${s.key}${s.host ? ` (${s.host})` : ""}: ${itemWords(s)}`, "      ", "        "))
                .join("\n")}`
            : undefined,
          item("what is typed into password, one-time code and secret fields of its pages"),
        ]
          .filter(Boolean)
          .join("\n")}`,
        wrap(
          "Those values then go wherever the agent's conversation goes: your agent's client and its history, the model's provider, logs, and anything the agent writes or sends. A page the agent reads can ask it to send them elsewhere. What has been shown cannot be taken back: if you later stop trusting it, change those passwords and set up those one-time codes again.",
        ),
        "Cookies and tokens in addresses stay masked.",
        offLines(id, flag, "now", askAgain(id)),
        ask,
      );
    case "lengthMask":
      return page(
        wrap(`Show the length of masked values for browser identity "${id}"?`),
        wrap(
          "With this option the mark that replaces a value keeps its length, such as [vault: github password **************] for a 14-character password.",
        ),
        `${wrap(`If you allow it, every agent session that uses "${id}" can read how many characters each of these values has:`)}\n\n${[
          vault.length
            ? `${item("each password, user name and one-time code turno fills from the vault:")}\n${wrap(keys, "    ", "    ")}`
            : undefined,
          item("what is typed into password, one-time code and secret fields of its pages"),
        ]
          .filter(Boolean)
          .join("\n")}`,
        wrap(
          "A short password is easier to guess once its length is known, and the lengths go wherever the agent's conversation goes. The values themselves stay masked.",
        ),
        offLines(id, flag, "now", askAgain(id)),
        ask,
      );
    case "filledPageScripts":
      return page(
        wrap(`Allow page scripts on filled pages for browser identity "${id}"?`),
        wrap(
          "turno refuses browser_evaluate and browser_evaluate_page on a page that holds values browser_login filled from the vault, and on the other tabs of its site, until the form is sent or the page leaves. With this option it runs them there.",
        ),
        [
          wrap(
            `If you allow it, a script an agent runs on such a page can read the filled user name, password, one-time code and secret fields of every sign-in saved for "${id}"${vault.length ? ` (${keys})` : ""}, and return them in a form turno's masking does not recognize, such as encoded or split. They then reach the agent and everything its conversation reaches, and cannot be taken back.`,
          ),
          f.with?.echo ? wrap(`With "show vault values" also on for "${id}", they reach it as they are.`) : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
        wrap(
          "browser_run_code_unsafe keeps its own setting, and a policy that turns evaluate off still turns these scripts off.",
        ),
        offLines(id, flag, "now", askAgain(id)),
        ask,
      );
    case "unredactedCaptions":
      return page(
        wrap(`Allow unredacted captions in videos of browser identity "${id}"?`),
        wrap(
          "turno's videos narrate each action in captions, and pass every caption through the same masking as the agent's results. With this option the captions show what the agent typed and the addresses it opened as they are.",
        ),
        `${wrap(`If you allow it, a video of "${id}" and its captions file can show:`)}\n\n${item("one-time codes, card numbers and other values the agent typed")}\n${item("session tokens and signatures in the addresses of the pages it opened")}\n${item("user names and other vault values that a page shows in its text")}`,
        wrap(
          "Anyone who gets the video or its captions file can read them. browser_login still does not fill while a video records.",
        ),
        offLines(id, flag, "now"),
        ask,
      );
  }
}

/** The line a warning-line option prints on `set` and at launch, wrapped like the warnings. */
export function lineWarning(option: LineOption, id: string): string {
  return wrap(lineText(option, id));
}

function lineText(option: LineOption, id: string): string {
  switch (option) {
    case "instantAnimations":
      return `instant animations for "${id}": CSS animations and transitions on its pages finish at once instead of playing, so a page that times its steps on them can react differently.`;
    case "skipStableCheck":
      return `clicks without the stable check for "${id}": a click no longer waits for its element to stop moving, so during an animation or a smooth scroll it can land where the element was and hit something else.`;
    case "bloodAccounts":
      return `Blood acts in accounts for "${id}": its sign-ins, one-time codes and session cookies go through Blood's own network and TLS code, which its project says has not been audited, and its cookies stay in a file turno does not encrypt. The Chrome profile's sign-ins do not carry over.`;
  }
}

/** What `flows export --literal-secrets` writes, for its warning. */
interface LiteralSecretsFacts {
  flow: string;
  /** The file as the person gave it. */
  file: string;
  sites: readonly VaultSite[];
  /** Sensitive parameters and the secret store item each one comes from. */
  params?: readonly { name: string; item: string }[];
  /** The file is inside a git repository. */
  inGit?: boolean;
}

/** The warning of `flows export --literal-secrets`, ending with the question. */
export function literalSecretsWarning(f: LiteralSecretsFacts): string {
  const lines = f.sites.map((s) => {
    const words = ["user name"];
    if (s.items.includes("password")) words.push("password");
    if (s.items.includes("totp")) words.push("one-time code secret");
    for (const i of s.items) if (i.startsWith("field:")) words.push(i.slice("field:".length));
    return item(`${s.key}${s.host ? ` (${s.host})` : ""}: ${words.join(", ")}`);
  });
  for (const p of f.params ?? []) lines.push(item(`the parameter "${p.name}", from keychain:${p.item}`));
  return page(
    wrap(`Write the secrets of flow "${f.flow}" into ${f.file} as plain text?`),
    `${wrap("The test turno writes signs in by itself. With --literal-secrets it holds the values instead of references to turno's vault:")}\n\n${lines.join("\n")}`,
    [
      wrap(
        "Anyone or any program that reads that file can sign in to those sites as you, and the one-time code secret gives valid codes until you set up the one-time code again. Files like this one end up in commits, CI logs, backups and synced folders. Delete it when you are done, and change those passwords if it leaves this computer. turno-browser doctor lists it while it exists.",
      ),
      f.inGit ? wrap(`${f.file} is inside a git repository: add it to .gitignore first.`) : undefined,
    ]
      .filter(Boolean)
      .join("\n"),
    "Write it? [y/N]",
  );
}

/** What `export --plaintext` writes, for its warning. */
interface PlaintextExportFacts {
  id: string;
  file: string;
  /** Sites with cookies, and origins with saved data, in the storage state. */
  cookieSites: number;
  storageOrigins: number;
  /** With `--with-vault`: the vault's sites, and how many passkeys each one has. */
  vault?: readonly (VaultSite & { passkeys?: number })[];
}

/** The warning of `export --plaintext`, ending with the question. */
export function plaintextExportWarning(f: PlaintextExportFacts): string {
  const lines = [
    item(
      `the cookies of ${f.cookieSites} site${f.cookieSites === 1 ? "" : "s"} and the saved data of ${f.storageOrigins}, which keep "${f.id}" signed in: anyone or any program that reads the file can use those sessions as you until they end`,
    ),
    item(`the settings of "${f.id}", its policy included`),
  ];
  if (f.vault) {
    const sites = f.vault.map((s) => {
      const words: string[] = [];
      if (s.items.includes("password")) words.push("password");
      if (s.items.includes("totp")) words.push("one-time code secret");
      for (const i of s.items) if (i.startsWith("field:")) words.push(i.slice("field:".length));
      if (s.passkeys) words.push(`${s.passkeys} passkey private key${s.passkeys === 1 ? "" : "s"}`);
      return `${s.key} (${words.join(", ")})`;
    });
    lines.push(item(`every value of the vault of "${f.id}": ${list(sites)}`));
  }
  return page(
    wrap(`Write the session of "${f.id}" to ${f.file} without encryption?`),
    `${wrap("A turno export is encrypted with your passphrase. With --plaintext the file is plain JSON:")}\n\n${lines.join("\n")}`,
    wrap(
      "Files like this one end up in backups, synced folders and shared drives. Delete it once it is imported. turno-browser doctor lists it while it exists.",
    ),
    "Write it? [y/N]",
  );
}
