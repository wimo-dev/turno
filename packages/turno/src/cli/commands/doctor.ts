import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import { loadRegistry } from "../../accounts/registry.js";
import { migrationPending } from "../../core/config-edit.js";
import { type Config, loadConfig } from "../../core/config.js";
import { type Manifest, effectiveLaunch, loadManifest, servesProfile } from "../../core/manifest.js";
import { paths, tildify } from "../../core/paths.js";
import { unsetVars } from "../../core/secrets.js";
import { AGENT_IDS, type AgentId, DEFAULT_AGENT, adapter, agentHub, agentProfileDir } from "../../agents/index.js";
import { agentOf, configFindings, listProfiles } from "../../core/profiles.js";
import { availableUpdate } from "../../core/update.js";
import { packageInfo } from "../../core/version.js";
import { FALLBACK, checkFonts, userFontDir } from "../../ui/fonts.js";
import { currentStatusLine, isTurnoStatusLine, statusLineLabel } from "../../ui/settings.js";
import { JSON_FLAG, type Parsed, bool, parseFlags } from "../args.js";
import { emit, jsonOutput } from "../output.js";
import { type Command, type Io, fail } from "../io.js";
import { findOnPath } from "../launch.js";
import {
  MARKER,
  browserRunsTurno,
  hasDisplay,
  isClaudioLauncher,
  isGenerated,
  launcherName,
  launcherText,
} from "../launchers.js";
import { duration, padEnd, profileColor, style, visibleWidth } from "../style.js";
import { nerdHere } from "../../ui/terminal-id.js";

/** `turno doctor --json`. */
const DOCTOR_JSON = jsonOutput(["ok", "counts", "ms", "next", "checks"]);

export type Level = "ok" | "warn" | "fail" | "info";

/** What a check found, as `--json` and the icons show it: an `info` check is a skip. */
type Status = "ok" | "warn" | "fail" | "skip";

export interface Fix {
  /** The command a person would run; equal labels run once. */
  label: string;
  run(io: Io): Promise<unknown> | unknown;
}

export interface Check {
  area: string;
  level: Level;
  text: string;
  /** A repair `turno doctor --fix` runs; its label is the command a person would type. */
  fix?: Fix;
  /** A command that fixes it, which a person runs (doctor --fix does not). */
  hint?: string;
  /** The manual step, when no single command fixes it. */
  manual?: string;
}

function statusOf(level: Level): Status {
  return level === "info" ? "skip" : level;
}

/** The command that fixes a check, whether `--fix` runs it or a person does. */
function fixCommand(c: Check): string | undefined {
  return c.fix?.label ?? c.hint;
}

/** Whether a check is a problem: a warning or a failure. */
const isProblem = (c: Check) => c.level === "warn" || c.level === "fail";

/** Whether a file is the original bash claudio script rather than this CLI. */
export function isLegacyScript(file: string): boolean {
  try {
    if (lstatSync(file).isSymbolicLink() && readlinkSync(file).endsWith(".js")) return false;
    const head = readFileSync(file, "utf8").slice(0, 400);
    return head.startsWith("#!/bin/bash") && head.includes("turno");
  } catch {
    return false;
  }
}

export async function mcpdStatus(
  env: NodeJS.ProcessEnv,
  config: Config | undefined,
): Promise<{ level: Level; text: string; running: boolean; port: number }> {
  const p = paths(env);
  let port = config?.mcpd.port ?? 47821;
  try {
    const n = Number.parseInt(readFileSync(p.mcpdPort, "utf8").trim(), 10);
    if (Number.isInteger(n) && n > 0) port = n;
  } catch {
    // no port file: the configured port
  }
  const { readToken } = await import("../../mcpd/state.js");
  const token = readToken(env, () => {});
  if (!token)
    return {
      level: "info",
      running: false,
      port,
      text: `mcpd: no token at ${tildify(p.mcpdToken, env)} (not started yet: turno mcp daemon start)`,
    };
  // Who holds the port, found without sending it the token (mcpd/hello.ts).
  const { connectMcpd, holderProblem } = await import("../../mcpd/hello.js");
  const v = await connectMcpd(port, token, { env });
  if (v.state === "ours") {
    v.link.close();
    return { level: "ok", running: true, port, text: `mcpd reachable on port ${port}` };
  }
  if (v.state === "down")
    return { level: "info", running: false, port, text: `mcpd not reachable on port ${port} (turno mcp daemon start)` };
  const problem = holderProblem(port, v);
  return {
    level: "warn",
    running: false,
    port,
    text: `mcpd: not usable on port ${port}: ${problem.text} (${problem.hint})`,
  };
}

/** `turno mcp sync`, which plans every agent config first and rewrites only those that change. */
const syncFix: Fix = {
  label: "turno mcp sync",
  run: async (io) => (await import("./mcp.js")).command.run(["sync"], io),
};

/**
 * Variables mcp.toml reads from mcpd's environment (`env:NAME`, `${NAME}`) that are not set in
 * this one: in stdio servers' env and args (every profile variant), and in the headers and
 * OAuth client secret of remotes mcpd proxies. Names only, never a value.
 */
