import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../../core/config.js";
import { Journal } from "../../core/journal.js";
import { paths, tildify, writePrivateFile } from "../../core/paths.js";
import { listProfiles } from "../../core/profiles.js";
import { fetchLatest, fetchTag, isSemver, updateChecksOff } from "../../core/update.js";
import {
  type Install,
  ONE_OFF_RUNNERS,
  compareVersions,
  detectInstall,
  isOneOff,
  packageInfo,
  upgradeCommand,
} from "../../core/version.js";
import { DRY_RUN, JSON_FLAG, bool, parseFlags, str } from "../args.js";
import { emit, jsonOutput } from "../output.js";
import { type Command, type Io, confirm, fail } from "../io.js";
import { findOnPath, launcherPath } from "../launch.js";
import { BROWSER_API } from "./browser.js";
import {
  HEADERS_SHIM,
  turnoCommand,
  isClaudioLauncher,
  isGenerated,
  writeHeadersShim,
  writeHelperLaunchers,
  writeLauncher,
} from "../launchers.js";

/** `turno upgrade --check --json`. */
const CHECK_FIELDS = ["current", "latest", "channel", "method", "updateAvailable", "error", "note", "browser"];
const CHECK_JSON = jsonOutput(CHECK_FIELDS);

const USAGE = `Usage:
  turno upgrade [--channel latest|next] [--to <version>] [--dry-run] [--yes]
                                     install the newest release with the tool that installed turno
  turno upgrade --check [--json]   only ask the registry what the newest release is
  turno upgrade --finish [--yes]   after an upgrade: rewrite launchers, check config, show what changed

When agent configs need a new gateway token, --finish offers to run turno mcp sync (in a
terminal it asks; --yes runs it without asking).

turno knows how it was installed (npm, pnpm, yarn, bun, volta, Homebrew, or a git checkout) and
runs the matching command. A copy that npx, pnpm dlx or bunx runs once has nothing to upgrade:
the next run of that runner with @latest gets the newest release. Once a day interactive commands look for a new release in the background and
mention it once; set update_check = false in config.toml or TURNO_NO_UPDATE_CHECK=1 to stop that.

Examples:
  $ turno upgrade --check
  $ turno upgrade
  $ turno upgrade --dry-run --to 1.2.3
  $ turno upgrade --finish`;

function versionFile(env: NodeJS.ProcessEnv): string {
  return join(paths(env).state, "version");
}