function envRefChecks(manifest: Manifest, env: NodeJS.ProcessEnv): Check[] {
  const out: Check[] = [];
  let refs = 0;
  for (const server of Object.values(manifest.servers)) {
    const unset = new Set<string>();
    const scan = (value: string, whole = true) => {
      if (value.includes("${") || (whole && value.startsWith("env:"))) refs++;
      for (const name of unsetVars(value, env, whole)) unset.add(name);
    };
    if (server.kind === "stdio") {
      if (server.builtin) continue;
      for (const variant of ["default", ...Object.keys(server.variants)]) {
        const launch = effectiveLaunch(server, variant);
        for (const v of Object.values(launch.env)) scan(v);
        for (const a of launch.args) scan(a, false);
      }
    } else if (server.proxy) {
      for (const v of Object.values(server.headers)) scan(v);
      if (server.oauth?.clientSecret) scan(server.oauth.clientSecret);
    }
    if (!unset.size) continue;
    const names = [...unset].sort();
    const list = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    out.push({
      area: "mcp",
      level: "warn",
      text: `${server.name} reads ${list} from mcpd's environment, and ${names.length === 1 ? "it is" : "they are"} not set here`,
      manual: `set ${list} where mcpd starts, then turno mcp daemon restart; or store ${names.length === 1 ? "it" : "each"} with turno secret set <name> and write keychain:<name> instead`,
    });
  }
  if (refs && !out.length)
    out.push({ area: "mcp", level: "ok", text: `mcp.toml: every environment reference is set here (${refs})` });
  return out;
}

/** `turno profile repair`, which leaves a launcher written by claudio alone unless `cutover`. */
const repair = (name: string, cutover: boolean): Fix => ({
  label: `turno profile repair ${name}`,
  run: async (io) => (await import("./setup.js")).setupProfiles([name], io, { keepClaudio: !cutover }),
});

function isLinkTo(path: string, target: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink() && readlinkSync(path) === target;
  } catch {
    return false;
  }
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** What doctor offers for a launcher claudio wrote: rewriting it is a deliberate step, never part of a plain --fix. */
const CUTOVER_HINT = "turno doctor --fix --cutover";

/** Launcher, folder, hub links and agent checks of one profile. */
function profileChecks(name: string, agent: AgentId, env: NodeJS.ProcessEnv, cutover: boolean): Check[] {
  const a = adapter(agent);
  const area = `profile ${name}`;
  const out: Check[] = [];
  const launcher = join(paths(env).bin, launcherName(name, agent));
  if (!existsSync(launcher))
    out.push({
      area,
      level: "fail",
      text: `profile ${name}: no launcher ${tildify(launcher, env)}`,
      fix: repair(name, cutover),
    });
  else if (!isGenerated(launcher)) {
    out.push({
      area,
      level: "fail",
      text: `profile ${name}: ${tildify(launcher, env)} was not generated by turno`,
      manual: `move ${tildify(launcher, env)} aside (it is yours, so turno does not overwrite it), then turno profile repair ${name}`,
    });
  } else {
    // Classic launchers vary with the turno that wrote them: only a bash claudio one is stale.
    const text = readFileSync(launcher, "utf8");
    const stale = a.classicLauncher
      ? !text.includes(MARKER) && "launcher from the bash claudio"
      : text !== launcherText(name, env, agent) && "launcher is out of date";
    if (stale) {
      const row: Check = { area, level: "warn", text: `profile ${name}: ${stale}`, fix: repair(name, cutover) };
      // A launcher claudio wrote keeps its row but not the repair: only --cutover rewrites it.
      if (isClaudioLauncher(launcher) && !cutover)
        out.push({
          ...row,
          text: `${row.text}; claudio wrote it, so a plain --fix leaves it and --cutover rewrites it for turno`,
          fix: undefined,
          hint: CUTOVER_HINT,
        });
      else out.push(row);
    } else
      out.push({
        area,
        level: "ok",
        text: `profile ${name}: ${agent === DEFAULT_AGENT ? "" : `${a.label} `}launcher ok`,
      });
  }
  const dir = agentProfileDir(name, agent, env);
  if (!existsSync(dir)) {
    out.push({
      area,
      level: "fail",
      text: `profile ${name}: ${tildify(dir, env)} does not exist`,
      fix: repair(name, cutover),
    });
    return out;
  }
  const hub = agentHub(agent, env);
  const shared: string[] = [...a.sharedDirs, ...a.sharedFiles];
  for (const item of shared) {
    const path = join(dir, item);
    const target = join(hub, item);
    if (isLinkTo(path, target)) continue;
    if (existsSync(path))
      out.push({
        area,
        level: "warn",
        text: `profile ${name}: ${item} is a local copy, not shared`,
        fix: repair(name, cutover),
      });
    else if (existsSync(target))
      out.push({ area, level: "warn", text: `profile ${name}: missing link for ${item}`, fix: repair(name, cutover) });
  }
  for (const w of a.doctorWarnings?.(dir) ?? [])
    out.push({ area, level: "warn", text: `profile ${name}: ${w}`, fix: repair(name, cutover) });
  if (a.perAccount) {
    const known = new Set<string>([...shared, ...a.perAccount.items]);
    let entries: string[] = [];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      entries = [];
    }
    for (const item of entries) {
      if (known.has(item) || !lexists(join(dir, item)) || a.perAccount.ignore.test(item)) continue;
      out.push({
        area,
        level: "info",
        text: `profile ${name}: ${item} is new and unclassified: decide whether to share it`,
      });
    }
  }
  return out;
}

type AddCheck = (area: string, level: Level, text: string, how?: { fix?: Fix; hint?: string; manual?: string }) => void;

/**
 * How `turno open` shows links on Linux: Chrome found on PATH (or TURNO_CHROME_BIN), and a
 * display. Without one, links are printed, and a BROWSER that points at turno-open only makes
 * the agent hand its links to turno instead of printing them itself.
 */
/** The version an agent's `--version` prints, or undefined when it does not answer within 5 seconds. */
function agentVersion(file: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(file, ["--version"], { env, timeout: 5000, encoding: "utf8" }, (err, out) =>
      resolve(err ? undefined : /\b(\d+\.\d+\.\d+)\b/.exec(out)?.[1]),
    );
  });
}

function olderThan(v: string, min: string): boolean {
  const a = v.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

async function linuxBrowserChecks(env: NodeJS.ProcessEnv, add: AddCheck): Promise<void> {
  const { linuxChrome } = await import("./open.js");
  const chrome = linuxChrome(env);
  if (chrome) add("system", "ok", `Google Chrome at ${tildify(chrome, env)}`);
  else if (env.TURNO_CHROME_BIN)
    add("system", "warn", `TURNO_CHROME_BIN is ${env.TURNO_CHROME_BIN}, which is not an executable file`, {
      manual: "set TURNO_CHROME_BIN to the Chrome program (a path, or a name on PATH), or unset it",
    });
  if (hasDisplay(env, "linux")) {
    if (!chrome && !env.TURNO_CHROME_BIN)
      add(
        "system",
        "warn",
        "Google Chrome or Chromium not found on PATH: claude.ai links open in the default browser",
        {
          manual: "install Google Chrome or Chromium, or set TURNO_CHROME_BIN to the program",
        },
      );
    return;
  }
  add(
    "system",
    "info",
    "no display (DISPLAY and WAYLAND_DISPLAY are unset): links cannot be opened here, so turno open prints them",
  );
  if (browserRunsTurno(env.BROWSER))
    add("system", "warn", "BROWSER points at turno-open, but there is no display to open links in", {
      manual:
        "run turno upgrade --finish, so the launchers set BROWSER only where there is a display, or unset BROWSER where your shell sets it",
    });
}

export interface CollectOptions {
  /** `doctor --fix --cutover`: also rewrite launchers that claudio wrote. */
  cutover?: boolean;
  platform?: NodeJS.Platform;
}

function checkLinks(path: string, command: string, other?: string): string | undefined {
  try {
    if (other) {
      const [a, b] = [statSync(path), statSync(other)];
      if (a.dev === b.dev && a.ino === b.ino) return `resolves to ${command}`;
    }
    for (let hops = 0; hops < 40; hops++) {
      const name = basename(path).toLowerCase();
      if (name === command || name === `${command}.exe`) return `resolves to ${command}`;
      if (!lstatSync(path).isSymbolicLink()) return;
      const target = readlinkSync(path);
      path = isAbsolute(target) ? target : `${dirname(path)}/${target}`;
    }
    return "has too many links";
  } catch {
    return "could not be verified";
  }
}

export async function collectChecks(env: NodeJS.ProcessEnv, opts: CollectOptions = {}): Promise<Check[]> {
  const { cutover = false, platform = process.platform } = opts;
  const p = paths(env);
  const checks: Check[] = [];
  const add: AddCheck = (area, level, text, how = {}) => checks.push({ area, level, text, ...how });

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 20) add("system", "ok", `node ${process.versions.node}`);
  else
    add("system", "fail", `node ${process.versions.node}, and turno needs 20 or newer`, {
      manual: "install Node.js 20 or newer (https://nodejs.org)",
    });
  // Every agent is listed; only one that a profile uses can fail.
  let early: Config | undefined;
  try {
    early = loadConfig(env);
  } catch {
    early = undefined;
  }
  const names = early ? listProfiles(early, env) : [];
  const used = new Set<AgentId>(early ? names.map((n) => agentOf(n, early!)) : []);
  for (const id of AGENT_IDS) {
    const a = adapter(id);
    const at = findOnPath(a.command, env);
    const alternative = a.refused && findOnPath(a.refused.command, env);
    const other = alternative && tildify(alternative, env);
    // An install line is a command, or a page to follow when the agent has no one-line install.
    const install = /^https?:\/\//.test(a.install) ? { manual: `install it: ${a.install}` } : { hint: a.install };
    if (at) {
      const issue = used.has(id) && a.refused && checkLinks(at, a.refused.command, alternative);
      // A profile's launcher refuses a command that resolves to the refused one, so that fails.
      if (issue) add("system", issue.startsWith("resolves") ? "fail" : "warn", `${a.command} ${issue}`, install);
      else add("system", used.has(id) ? "ok" : "info", `${a.command} at ${tildify(at, env)}`);
      const v = !issue && used.has(id) && a.gatewayMinVersion ? await agentVersion(at, env) : undefined;
      if (v && a.gatewayMinVersion && olderThan(v, a.gatewayMinVersion))
        add(
          "system",
          "warn",
          `${a.command} ${v} does not read the gateway entries turno mcp sync writes (${a.label} ${a.gatewayMinVersion} or later does), so its gateway servers get no token and fail`,
          install,
        );
      if (a.refused && other) add("system", "info", `${a.refused.command} at ${other}`);
    } else if (a.refused && other) {
      add(
        "system",
        used.has(id) ? "fail" : "info",
        `${a.refused.command} at ${other} in place of ${a.command}, which ${a.label} profiles run: ${a.refused.why}`,
        install,
      );
    } else if (used.has(id)) add("system", "fail", `${a.command} not found on PATH, and profiles use it`, install);
    else add("system", "info", `${a.command} not installed`, install);
  }
  const grokConfig = join(p.home, ".grok", "config.toml");
  if (existsSync(grokConfig)) {
    let source: string | undefined;
    try {
      source = readFileSync(grokConfig, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      add("system", "info", `could not read ${tildify(grokConfig, env)}${code ? ` (${code})` : ""}`);
    }
    if (source !== undefined)
      try {
        const toml = parseToml(source) as { compat?: { cursor?: { mcps?: unknown } } };
        if (toml.compat?.cursor?.mcps === false)
          add(
            "system",
            // turno mcp sync writes the entries only for Cursor profiles.
            used.has("cursor") ? "warn" : "info",
            "Grok Build does not read ~/.cursor/mcp.json ([compat.cursor] mcps = false in ~/.grok/config.toml), so the gateway entries turno mcp sync writes there do not reach it",
            { manual: "remove mcps = false from [compat.cursor] in ~/.grok/config.toml, or set it to true" },
          );
      } catch (err) {
        // The parser message includes lines from the user's file.
        const position = err instanceof TomlError ? ` at line ${err.line}, column ${err.column}` : "";
        add("system", "info", `${tildify(grokConfig, env)}: invalid TOML${position}`);
      }
  }
  const { pathAdvice } = await import("./profile.js");
  const advice = names.length ? pathAdvice(env) : undefined;
  if (advice) {
    add(
      "system",
      "warn",
      `${tildify(p.bin, env)} is not on your PATH, so launchers like ${launcherName(names[0]!, agentOf(names[0]!, early!))} will not be found (turno ${names[0]} works meanwhile)`,
      {
        manual: `${advice.charAt(0).toLowerCase()}${advice.slice(1)}, then open a new terminal`,
      },
    );
  }
  const { secretStoreLabel, secretStoreProblem } = await import("../security.js");
  const storeProblem = secretStoreProblem(env);
  const store = storeProblem ? "" : secretStoreLabel(env);
  if (storeProblem)
    add(
      "system",
      "fail",
      "secret store: TURNO_SECRET_STORE names no store turno can use, so keychain: references cannot resolve",
      {
        manual: `${storeProblem}; set TURNO_SECRET_STORE to system, or to command: and the absolute path of an executable secret helper`,
      },
    );
  else if (store === "none")
    add("system", "info", "secret store: none (keychain: references cannot resolve; env: ones work)", {
      manual: "install secret-tool (libsecret) to use keychain: references",
    });
  else add("system", "ok", `secret store: ${store}`);
  if (platform === "linux") await linuxBrowserChecks(env, add);
  else {
    const chrome = env.TURNO_CHROME_APP || "/Applications/Google Chrome.app";
    if (existsSync(chrome)) add("system", "ok", "Google Chrome installed");
    else
      add("system", "warn", "Google Chrome not found: claude.ai links open in the default browser", {
        manual: "install Google Chrome, or set TURNO_CHROME_APP to where it is",
      });
  }

  const { recordedVersion, finishUpgrade } = await import("./upgrade.js");
  const version = packageInfo().version;
  const recorded = recordedVersion(env);
  if (recorded && recorded !== version) {
    add("turno", "warn", `turno ${version} runs, but ${recorded} set up the launchers`, {
      fix: { label: "turno upgrade --finish", run: (io) => finishUpgrade(io, { sync: "no", keepClaudio: !cutover }) },
    });
  } else add("turno", "ok", `turno ${version}`);
  const newer = availableUpdate(env);
  if (newer) add("turno", "info", `turno ${newer} is available`, { hint: "turno upgrade" });

  let config: Config | undefined;
  const editConfig = { hint: "turno config edit" };
  try {
    config = loadConfig(env);
    if (existsSync(p.configFile)) add("config", "ok", `${tildify(p.configFile, env)} parses`);
    else if (migrationPending(env))
      add("config", "info", `no ${tildify(p.configFile, env)} yet, but a bash claudio config is there`, {
        hint: "turno migrate",
      });
    else add("config", "info", `no ${tildify(p.configFile, env)} (defaults)`);
    for (const f of configFindings(config, env))
      add("config", "warn", f.text, f.manual ? { manual: f.manual } : { hint: f.hint ?? "turno config edit" });
  } catch (err) {
    add("config", "fail", (err as Error).message, editConfig);
  }
  let manifest: Manifest | undefined;
  try {
    const m = loadManifest(env);
    manifest = m;
    if (existsSync(p.mcpFile))
      add("config", "ok", `${tildify(p.mcpFile, env)} parses (${Object.keys(m.servers).length} servers)`);
    else add("config", "info", `no ${tildify(p.mcpFile, env)} yet`, { hint: "turno mcp import" });
  } catch (err) {
    add("config", "fail", (err as Error).message, {
      manual: `correct ${tildify(p.mcpFile, env)} where the error points`,
    });
  }
  if (existsSync(p.accountsFile)) {
    try {
      const reg = loadRegistry(env);
      add("config", "ok", `${tildify(p.accountsFile, env)} parses`);
      // Without read_tools a delegated read is a write: confirmed, with every tool.
      const noReads = Object.values(reg.accounts)
        .filter((a) => !a.readTools?.length)
        .map((a) => a.id)
        .sort();
      if (noReads.length) {
        add(
          "config",
          "warn",
          `accounts without read_tools: ${noReads.join(", ")}; delegated reads get every tool of the account and ask like writes`,
          {
            manual: `add read_tools to each of them in ${tildify(p.accountsFile, env)}`,
          },
        );
      }
    } catch (err) {
      add("config", "fail", (err as Error).message, {
        manual: `correct ${tildify(p.accountsFile, env)} where the error points`,
      });
    }
  }

  if (config) {
    const profiles = listProfiles(config, env);
    if (profiles.length === 0) add("profiles", "info", "no profiles yet", { hint: "turno profile add <name>" });
    for (const name of profiles) {
      checks.push(...profileChecks(name, agentOf(name, config), env, cutover));
    }
  }
  const legacyBin = join(p.bin, "claudio");
  if (isLegacyScript(legacyBin))
    add("turno", "info", `${tildify(legacyBin, env)} is still the bash claudio (the cutover points it at turno)`);

  try {
    const { bypassingServers } = await import("./mcp.js");
    const b = await bypassingServers(env);
    for (const s of b.plugins)
      add("mcp", "info", `plugin server ${s.plugin}/${s.name} starts in every session`, { hint: "turno mcp doctor" });
    // turno mcp sync replaces a hub entry with the gateway's when mcp.toml serves it to the profile the hub belongs to.
    const hubProfile = config?.system || "default";
    for (const d of b.direct) {
      const def = manifest?.servers[d.name];
      const how = !d.inManifest
        ? { hint: "turno mcp import" }
        : def && servesProfile(def, hubProfile)
          ? { fix: syncFix }
          : {
              manual: `remove ${d.name} from ${tildify(p.hubConfig, env)}, or serve it to profile ${hubProfile} in mcp.toml`,
            };
      add("mcp", "warn", `${d.name} runs outside mcpd`, how);
    }
    const { describeLogin, oauthLogins } = await import("./mcp-oauth.js");
    for (const l of await oauthLogins(env)) {
      const ok = l.state === "logged in" || l.state === "expired";
      const login = `turno mcp login ${l.server}${l.variant === "default" ? "" : ` --profile ${l.variant}`}`;
      const said = describeLogin(l);
      // describeLogin ends with the login command; the fix line shows it instead.
      const text = said.endsWith(`: ${login}`) ? said.slice(0, -login.length - 2) : said;
      const how = ok
        ? {}
        : said !== text
          ? { hint: login }
          : { manual: "install a secret store (macOS Keychain or secret-tool) so turno can read the login" };
      add(
        "mcp",
        ok ? "ok" : "warn",
        `${l.server}${l.variant === "default" ? "" : `@${l.variant}`} OAuth: ${text}`,
        how,
      );
    }
  } catch {
    /* a broken mcp.toml is reported above */
  }
  if (manifest) checks.push(...envRefChecks(manifest, env));

  const settings = join(p.hub, "settings.json");
  const line = currentStatusLine(settings);
  if (isTurnoStatusLine(line)) add("look", "ok", "status line: turno statusline");
  else
    add("look", "info", `status line: ${statusLineLabel(line, env)} in ${tildify(settings, env)}`, {
      hint: "turno ui install",
    });
  const fontDir = userFontDir(env);
  if (fontDir) {
    const fonts = checkFonts(FALLBACK, fontDir);
    const have = fonts.filter((f) => f.state === "installed").length;
    if (have === fonts.length) add("look", "ok", `font: ${FALLBACK.family} installed`);
    else
      add("look", "info", `font: ${FALLBACK.family} ${have}/${fonts.length} files in ${tildify(fontDir, env)}`, {
        hint: "turno ui install",
      });
  }

  checks.push(...(await mcpdSection(env)));
  if (config) checks.push(...(await rotateSection(env, config, platform)));
  return checks;
}

// ---- mcpd section: service file, token mode, port owner, start errors, synced ports.
// The checks live in mcpd/health.ts; keep this section separate from the rest of doctor.
async function mcpdSection(env: NodeJS.ProcessEnv): Promise<Check[]> {
  const { mcpdChecks } = await import("../../mcpd/health.js");
  return (await mcpdChecks(env)).map((c) => ({ area: "mcpd", ...c }));
}
// ---- end of the mcpd section

// ---- rotate section: the [rotate] table, the watcher service, the terminal driver and the pool.
// The checks live in rotate-service.ts; they load only when doctor runs.
async function rotateSection(env: NodeJS.ProcessEnv, config: Config, platform: NodeJS.Platform): Promise<Check[]> {
  return (await import("./rotate-service.js")).rotateChecks(env, config, { platform });
}
// ---- end of the rotate section

// ---- security section: `turno doctor --security` runs only these checks.
async function securitySection(env: NodeJS.ProcessEnv): Promise<Check[]> {
  return (await import("../security.js")).securityChecks(env);
}
// ---- end of the security section

/** Screen sections in order, and the check areas each one holds. */
const SECTIONS: readonly (readonly [string, (area: string) => boolean])[] = [
  ["System", (a) => a === "system" || a === "turno"],
  ["Config", (a) => a === "config"],
  ["Profiles", (a) => a === "profiles" || a.startsWith("profile ")],
  ["MCP", (a) => a === "mcp"],
  ["Look", (a) => a === "look"],
  ["Gateway", (a) => a === "mcpd"],
  ["Rotate", (a) => a === "rotate"],
  ["Security", (a) => a === "security"],
];

function sectionOf(area: string): string {
  return SECTIONS.find(([, has]) => has(area))?.[0] ?? area.charAt(0).toUpperCase() + area.slice(1);
}

interface Counts {
  ok: number;
  warn: number;
  fail: number;
  skip: number;
}

function countChecks(checks: readonly Check[]): Counts {
  const n: Counts = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) n[statusOf(c.level)]++;
  return n;
}