/** The turno version that last finished an upgrade (or first ran setup). */
export function recordedVersion(env: NodeJS.ProcessEnv): string | undefined {
  try {
    return readFileSync(versionFile(env), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function recordVersion(env: NodeJS.ProcessEnv): void {
  writePrivateFile(versionFile(env), `${packageInfo().version}\n`, env);
}

/** CHANGELOG sections newer than `from`, up to the running version. */
export function changesSince(from: string | undefined, changelog: string, to = packageInfo().version): string {
  const out: string[] = [];
  let keep = false;
  for (const line of changelog.split("\n")) {
    const m = /^## \[?v?(\d+\.\d+\.\d+[^\]\s]*)/.exec(line);
    if (m) keep = compareVersions(m[1]!, to) <= 0 && (!from || compareVersions(m[1]!, from) > 0);
    if (keep) out.push(line);
  }
  return out.join("\n").trim();
}

/**
 * Steps after the files changed: idempotent, safe to run any time. `sync` says what to do when
 * agent configs need `turno mcp sync`: ask (in a terminal; elsewhere only say so), run it, or
 * only say so (doctor, which offers the sync as a fix of its own).
 */
export async function finishUpgrade(
  io: Io,
  opts: { sync?: "ask" | "yes" | "no"; keepClaudio?: boolean; browser?: BrowserUpdateDeps } = {},
): Promise<number> {
  const env = io.env;
  const before = recordedVersion(env);
  const now = packageInfo().version;
  let config;
  try {
    config = loadConfig(env);
  } catch (err) {
    io.out(`config: ${(err as Error).message} (turno config edit)`);
  }
  // Launchers bake the path of the running turno, which changes with some package managers.
  // The journal records the ones that change, so `turno undo` can put the old ones back.
  const journal = new Journal(env, "upgrade --finish");
  let rewritten = 0;
  for (const name of config ? listProfiles(config, env) : []) {
    const file = launcherPath(name, env);
    if (file && isGenerated(file) && !(opts.keepClaudio && isClaudioLauncher(file))) {
      writeLauncher(name, env, undefined, journal);
      rewritten++;
    }
  }
  const bin = paths(env).bin;
  if (["turno-auto", "turno-open"].some((f) => existsSync(join(bin, f)) && isGenerated(join(bin, f)))) {
    rewritten += writeHelperLaunchers(env, turnoCommand(), journal, opts.keepClaudio).length;
  }
  // Synced agent configs run this script, so it follows the turno that runs now.
  if (existsSync(join(bin, HEADERS_SHIM)) && isGenerated(join(bin, HEADERS_SHIM))) {
    writeHeadersShim(env, turnoCommand(), journal);
    rewritten++;
  }
  if (rewritten) io.out(`launchers: ${rewritten} rewritten for turno ${now}`);
  const hint = journal.hint();
  if (hint) io.out(hint);
  // Configs synced before per-profile gateway tokens send the master token, which mcpd refuses
  // for MCP sessions, and configs synced before `turno mcp headers` still hold a token: say so
  // here instead of leaving it to the first failed call or the next manual sync.
  const tokens = (await import("../../mcpd/health.js")).tokenSyncCheck(env);
  if (tokens) {
    const mode = opts.sync ?? "ask";
    let run = mode === "yes";
    if (mode === "ask" && io.ask) {
      io.out(tokens.text);
      run = await confirm(io, "run turno mcp sync now?");
    }
    if (run) {
      const { command } = await import("./mcp.js");
      if ((await command.run(["sync"], io)) !== 0)
        io.err("turno: turno mcp sync did not finish every profile; run it again once their sessions are closed");
    } else io.out(`${tokens.text}; run: turno mcp sync`);
  }
  // A failed update still lets the steps below run; --finish then exits 1.
  const browserOk = await updateBrowser(io, opts.browser);
  await refreshDaemonService(io);
  recordVersion(env);
  if (before && before !== now) {
    io.out(`turno ${before} -> ${now}`);
    const log = join(packageInfo().root, "CHANGELOG.md");
    if (existsSync(log)) {
      const changes = changesSince(before, readFileSync(log, "utf8"));
      if (changes) io.out(`\n${changes}`);
    }
  } else io.out(`turno ${now} is set up`);
  return browserOk ? 0 : 1;
}

/** For tests: how turno was installed, where it is, each tool's global folder, how a command runs. */
export interface BrowserUpdateDeps {
  install?: Install;
  self?: string;
  globalFolder?: (method: string, env: NodeJS.ProcessEnv) => string | Error | undefined;
  run?: (step: string[]) => number | null;
}

const ASK_GLOBAL: Record<string, string[]> = {
  npm: ["npm", "root", "--global"],
  pnpm: ["pnpm", "root", "--global"],
  yarn: ["yarn", "global", "dir"],
};

/** The node_modules folder `<tool> add --global` installs into, as the tool says; why not, when it cannot. */
function globalFolder(method: string, env: NodeJS.ProcessEnv): string | Error | undefined {
  const ask = ASK_GLOBAL[method];
  if (!ask) return undefined;
  const r = spawnSync(ask[0]!, ask.slice(1), { env, encoding: "utf8", timeout: 10_000 });
  const out = r.status === 0 ? r.stdout.trim() : "";
  if (!out) return new Error(`\`${ask.join(" ")}\` failed (${r.error?.message ?? `exit ${r.status ?? r.signal}`})`);
  return method === "yarn" ? join(out, "node_modules") : out;
}

const plain = (v: string) => /^\d+\.\d+\.\d+$/.test(v);

/** Where turno-browser is installed, asking each tool for its global folder at most once. */
async function findBrowser(env: NodeJS.ProcessEnv, deps: BrowserUpdateDeps) {
  const { OPTIONAL, findOptional } = await import("../optional.js");
  const asked = new Map<string, string | Error | undefined>();
  const folder = (method: string) => {
    if (!asked.has(method)) asked.set(method, (deps.globalFolder ?? globalFolder)(method, env));
    return asked.get(method);
  };
  const npmRoot = () => {
    const f = folder("npm");
    return typeof f === "string" ? f : undefined;
  };
  const self = deps.self ?? packageInfo().root;
  const found = findOptional(OPTIONAL.browser, { env, self, globalRoot: npmRoot, pnpmRoot: () => folder("pnpm") });
  return { pkg: OPTIONAL.browser, found, folder, asked };
}

/**
 * Why a turno-browser that declares `api` cannot work with this turno, or undefined when it can or
 * declares nothing (every release before `turnoApi` existed). turno accepts the same major and at
 * least the minor it was built against.
 */
function browserApiProblem(version: string, api: { major: number; minor: number } | undefined) {
  if (!api || (api.major === BROWSER_API.major && api.minor >= BROWSER_API.minor)) return undefined;
  return `turno-browser ${version} has browser API ${api.major}.${api.minor}, and this turno needs ${BROWSER_API.major}.${BROWSER_API.minor} or a newer minor of ${BROWSER_API.major}: not installing it`;
}

/**
 * The version of the installed turno-browser and the newest on `channel`; says why when the registry
 * has none. A newest one this turno cannot use is no update: `incompatible` says why.
 */
async function newestBrowser(io: Io, deps: BrowserUpdateDeps, channel: string) {
  const current = (await findBrowser(io.env, deps)).found?.version;
  if (!isSemver(current)) return undefined;
  const { version: latest, turnoApi, error } = await fetchTag(io.env, "turno-browser", channel);
  if (!latest) return void io.err(`turno-browser: could not ask the registry for its newest version (${error})`);
  const incompatible = browserApiProblem(latest, turnoApi);
  const newer = compareVersions(current, latest) < 0;
  return {
    current,
    latest,
    updateAvailable: newer && !incompatible,
    ...(newer && incompatible ? { incompatible } : {}),
  };
}

/**
 * A turno-browser version other than the one this turno was published with: `from` says where it
 * comes from, and with `preview` (what runs it) the update is only described.
 */
interface BrowserTarget {
  version: string;
  from: string;
  preview?: string;
}

/**
 * `turno upgrade` is the old turno's, so this step of the new one updates turno-browser when its
 * version is lower than the one this turno was published with (or `target`'s): with the tool that
 * installed turno, when the copy is in the global folder that tool reports. Else it prints the
 * command (in the global folder of another tool) or says to update it with the tool that installed
 * it; so it does for a prerelease or build on either side, which it does not compare. Not
 * installed, the same or newer, or a checkout (no version pinned): nothing. False when the update
 * failed.
 */
export async function updateBrowser(io: Io, deps: BrowserUpdateDeps = {}, target?: BrowserTarget): Promise<boolean> {
  const self = deps.self ?? packageInfo().root;
  // pnpm writes the version it built with over `workspace:*` when it publishes turno-cli.
  const pin =
    target?.version ??
    (JSON.parse(readFileSync(join(self, "package.json"), "utf8")) as { devDependencies?: Record<string, string> })
      .devDependencies?.["turno-browser"];
  if (!isSemver(pin)) return true;
  const { pkg, found, folder, asked } = await findBrowser(io.env, deps);
  // Nothing was tried, so nothing failed; but a global folder went unchecked.
  for (const failed of found ? [] : asked.values())
    if (failed instanceof Error) io.out(`${pkg.name}: ${failed.message}, so turno did not look there`);
  if (!found || !isSemver(found.version) || found.version === pin) return true;
  const compared = plain(found.version) && plain(pin);
  if (compared && compareVersions(found.version, pin) >= 0) return true;
  const theirs = detectInstall(found.dir);
  const steps = ["npm", "pnpm", "yarn", "bun"].includes(theirs.method)
    ? upgradeCommand(theirs, pkg.name, pin)
    : undefined;
  const root = steps ? folder(theirs.method) : undefined;
  const real = (dir: string) => {
    try {
      return realpathSync(dir);
    } catch {
      return dir;
    }
  };
  const there = typeof root === "string" && real(root) === real(dirname(found.dir));
  // bun cannot say where it installs, nor pnpm into which of its groups: their command is only printed.
  const line =
    there || theirs.method === "bun" || found.pnpmGroup ? steps?.map((s) => s.join(" ")).join(" && ") : undefined;
  const from = target?.from ?? "which this turno was published with";
  const why = compared
    ? `${pkg.name} ${found.version} in ${tildify(found.dir, io.env)} is older than ${pin}, ${from}`
    : `${pkg.name} ${found.version} in ${tildify(found.dir, io.env)} may be older than ${pin}, ${from} (a prerelease is not compared)`;
  const advice = line ? `: ${line}` : ` to ${pin} with the tool that installed it`;
  if (root instanceof Error) {
    io.out(`${why}; ${root.message}, so turno cannot tell where it installs: update it${advice}`);
    return true;
  }
  if (!there || !line || !compared || theirs.method !== (deps.install ?? detectInstall()).method) {
    io.out(`${why}; update it${advice}`);
    return true;
  }
  if (target?.preview) {
    io.out(`${why}; ${target.preview}: ${line}`);
    return true;
  }
  io.out(`${why}; updating it`);
  const run = deps.run ?? ((step) => spawnSync(step[0]!, step.slice(1), { stdio: "inherit", env: io.env }).status);
  for (const step of steps!) {
    io.out(`$ ${step.join(" ")}`);
    const status = run(step);
    if (status !== 0) {
      io.err(`turno: ${step[0]} failed (exit ${status}); update ${pkg.name} by hand: ${line}`);
      return false;
    }
  }
  return true;
}

/**
 * The mcpd service runs the turno that installed it, and the old code keeps running until a
 * restart: rewrite the service file for this version and restart it, when one is installed.
 */
async function refreshDaemonService(io: Io): Promise<void> {
  const { installedBackend } = await import("../../mcpd/service.js");
  const backend = await installedBackend(io.env);
  if (!backend) return;
  io.out(
    `mcpd: rewriting the ${backend.noun} for turno ${packageInfo().version} and restarting it; open sessions reconnect on their next call`,
  );
  const { installDaemonService, saidStillStopping } = await import("./mcpd.js");
  const code = await installDaemonService(io, { command: "upgrade --finish" });
  if (code && !(await saidStillStopping(io, backend.kind)))
    io.err("turno: mcpd was not restarted; run turno mcp daemon start");
}

export const command: Command = {
  summary: "update turno to the newest release (or check for one)",
  usage: USAGE,
  flags: ["--check", "--channel", "--to", "--dry-run", "--json", "--finish", "--yes"],
  json: CHECK_JSON,
  run: (args, io) => runUpgrade(args, io),
};

/** `turno upgrade`; `deps.install` stands for how this turno was installed, for tests. */
export async function runUpgrade(
  args: string[],
  io: Io,
  deps: { install?: Install; browser?: BrowserUpdateDeps } = {},
): Promise<number> {
  const p = parseFlags(
    args,
    {
      check: { type: "boolean" },
      finish: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      channel: { type: "string" },
      to: { type: "string" },
      ...DRY_RUN,
      ...JSON_FLAG,
    },
    0,
  );
  const yes = bool(p, "yes");
  if (bool(p, "finish")) return finishUpgrade(io, { sync: yes ? "yes" : "ask" });
  const to = str(p, "to");
  if (to !== undefined && !isSemver(to)) fail(`--to needs a version like 1.2.3 (got "${to}")`);
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(str(p, "channel") ?? "latest"))
    fail("--channel needs a dist-tag such as latest or next");
  const pkg = packageInfo();
  const install = deps.install ?? detectInstall();
  const channel = str(p, "channel") ?? "latest";
  const off = updateChecksOff(io.env);
  const fromRegistry = install.method !== "source" && install.method !== "unknown";

  if (bool(p, "check")) {
    if (pkg.private || !fromRegistry) {
      const why = pkg.private ? "this copy is not published to a registry" : `installed from ${install.method}`;
      if (bool(p, "json"))
        emit(io, p, CHECK_JSON, { current: pkg.version, latest: null, method: install.method, note: why });
      else io.out(`turno ${pkg.version} (${why}; turno upgrade pulls the source)`);
      return 0;
    }
    const s = await fetchLatest(io.env, channel);
    const newer = s.latest && compareVersions(s.latest, pkg.version) > 0;
    // When turno is the newest, a newer turno-browser can still be on the channel.
    const b = s.latest && !newer ? await newestBrowser(io, deps.browser ?? {}, channel) : undefined;
    const again = channel === "latest" ? "turno upgrade" : `turno upgrade --channel ${channel}`;
    if (bool(p, "json"))
      emit(io, p, CHECK_JSON, {
        current: pkg.version,
        latest: s.latest ?? null,
        channel,
        method: install.method,
        updateAvailable: Boolean(newer),
        error: s.error ?? null,
        browser: b ?? null,
      });
    else if (s.error) io.out(`could not reach the registry: ${s.error}`);
    else
      io.out(
        newer
          ? `turno ${s.latest} is available (you have ${pkg.version}): ${again}`
          : `turno ${pkg.version} is the newest on ${channel}${b?.updateAvailable ? `; turno-browser ${b.latest} is available (you have ${b.current}): ${again}` : ""}${b?.incompatible ? `; ${b.incompatible}` : ""}`,
      );
    return s.error ? 1 : 0;
  }

  if (isOneOff(install.method)) {
    // A copy in npx's (pnpm dlx's, bunx's) cache: nothing to replace, the runner fetches releases.
    const once = ONE_OFF_RUNNERS[install.method];
    io.out(`turno runs from ${once.runner}'s cache for this run: \`${once.latest}\` runs the newest release.`);
    io.out(`To keep turno, install it: ${once.install}`);
    return 0;
  }
  if (fromRegistry && off === "this copy is not published to a registry")
    fail("this copy is not published to a registry");
  let spec = str(p, "to") ?? channel;
  let browser: string | undefined;
  if (fromRegistry && !str(p, "to")) {
    const s = await fetchLatest(io.env, channel);
    browser = s.browser;
    if (s.error) fail(`could not reach the registry: ${s.error}`);
    if (s.latest && compareVersions(s.latest, pkg.version) <= 0) {
      io.out(`turno ${pkg.version} is already the newest on ${channel}`);
      // A turno-browser release that turno does not move with: updated by the same rules as --finish.
      const b = await newestBrowser(io, deps.browser ?? {}, channel);
      if (b?.incompatible) io.out(b.incompatible);
      if (!b?.updateAvailable) return 0;
      const preview = bool(p, "dry-run") ? "turno upgrade updates it" : undefined;
      const target = { version: b.latest, from: `the newest on ${channel}`, preview };
      return (await updateBrowser(io, { ...deps.browser, install }, target)) ? 0 : 1;
    }
    spec = s.latest ?? channel;
  }
  // Whatever reaches the package manager is a plain version or a dist-tag, never a URL or range.
  if (!isSemver(spec) && !/^[a-z][a-z0-9-]{0,63}$/.test(spec)) fail(`refusing to install "${spec}": not a version`);
  const steps = upgradeCommand(install, pkg.name, spec);
  if (!steps)
    return fail(`cannot tell how turno was installed (${install.root}); reinstall it with your package manager`);
  for (const step of steps) {
    io.out(`$ ${step.join(" ")}`);
    if (bool(p, "dry-run")) continue;
    const r = spawnSync(step[0]!, step.slice(1), { stdio: "inherit", env: io.env });
    if (r.status !== 0) {
      io.err(`turno: ${step[0]} failed (exit ${r.status ?? r.signal}); nothing else was changed`);
      return 1;
    }
  }
  if (bool(p, "dry-run")) {
    // `upgrade --finish` of the new version runs in that version; this says what it will do.
    const target = { from: "which the new turno was published with", preview: "turno upgrade --finish updates it" };
    if (browser) await updateBrowser(io, { ...deps.browser, install }, { ...target, version: browser });
    return 0;
  }
  // The new files are in place: let the new version finish its own upgrade.
  const self = install.method === "source" ? process.argv[1] : findOnPath("turno", io.env);
  if (!self) {
    io.out("upgraded; run `turno upgrade --finish` to rewrite the launchers");
    return 0;
  }
  const finish = ["upgrade", "--finish", ...(yes ? ["--yes"] : [])];
  const r = spawnSync(
    install.method === "source" ? process.execPath : self,
    install.method === "source" ? [self, ...finish] : finish,
    { stdio: "inherit", env: io.env },
  );
  return r.status ?? 1;
}