/** "12 ok, 2 warnings, 1 failure, 3 skipped": zero problems and skips are left out. */
function countsText(
  n: Counts,
  paint: {
    ok?: (s: string) => string;
    warn?: (s: string) => string;
    err?: (s: string) => string;
    muted?: (s: string) => string;
  } = {},
): string {
  const id = (s: string) => s;
  const parts = [(paint.ok ?? id)(`${n.ok} ok`)];
  if (n.warn) parts.push((paint.warn ?? id)(`${n.warn} warning${n.warn === 1 ? "" : "s"}`));
  if (n.fail) parts.push((paint.err ?? id)(`${n.fail} failure${n.fail === 1 ? "" : "s"}`));
  if (n.skip) parts.push((paint.muted ?? id)(`${n.skip} skipped`));
  return parts.join(", ");
}

/** The fix commands of every problem, failures first, each once: `next` in `--json`. */
function nextCommands(checks: readonly Check[]): string[] {
  const out: string[] = [];
  for (const level of ["fail", "warn"] as const) {
    for (const c of checks) {
      const cmd = c.level === level ? fixCommand(c) : undefined;
      if (cmd && !out.includes(cmd)) out.push(cmd);
    }
  }
  return out;
}

/** `--summary`: one line with the counts and the first fix, for hooks and the status line. */
function summaryLine(checks: readonly Check[], opts: { security?: boolean } = {}): string {
  const head = `turno doctor${opts.security ? " --security" : ""}: ${countsText(countChecks(checks))}`;
  const problems = checks.filter(isProblem);
  if (!problems.length) return head;
  const [first] = nextCommands(checks);
  if (first) return `${head}; fix: ${first}`;
  return `${head}; turno doctor${opts.security ? " --security" : ""} shows the manual steps`;
}

/** The doctor screen as lines: sections, one row per check with its fix, and a summary. */
function renderDoctor(
  checks: readonly Check[],
  io: Pick<Io, "env" | "isTty">,
  opts: {
    ms: number;
    security?: boolean;
    /** The command that runs these checks, for the `--fix` line (default `turno doctor`). */
    command?: string;
    fixed?: boolean;
    nerd?: boolean;
    colors?: Record<string, { color?: string | number }>;
  },
): string[] {
  const s = style(io, { nerd: opts.nerd });
  const out: string[] = [];
  const order = [...SECTIONS.map(([name]) => name)];
  for (const c of checks) if (!order.includes(sectionOf(c.area))) order.push(sectionOf(c.area));
  const STATE = { ok: "ok", warn: "warn", fail: "err", skip: "skip" } as const;
  const profileNames = checks.filter((c) => c.area.startsWith("profile ")).map((c) => c.area.slice("profile ".length));
  const pill = (name: string) => s.profile(name, opts.colors ? profileColor(opts.colors, name) : undefined);
  const pillWidth = Math.max(0, ...profileNames.map((n) => visibleWidth(pill(n))));
  // Fix lines start under the text, after the icon column.
  const iconWidth = Math.max(...(["ok", "warn", "err", "skip"] as const).map((n) => visibleWidth(s.icon(n))));
  const under = " ".repeat(2 + iconWidth + 1);
  const fixFlag = `${opts.command ?? `turno doctor${opts.security ? " --security" : ""}`} --fix`;

  for (const section of order) {
    const rows = checks.filter((c) => sectionOf(c.area) === section);
    if (!rows.length) continue;
    if (out.length) out.push("");
    out.push(s.header(section));
    for (const [i, c] of rows.entries()) {
      const status = statusOf(c.level);
      let text = c.text;
      let lead = "";
      if (c.area.startsWith("profile ")) {
        const name = c.area.slice("profile ".length);
        const prefix = `profile ${name}: `;
        if (text.startsWith(prefix)) text = text.slice(prefix.length);
        // On a terminal the pill opens each profile's rows; plain text names it on every row, for grep.
        const first = rows[i - 1]?.area !== c.area;
        lead = `${padEnd(first || !s.color ? pill(name) : "", pillWidth)}  `;
      }
      const body = status === "skip" ? s.muted(text) : status === "fail" ? s.err(text) : text;
      out.push(s.wrap(`  ${padEnd(s.icon(STATE[status]), iconWidth)} ${lead}`, body));
      if (status === "ok") continue;
      const cmd = fixCommand(c);
      // Rows in a run with the same fix (one profile's links) share one fix line, after the last.
      const nextRow = rows[i + 1];
      if (cmd && nextRow && nextRow.area === c.area && statusOf(nextRow.level) !== "ok" && fixCommand(nextRow) === cmd)
        continue;
      const label = status === "skip" ? "optional:" : "fix:";
      if (cmd) {
        const auto = c.fix && isProblem(c) && cmd !== fixFlag ? s.muted(` (${fixFlag} runs it)`) : "";
        out.push(s.wrap(`${under}${s.muted(label)} `, `${status === "skip" ? s.muted(cmd) : s.bold(cmd)}${auto}`));
      } else if (c.manual) {
        out.push(
          s.wrap(
            `${under}${s.muted(status === "skip" ? label : "manual:")} `,
            status === "skip" ? s.muted(c.manual) : c.manual,
          ),
        );
      }
    }
  }

  const n = countChecks(checks);
  out.push(
    "",
    `${countsText(n, { ok: s.ok, warn: s.warn, err: s.err, muted: s.muted })} ${s.muted(`in ${duration(opts.ms)}`)}`,
  );
  const problems = checks.filter(isProblem);
  const repairable = problems.filter((c) => c.fix).length;
  if (repairable && !opts.fixed) {
    const label = s.lead("next", s.bold(s.accent("Next")));
    const what =
      repairable === problems.length
        ? `repairs ${repairable === 1 ? "it" : `all ${repairable}`}`
        : `repairs ${repairable} of ${problems.length}; the others name their fix above`;
    out.push(s.wrap(`${label}  `, `${s.bold(fixFlag)}  ${s.muted(what)}`));
  }
  return out;
}

/**
 * `--report`: a Markdown block for an issue (versions, OS, agents, paths, mcpd, the findings),
 * with no tokens or secret values. Exits like doctor does.
 */
async function report(io: Io, checks: readonly Check[], security: boolean): Promise<number> {
  let config: Config | undefined;
  try {
    config = loadConfig(io.env);
  } catch {
    config = undefined;
  }
  const mcpd = await mcpdStatus(io.env, config);
  let status: Record<string, unknown> | undefined;
  if (mcpd.running) {
    const { mcpdRequest } = await import("./mcp.js");
    const r = await mcpdRequest(io.env, "GET", "/status");
    if (r !== "down" && r.status === 200 && typeof r.body === "object" && r.body !== null)
      status = r.body as Record<string, unknown>;
  }
  const { reportMarkdown } = await import("../diagnostics.js");
  const lines = await reportMarkdown(io.env, {
    counts: countChecks(checks),
    checks: checks.map((c) => ({
      status: statusOf(c.level),
      area: c.area,
      text: c.text,
      ...(fixCommand(c) ? { fix: fixCommand(c)! } : {}),
    })),
    mcpd,
    ...(status ? { status } : {}),
    security,
  });
  for (const l of lines) io.out(l);
  return checks.some((c) => c.level === "fail") ? 1 : 0;
}

export async function doctor(
  io: Io,
  opts: {
    fix?: boolean;
    json?: boolean;
    security?: boolean;
    summary?: boolean;
    report?: boolean;
    cutover?: boolean;
    parsed?: Parsed;
    /** Other checks in the same shape (`turno host doctor`), with the command that runs them. */
    collect?: (env: NodeJS.ProcessEnv) => Promise<Check[]>;
    command?: string;
    /** The exit status for the final checks; by default 1 when one fails, else 0. */
    exitCode?: (checks: readonly Check[]) => number;
  } = {},
): Promise<number> {
  const start = Date.now();
  const collect = opts.collect ?? (opts.security ? securitySection : collectChecks);
  const quiet = opts.json || opts.summary;
  let checks = await collect(io.env, { cutover: opts.cutover });
  if (opts.report) return report(io, checks, Boolean(opts.security));
  if (opts.fix) {
    const fixes = new Map<string, Fix>();
    for (const c of checks) if (c.fix && isProblem(c) && !fixes.has(c.fix.label)) fixes.set(c.fix.label, c.fix);
    const s = quiet ? undefined : style(io);
    for (const f of fixes.values()) {
      if (s) io.out(s.bold(`$ ${f.label}`));
      await f.run(quiet ? { ...io, out: () => {} } : io);
    }
    if (fixes.size) {
      if (s) io.out("");
      checks = await collect(io.env, { cutover: opts.cutover });
    } else if (s) io.out(`Nothing to fix automatically.\n`);
  }
  const failed = checks.some((c) => c.level === "fail");
  const code = opts.exitCode ? opts.exitCode(checks) : failed ? 1 : 0;
  const ms = Date.now() - start;
  if (opts.json) {
    emit(io, opts.parsed, DOCTOR_JSON, {
      // With its own exit status, a run is ok only when it exits 0 (a host asking to authorize exits 7).
      ok: opts.exitCode ? code === 0 : !failed,
      counts: countChecks(checks),
      ms,
      next: nextCommands(checks),
      checks: checks.map(({ fix, hint, manual, ...c }) => {
        const status = statusOf(c.level);
        const command = status === "ok" ? undefined : (fix?.label ?? hint);
        return {
          ...c,
          status,
          fix: command ?? null,
          auto: Boolean(fix) && status !== "ok" && status !== "skip",
          manual: status === "ok" ? null : (manual ?? null),
        };
      }),
    });
    return code;
  }
  if (opts.summary) {
    io.out(summaryLine(checks, { security: opts.security }));
    return code;
  }
  const look = lookOf(io.env);
  const render = { ms, security: opts.security, command: opts.command, fixed: opts.fix, ...look };
  for (const line of renderDoctor(checks, io, render)) io.out(line);
  return code;
}

/** Icons and profile colors from config.toml, as `turno status` uses them; defaults when it does not parse. */
function lookOf(env: NodeJS.ProcessEnv): { nerd: boolean; colors?: Record<string, { color?: string | number }> } {
  try {
    const config = loadConfig(env);
    return {
      nerd: config.icons === "nerd" || (config.icons === "auto" && nerdHere(env, config.nerdTerminals)),
      colors: config.profiles,
    };
  } catch {
    return { nerd: false };
  }
}

export const command: Command = {
  summary: "check everything (system, config, profiles, MCP, look, mcpd) and fix what is safe to fix",
  usage: [
    "Usage: turno doctor [--security] [--fix [--cutover]]",
    "                    [--json | --summary | --report]",
    "",
    "One row per check, in sections. Under each problem: the command that fixes it",
    "(fix: ...) or the manual step. Exits 1 when a check fails; warnings exit 0.",
    "",
    '--fix runs every repair marked "turno doctor --fix runs it" (relink a profile,',
    "rewrite launchers, finish an upgrade, start mcpd, sync configs), then checks",
    "again. --summary prints one line, the counts and the first fix, for hooks and",
    "status lines. --json gives each check a status (ok, warn, fail or skip), fix (a",
    "command or null), auto (whether --fix runs it) and manual, plus counts, ms and",
    "next (the fix commands, failures first).",
    "",
    "--fix leaves a launcher written by claudio as it is; --fix --cutover rewrites it",
    "for turno too (--cutover is only valid with --fix).",
    "",
    "--report prints a Markdown block to paste in an issue: turno, Node and OS",
    "versions, each agent and its version, mcpd's state, the warnings and failures,",
    "and every path turno uses. It holds no tokens or secret values; profile and",
    "server names appear.",
    "",
    "--security runs the security checks instead: who can read turno's folders, who",
    "holds the mcpd port, literal secrets in mcp.toml, agent configs and backups, MCP",
    "servers without an exact version, the age of the mcpd token and the audit log's",
    "hash chain. With --fix it narrows file modes under turno's folders.",
    "",
    "Examples:",
    "  $ turno doctor",
    "  $ turno doctor --fix",
    "  $ turno doctor --summary",
    "  $ turno doctor --security --json",
    "  $ turno doctor --report | pbcopy  # paste it in an issue",
  ].join("\n"),
  flags: ["--security", "--fix", "--cutover", "--json", "--summary", "--report"],
  json: DOCTOR_JSON,
  async run(args, io) {
    const p = parseFlags(
      args,
      {
        security: { type: "boolean" },
        fix: { type: "boolean" },
        cutover: { type: "boolean" },
        summary: { type: "boolean" },
        report: { type: "boolean" },
        ...JSON_FLAG,
      },
      0,
    );
    const modes = (["json", "summary", "report"] as const).filter((m) => bool(p, m));
    if (modes.length > 1) return fail(`${modes.map((m) => `--${m}`).join(" and ")} do not go together`);
    if (bool(p, "report") && bool(p, "fix"))
      return fail("--report only reads; run turno doctor --fix first, then --report");
    if (bool(p, "cutover") && !bool(p, "fix")) return fail("--cutover only goes with --fix");
    return doctor(io, {
      fix: bool(p, "fix"),
      cutover: bool(p, "cutover"),
      json: bool(p, "json"),
      security: bool(p, "security"),
      summary: bool(p, "summary"),
      report: bool(p, "report"),
      parsed: p,
    });
  },
};
