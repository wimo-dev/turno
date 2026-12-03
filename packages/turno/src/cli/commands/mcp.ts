import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { adapter } from "../../agents/index.js";
import { gatewaySnippet, isSnippetAgent, SNIPPET_AGENTS } from "../../agents/snippets.js";
import { type Config, isValidProfileName, loadConfig } from "../../core/config.js";
import { Journal } from "../../core/journal.js";
import {
  type Manifest,
  type StdioServer,
  type ToolFilter,
  loadManifest,
  parseManifest,
  servesProfile,
} from "../../core/manifest.js";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, ensurePrivateDir, paths, tildify } from "../../core/paths.js";
import { agentOf, listProfiles } from "../../core/profiles.js";
import { hubProfileOf, syncTargets } from "../../mcpd/targets.js";
import { liveSessions } from "../../core/sessions.js";
import { DRY_RUN, FORCE, type FlagSpec, JSON_FLAG, bool, parseFlags, str } from "../args.js";
import { type Sub, group } from "../group.js";
import { highlightJson, highlightToml } from "../highlight.js";
import { type Io, colors, fail, paint, plural } from "../io.js";
import { duration, profileColor, style } from "../style.js";
import { emit, jsonOutput } from "../output.js";
import { LOG_FLAGS, LOG_JSON, SAVINGS_FLAGS, SAVINGS_JSON, TOP_FLAGS, TOP_JSON } from "./mcp-observe.js";
import { LOGIN_FLAGS, LOGIN_JSON, LOGOUT_FLAGS, type LoginRow, describeLogin, oauthLogins } from "./mcp-oauth.js";
import { CALL_FLAGS, CALL_JSON } from "./mcp-call.js";
import { ADD_DETAILS, ADD_FLAGS, ADD_SYNOPSIS } from "./mcp-add.js";
import { EXPORT_FLAGS, EXPORT_JSON, IMPORT_FLAGS as IMPORT_FILE_FLAGS } from "./mcp-share.js";

const run = promisify(execFile);

const flagsOf = (spec: FlagSpec) => Object.keys(spec).map((k) => `--${k}`);

/** Said once per process when the port holder is not this user's mcpd. */
let warnedHolder = false;

/** Why a request to mcpd got no answer: nothing runs, the port holder is not this user's mcpd, it was too slow, or something else failed. */
export type McpdMiss = { miss: "down" | "unverified" | "timeout" | "error"; message?: string };

/**
 * One authenticated request to the running mcpd, with the port and token `mcp sync` writes.
 * "down" when there is no token or nothing answers, "unverified" when the port holder does not
 * prove it is this user's mcpd (mcpd/hello.ts; the token is sent only after that proof),
 * "timeout" or "error" when the request itself failed. Kept small so the endpoints can change.
 */
export async function mcpdAsk(
  env: NodeJS.ProcessEnv,
  method: "GET" | "POST",
  path: string,
  timeoutMs = 2000,
  warn: (message: string) => void = (m) => process.stderr.write(`turno: ${m}\n`),
): Promise<{ status: number; body: unknown } | McpdMiss> {
  const { mcpdPort, readToken } = await import("../../mcpd/state.js");
  const { McpdTimeoutError, connectMcpd, holderProblem } = await import("../../mcpd/hello.js");
  const token = readToken(env);
  if (!token) return { miss: "down" };
  const port = mcpdPort(env);
  let v: Awaited<ReturnType<typeof connectMcpd>>;
  try {
    v = await connectMcpd(port, token, { env });
  } catch (err) {
    return { miss: "error", message: (err as Error).message };
  }
  if (v.state === "down") return { miss: "down" };
  if (v.state !== "ours") {
    if (!warnedHolder) {
      warnedHolder = true;
      const p = holderProblem(port, v);
      warn(`${p.text}: ${p.hint}`);
    }
    return { miss: "unverified" };
  }
  try {
    return await v.link.request(method, path, timeoutMs);
  } catch (err) {
    return err instanceof McpdTimeoutError
      ? { miss: "timeout", message: err.message }
      : { miss: "error", message: (err as Error).message };
  } finally {
    v.link.close();
  }
}

/** mcpdAsk, with every way of getting no answer as "down". */
export async function mcpdRequest(
  env: NodeJS.ProcessEnv,
  method: "GET" | "POST",
  path: string,
  timeoutMs = 2000,
  warn?: (message: string) => void,
): Promise<{ status: number; body: unknown } | "down"> {
  const r = await mcpdAsk(env, method, path, timeoutMs, warn);
  return "miss" in r ? "down" : r;
}

async function mcpdAnswers(env: NodeJS.ProcessEnv): Promise<boolean> {
  const r = await mcpdRequest(env, "GET", "/status");
  return r !== "down" && r.status === 200;
}

// list ---------------------------------------------------------------------------------------

const LIST_FLAGS: FlagSpec = { ...JSON_FLAG };

/** `turno mcp list --json`: one element per server; remote and stdio servers fill different fields. */
const LIST_JSON = jsonOutput([
  "name",
  "kind",
  "url",
  "proxy",
  "auth",
  "logins",
  "command",
  "scope",
  "exclusive",
  "idleSeconds",
  "profiles",
  "package",
  "variants",
  "tools",
  "variantTools",
]);
/** `turno mcp config --json`. */
const CONFIG_JSON = jsonOutput(["agent", "profile", "servers", "file", "notes", "text"]);
/** `turno mcp doctor --json`. */
const DOCTOR_JSON = jsonOutput(["ok", "plugins", "direct", "logins"]);

/** "allow get_*, list_*, deny *_delete": a tool filter as text, or "" when it filters nothing. */
function filterText(f: ToolFilter | undefined): string {
  if (!f) return "";
  return [f.allow ? `allow ${f.allow.join(", ")}` : "", f.deny ? `deny ${f.deny.join(", ")}` : ""]
    .filter(Boolean)
    .join(", ");
}

async function list(args: string[], io: Io): Promise<number> {
  const flags = parseFlags(args, LIST_FLAGS, 0);
  const m = loadManifest(io.env);
  const names = Object.keys(m.servers).sort();
  const logins = await oauthLogins(io.env);
  const loginsOf = (name: string) => logins.filter((l) => l.server === name);
  if (bool(flags, "json")) {
    emit(
      io,
      flags,
      LIST_JSON,
      names.map((n) => {
        const s = m.servers[n]!;
        const tools = s.tools ?? null;
        return s.kind === "remote"
          ? {
              name: n,
              kind: "remote",
              url: s.url,
              proxy: Boolean(s.proxy),
              profiles: s.profiles,
              tools,
              ...(s.oauth
                ? { auth: "oauth", logins: Object.fromEntries(loginsOf(n).map((l) => [l.variant, l.state])) }
                : {}),
            }
          : {
              name: n,
              kind: "stdio",
              command: s.builtin ? `builtin ${s.builtin}` : s.command,
              scope: s.scope,
              exclusive: Boolean(s.exclusive),
              idleSeconds: s.idle,
              profiles: s.profiles,
              package: s.package ?? null,
              variants: Object.keys(s.variants),
              tools,
              variantTools: Object.fromEntries(
                Object.entries(s.variants).flatMap(([v, d]) => (d.tools ? [[v, d.tools]] : [])),
              ),
            };
      }),
    );
    return 0;
  }
  if (!names.length) {
    io.out(
      `no servers in ${tildify(paths(io.env).mcpFile, io.env)} yet; draft it from your agent configs with turno mcp import, or add one with turno mcp add`,
    );
    return 0;
  }
  const st = style(io);
  let profileColors: Config["profiles"] = {};
  try {
    profileColors = loadConfig(io.env).profiles;
  } catch {
    /* pills without their configured colors */
  }
  const live = await runningServers(io.env);
  const state = (s: (typeof m.servers)[string]): string => {
    if (s.kind === "remote" && !s.proxy) return st.muted("direct");
    if (!live) return st.muted("-");
    return live.has(s.name) ? st.lead("on", st.ok("running")) : st.lead("off", st.muted("stopped"));
  };
  const auth = (s: (typeof m.servers)[string]): string => {
    if (s.kind === "remote" && s.oauth) {
      const rows = loginsOf(s.name);
      const good = rows.every((l) => l.state === "logged in" || l.state === "expired");
      return good ? st.lead("ok", "oauth") : st.lead("warn", st.warn("oauth"));
    }
    const refs = Object.values(
      s.kind === "remote"
        ? s.headers
        : { ...s.env, ...Object.assign({}, ...Object.values(s.variants).map((v) => v.env)) },
    );
    return refs.some((v) => typeof v === "string" && /^(keychain|env):/.test(v)) ? "secret" : st.muted("-");
  };
  // Column titles: muted lowercase on a terminal, as in turno status; uppercase in plain text.
  const rows: string[][] = [
    ["SERVER", "KIND", "SCOPE", "IDLE", "PROFILES", "STATE", "AUTH", "DETAILS"].map((h) =>
      st.muted(st.color ? h.toLowerCase() : h),
    ),
  ];
  const sep = st.muted("; ");
  for (const name of names) {
    const s = m.servers[name]!;
    const where = s.profiles.includes("*")
      ? "all"
      : s.profiles.map((p) => st.profile(p, profileColor(profileColors, p))).join(st.color ? " " : ", ");
    const tools = filterText(s.tools) ? `tools: ${filterText(s.tools)}` : "";
    if (s.kind === "remote") {
      const logins = loginsOf(name).map((l: LoginRow) => {
        const text = `${l.variant === "default" ? "login" : `${l.variant} login`}: ${describeLogin(l)}`;
        return l.state === "logged in" || l.state === "expired" ? text : st.warn(text);
      });
      const details = [st.accent(s.url), tools, ...logins].filter(Boolean).join(sep);
      rows.push([
        st.bold(name),
        "remote",
        s.proxy ? "via mcpd" : "direct",
        s.proxy ? `${Math.round(s.idle / 60)}m` : st.muted("-"),
        where,
        state(s),
        auth(s),
        details,
      ]);
      continue;
    }
    const variants = Object.keys(s.variants);
    const installed = s.package && existsSync(join(paths(io.env).serversDir, s.name, "node_modules"));
    const details = [
      st.accent(s.builtin ? `builtin ${s.builtin}` : tildify(s.command, io.env)),
      variants.length ? `variants: ${variants.join(", ")}` : "",
      s.package ? (installed ? `package ${s.package}` : st.warn(`package ${s.package} (not installed)`)) : "",
      tools,
      ...Object.entries(s.variants).map(([v, d]) => (filterText(d.tools) ? `${v} tools: ${filterText(d.tools)}` : "")),
    ]
      .filter(Boolean)
      .join(sep);
    rows.push([
      st.bold(name),
      s.builtin ? "builtin" : "stdio",
      `${s.scope}${s.exclusive ? ", exclusive" : ""}`,
      `${Math.round(s.idle / 60)}m`,
      where,
      state(s),
      auth(s),
      details,
    ]);
  }
  io.out(st.header("MCP servers"));
  // A narrow terminal drops idle times, then auth and scope; the details wrap under their column.
  for (const l of st.table(rows, { columns: [{}, {}, { drop: 1 }, { drop: 3 }, {}, {}, { drop: 2 }, {}] })) io.out(l);
  if (!live)
    io.out(
      st.wrap(
        "  ",
        st.muted(
          "mcpd is not running, so nothing is: servers start on first use once it runs (turno mcp daemon start)",
        ),
      ),
    );
  return 0;
}

/** Names of the servers mcpd runs now, or undefined when mcpd does not answer. */
async function runningServers(env: NodeJS.ProcessEnv): Promise<Set<string> | undefined> {
  const r = await mcpdRequest(env, "GET", "/status", 1000);
  if (r === "down" || r.status !== 200 || typeof r.body !== "object" || r.body === null) return undefined;
  const instances = (r.body as { instances?: { server?: unknown }[] }).instances;
  return new Set(
    (Array.isArray(instances) ? instances : []).flatMap((i) => (typeof i?.server === "string" ? [i.server] : [])),
  );
}

// sync ---------------------------------------------------------------------------------------

export { hubProfileOf };

/**
 * Who has a live session: profiles from launcher run records (or the system profile), and
 * whether plain `claude` has one. Reads only the sandbox-able paths of `env`.
 */
function busyState(env: NodeJS.ProcessEnv, config: Config): { profiles: Set<string>; plain: boolean } {
  const sessions = liveSessions(env, config);
  return {
    profiles: new Set(sessions.flatMap((s) => (s.profile ? [s.profile] : []))),
    plain: sessions.some((s) => s.source === "system"),
  };
}

const SYNC_FLAGS: FlagSpec = { ...DRY_RUN, ...FORCE };

async function sync(args: string[], io: Io): Promise<number> {
  const flags = parseFlags(args, SYNC_FLAGS);
  const r = await syncProfiles(io, {
    dryRun: bool(flags, "dry-run"),
    force: bool(flags, "force"),
    only: flags.positionals,
    command: `mcp sync ${args.join(" ")}`.trim(),
  });
  return r.skipped ? 1 : 0;
}

export interface SyncOptions {
  dryRun?: boolean;
  force?: boolean;
  /** Profiles to sync; all when empty. */
  only?: string[];
  /** The journal name when sync keeps its own journal. */
  command?: string;
  /** Record the changes in this journal (turno init's) instead of one of its own; no undo hint is printed. */
  journal?: Journal;
  /** The servers to sync instead of mcp.toml's (`mcp add --dry-run` plans with the server it would add). */
  manifest?: Manifest;
}

/** Point every profile's agent config at the gateway. `changed` counts the files that change (or would). */
export async function syncProfiles(io: Io, opts: SyncOptions = {}): Promise<{ changed: number; skipped: number }> {
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const only = opts.only ?? [];
  const config = loadConfig(io.env);
  const known = new Set([...listProfiles(config, io.env), hubProfileOf(config), "hub"]);
  for (const name of only) if (!known.has(name)) fail(`no profile '${name}' (turno profile list shows them)`);
  const { profileServers, readManaged, syncServers, writeManaged } = await import("../../mcpd/sync.js");
  const { ensureToken, mcpdPort, readToken } = await import("../../mcpd/state.js");
  const { checkHeadersShim, headersHelper, resolveTurnoCommand, writeHeadersShim } = await import("../launchers.js");
  const manifest = opts.manifest ?? loadManifest(io.env);
  // A dry run never creates the token. No entry carries a token: Claude Code and Codex run
  // `turno mcp headers` for it, and the token files below serve the other launchers.
  const token = dryRun ? (readToken(io.env) ?? "<token>") : ensureToken(io.env);
  const port = mcpdPort(io.env);
  const p = paths(io.env);
  const managed = readManaged(p.mcpdManaged);
  const managedBefore = JSON.stringify(managed);
  const busy = busyState(io.env, config);
  /** Profiles whose config now asks turno mcp headers for the token (synced, not skipped). */
  const synced = new Set<string>();
  let skipped = 0;
  let changed = 0;
  let gatewayTargets = 0;
  const journal = opts.journal ?? new Journal(io.env, opts.command ?? "mcp sync", dryRun);
  const st = style(io);
  const started = Date.now();
  const rows: string[][] = [];
  const notes: string[] = [];
  let shimWarning: string | undefined;
  let shimDone = false;
  /**
   * The entries name turno-mcp-headers, so it is written (or, in a dry run, checked) before the
   * first config is: a file of that name turno did not write stops sync before any config points
   * at it. Every sync points it at the turno that runs now, as `turno upgrade --finish` does, so
   * the entries keep working when turno moves (a Node version switch).
   */
  const ensureShim = () => {
    if (shimDone) return;
    shimDone = true;
    if (dryRun) return checkHeadersShim(io.env);
    const turno = resolveTurnoCommand(io.env);
    writeHeadersShim(io.env, turno.words, journal);
    shimWarning = turno.warning;
  };
  for (const t of syncTargets(io.env, config, only)) {
    const where = tildify(t.file, io.env);
    const a = adapter(t.agent);
    const label = t.plain
      ? st.bold(`plain ${a.command}${config.system ? `, profile ${config.system}` : ""}`)
      : t.profile
        ? st.profile(t.profile, profileColor(config.profiles, t.profile))
        : st.bold(`${a.label} profiles`);
    // Before the busy check: a skipped profile's config already runs the script.
    ensureShim();
    const isBusy = t.plain
      ? busy.plain || busy.profiles.has(t.profile)
      : Boolean(t.profile) && busy.profiles.has(t.profile);
    if (isBusy && !force) {
      rows.push([
        st.icon("warn"),
        label,
        st.muted(where),
        st.warn(`${dryRun ? "would skip" : "skipped"}: has open sessions; close them or use --force`),
      ]);
      skipped++;
      continue;
    }
    const wanted = profileServers(manifest, t.profile, port, t.agent, headersHelper(t.profile, port, io.env));
    if (Object.values(manifest.servers).some((s) => servesProfile(s, t.profile) && !(s.kind === "remote" && !s.proxy)))
      gatewayTargets++;
    const prev = managed[t.file] ?? [];
    const apply = (dry: boolean) => syncServers(t.file, a.mcp.store, wanted, prev, { dryRun: dry });
    // Plan first, so a file that would not change is neither backed up nor rewritten.
    let res = apply(true);
    if (res.changed && !dryRun) {
      const before = journal.save(t.file);
      res = apply(false);
      journal.settle(before);
    }
    if (res.changed) changed++;
    if (t.profile) synced.add(t.profile);
    if (!dryRun) managed[t.file] = Object.keys(wanted);
    const verbs = dryRun
      ? ["would add", "would update", "would remove", "would leave alone"]
      : ["added", "updated", "removed", "left alone"];
    const parts = [res.added, res.updated, res.removed, res.foreign]
      .map((names, i) => (names.length ? `${verbs[i]} ${names.join(", ")}` : ""))
      .filter(Boolean);
    const detail = parts.length ? parts.join("; ") : res.changed ? "" : st.muted("no changes");
    rows.push([st.icon(!res.changed ? "skip" : dryRun ? "info" : "ok"), label, st.muted(where), detail]);
    const after = res.added.length && !dryRun ? a.mcp.afterSync?.(res.added) : undefined;
    if (after) notes.push(after);
  }
  for (const line of st.table(rows, { columns: [{}, {}, { drop: 1 }, {}] })) io.out(line);
  for (const n of notes) io.out(n);
  if (!dryRun && JSON.stringify(managed) !== managedBefore) writeManaged(p.mcpdManaged, managed);
  if (shimWarning) io.err(`turno: turno-mcp-headers: ${shimWarning}`);
  await syncTokenFiles(io, config, only, token, dryRun, synced);
  if (!dryRun && changed)
    io.out(st.wrap("  ", st.muted("New sessions pick this up; open sessions keep their old servers until restarted.")));
  if (!opts.journal)
    io.out(
      `  ${st.muted(`${dryRun ? "Planned" : "Synced"} ${plural(rows.length, "config")} in ${duration(Date.now() - started)}.`)}`,
    );
  const hint = changed && !dryRun && !opts.journal ? journal.hint() : undefined;
  if (hint) io.out(hint);
  if (gatewayTargets && !(await mcpdAnswers(io.env))) {
    io.err(
      st.wrap(
        "",
        `${paint(io, "warning", "33")}: mcpd is not running, so these profiles have no local MCP servers until you run: turno mcp daemon start`,
      ),
    );
  }
  return { changed, skipped };
}

/**
 * Agents that read the gateway token from the environment (Copilot, Cursor) get it from their
 * launcher, which asks `turno mcp headers` for it. Their private token file per profile stays for
 * launchers an older turno wrote (sync warns about those). Written even for profiles with open
 * sessions: those already hold their token, and the next launch needs the new one. Agents that
 * run the helper themselves (Codex) need no file, so sync removes the one it wrote for them.
 */
async function syncTokenFiles(
  io: Io,
  config: Config,
  only: string[],
  master: string,
  dryRun: boolean,
  /** Profiles whose config this sync rewrote (or found current); a skipped one keeps its file. */
  rewritten: Set<string>,
): Promise<void> {
  const tokens = await import("../../mcpd/tokens.js");
  const { profileToken, readProfileTokenFile, writeProfileTokenFile } = tokens;
  const { isGenerated, launcherName } = await import("../launchers.js");
  const changed: string[] = [];
  const oldLaunchers: string[] = [];
  const profiles = listProfiles(config, io.env);
  const synced = new Set(tokens.readSyncedTokenProfiles(io.env));
  const before = synced.size;
  const helperRun: string[] = [];
  for (const name of profiles) {
    if (only.length && !only.includes(name)) continue;
    const agent = agentOf(name, config);
    const launcher = join(paths(io.env).bin, launcherName(name, agent));
    const text = isGenerated(launcher) ? readFileSync(launcher, "utf8") : "";
    // Launchers an older turno wrote read the token file instead of asking turno mcp headers.
    if (text.includes("mcpd-tokens/")) oldLaunchers.push(name);
    if (!adapter(agent).tokenFromEnv) {
      // Until its config is rewritten, an old launcher of this profile may still need the file.
      if (synced.has(name) && rewritten.has(name)) helperRun.push(name);
      continue;
    }
    synced.add(name);
    if (
      dryRun
        ? readProfileTokenFile(name, io.env) !== profileToken(master, name)
        : writeProfileTokenFile(name, master, io.env)
    )
      changed.push(name);
  }
  const st = style(io);
  if (changed.length)
    io.out(
      st.note(
        dryRun ? "info" : "ok",
        `${dryRun ? "would write" : "wrote"} the gateway token of ${changed.join(", ")} for their launchers`,
      ),
    );
  // A full sync removes the token files it wrote for profiles that are gone. The token itself
  // stays valid until a rotation; the file is just no longer needed.
  const gone = only.length ? [] : [...synced].filter((n) => !profiles.includes(n)).sort();
  for (const name of [...gone, ...helperRun]) {
    synced.delete(name);
    if (dryRun ? !readProfileTokenFile(name, io.env) : !tokens.removeProfileTokenFile(name, io.env)) continue;
    const why = gone.includes(name) ? "no longer a profile" : "its agent asks turno mcp headers for the token";
    io.out(
      st.note(
        dryRun ? "info" : "ok",
        `${dryRun ? "would remove" : "removed"} the gateway token file of ${name} (${why})`,
      ),
    );
  }
  if (!dryRun && (synced.size !== before || gone.length || helperRun.length || changed.length))
    tokens.writeSyncedTokenProfiles([...synced], io.env);
  for (const name of oldLaunchers) {
    io.err(
      st.wrap(
        "",
        `${paint(io, "warning", "33")}: the launcher of ${name} hands its agent the gateway token without checking mcpd first; rewrite it with: turno profile repair ${name}`,
      ),
    );
  }
}

// config -------------------------------------------------------------------------------------

const CONFIG_FLAGS: FlagSpec = { agent: { type: "string" }, profile: { type: "string" }, ...JSON_FLAG };

async function config(args: string[], io: Io): Promise<number> {
  const p = parseFlags(args, CONFIG_FLAGS, 0);
  const agent = str(p, "agent");
  if (!agent || !isSnippetAgent(agent)) {
    return fail(
      `usage: turno mcp config --agent <${SNIPPET_AGENTS.join("|")}> [--profile <p>]\n(Claude Code, Codex, Copilot and Cursor profiles get their entries from turno mcp sync)`,
    );
  }
  const cfg = loadConfig(io.env);
  const profile = str(p, "profile") ?? cfg.default ?? "default";
  const manifest = loadManifest(io.env);
  const servers = Object.entries(manifest.servers)
    .filter(([, def]) => servesProfile(def, profile) && !(def.kind === "remote" && !def.proxy))
    .map(([name]) => name);
  if (!servers.length) return fail(`no gateway servers for profile ${profile} in mcp.toml`);
  const { ensureToken, mcpdPort } = await import("../../mcpd/state.js");
  const { profileTokenFile, writeProfileTokenFile } = await import("../../mcpd/tokens.js");
  // The snippet reads the profile's own token from a private file; it is never printed.
  if (isValidProfileName(profile)) writeProfileTokenFile(profile, ensureToken(io.env), io.env);
  const s = gatewaySnippet(
    agent,
    servers,
    mcpdPort(io.env),
    profile,
    tildify(profileTokenFile(profile, io.env), io.env),
  );
  if (bool(p, "json")) {
    emit(io, p, CONFIG_JSON, { agent, profile, servers, file: s.file, notes: s.notes, text: s.text });
    return 0;
  }
  io.out(paint(io, `# ${s.file}`, "2"));
  for (const n of s.notes) io.out(paint(io, `# ${n}`, "2"));
  io.out(colors(io) && s.file.includes(".json") ? highlightJson(s.text.trimEnd()) : s.text.trimEnd());
  return 0;
}

// import -------------------------------------------------------------------------------------

/** The bin npx would run: the only one, else the one named after the package. */
export function pickBin(pkg: string, bin: string | Record<string, string>): string | undefined {
  const base = pkg.replace(/^@[^/]+\//, "");
  if (typeof bin === "string") return base;
  const names = Object.keys(bin);
  if (names.length === 1) return names[0];
  return names.find((n) => n === base) ?? names.find((n) => n.includes("mcp"));
}

function npm(io: Io, args: string[], timeout: number): Promise<{ stdout: string }> {
  return run("npm", args, { timeout, env: io.env });
}

export async function binOf(io: Io, pkg: string): Promise<string | undefined> {
  try {
    const { stdout } = await npm(io, ["view", pkg, "bin", "--json"], 20_000);
    const bin = JSON.parse(stdout || "null") as string | Record<string, string> | null;
    if (!bin) return undefined;
    return pickBin(pkg, bin);
  } catch {
    return undefined;
  }
}

const IMPORT_FLAGS: FlagSpec = {
  write: { type: "boolean" },
  "move-secrets": { type: "boolean" },
  ...FORCE,
  ...DRY_RUN,
};

async function importCmd(args: string[], io: Io): Promise<number> {
  const file = parseFlags(args, IMPORT_FILE_FLAGS, 1).positionals[0];
  if (file !== undefined) return (await import("./mcp-share.js")).importFile(file, args, io);
  const flags = parseFlags(args, IMPORT_FLAGS, 0);
  const write = bool(flags, "write");
  const moveSecrets = bool(flags, "move-secrets");
  if (write && bool(flags, "dry-run"))
    fail("--dry-run and --write do not go together (without --write it is a preview)");
  const { collectSources, foundSummary, importServers, mergeSources } = await import("../../mcpd/importer.js");
  const p = paths(io.env);
  const config = loadConfig(io.env);
  const profiles = listProfiles(config, io.env).map((name) => ({ name, agent: agentOf(name, config) }));
  const { sources, problems } = collectSources(io.env, process.cwd(), profiles);
  for (const pr of problems) io.err(`${paint(io, "warning", "33")}: ${pr}`);
  const merged = mergeSources(sources);
  const names = Object.keys(merged.servers);
  if (!names.length) {
    io.out(
      "No MCP servers found in Claude Code (~/.claude.json, .mcp.json), Codex, Cursor or Copilot CLI configs, or in turno profile folders.",
    );
    io.out("Nothing written. Add one with: turno mcp add <name> -- <command> [args...] (turno mcp add --help)");
    return write ? 1 : 0;
  }
  io.err(foundSummary(names, merged.from));
  // A preview stays offline; only --write asks npm for the command names of npx servers.
  const report = await importServers(
    merged.servers,
    write ? { moveSecrets, binOf: (pkg) => binOf(io, pkg) } : { moveSecrets },
  );
  parseManifest(report.toml); // never write something we cannot read back
  for (const n of [...merged.notes, ...report.notes]) io.err(`  ${n}`);
  if (report.literalSecrets.length) {
    io.err(
      `  ${paint(io, "warning", "33")}: literal secrets kept (${report.literalSecrets.join(", ")}); add --move-secrets to store them in the Keychain`,
    );
  }
  const exists = existsSync(p.mcpFile);
  if (!write) {
    for (const s of report.secrets) io.err(`  would move ${s.where} to keychain:${s.service}`);
    io.out(colors(io) ? highlightToml(report.preview.trimEnd()) : report.preview.trimEnd());
    const again = [
      "turno mcp import --write",
      moveSecrets || report.literalSecrets.length ? "--move-secrets" : "",
      exists ? "--force" : "",
    ]
      .filter(Boolean)
      .join(" ");
    io.err(`Nothing written. Write it with: ${again}`);
    return 0;
  }
  if (exists && !bool(flags, "force"))
    return fail(`${tildify(p.mcpFile, io.env)} exists; use --force (it is backed up)`);
  const { storeKeychainSecret } = await import("../../core/secrets.js");
  for (const s of report.secrets) {
    if (s.value.includes("${")) continue; // never store a placeholder
    await storeKeychainSecret(s.service, s.value, io.env);
    io.err(`  moved ${s.where} to keychain:${s.service}`);
  }
  const journal = new Journal(io.env, "mcp import --write");
  journal.write(p.mcpFile, report.toml, 0o600);
  io.out(`wrote ${tildify(p.mcpFile, io.env)} with ${plural(names.length, "server")}`);
  io.out(journal.hint()!);
  return 0;
}

// install ------------------------------------------------------------------------------------

/** `@scope/pkg@^1.2` -> name `@scope/pkg`, range `^1.2`; a bare name has an empty range. */
export function splitSpec(spec: string): { name: string; range: string } {
  const at = spec.lastIndexOf("@");
  return at > 0 ? { name: spec.slice(0, at), range: spec.slice(at + 1) } : { name: spec, range: "" };
}

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Replace the `package` value of `[server.<name>]` in mcp.toml text, keeping everything else.
 * Undefined when the line is not where we expect it (inline tables and the like).
 */
export function pinPackage(text: string, server: string, spec: string): string | undefined {
  const lines = text.split("\n");
  const header = /^\s*\[\s*server\.("(?:[^"\\]|\\.)*"|[A-Za-z0-9_.-]+?)\s*\]\s*(#.*)?$/;
  let inside = false;
  for (let i = 0; i < lines.length; i++) {
    const h = header.exec(lines[i]!);
    if (h) {
      const name = h[1]!.startsWith('"') ? (JSON.parse(h[1]!) as string) : h[1]!;
      inside = name === server;
      continue;
    }
    if (/^\s*\[/.test(lines[i]!)) {
      inside = false;
      continue;
    }
    if (!inside) continue;
    const m = /^(\s*package\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*')(.*)$/.exec(lines[i]!);
    if (!m) continue;
    lines[i] = `${m[1]}${JSON.stringify(spec)}${m[3]}`;
    const next = lines.join("\n");
    try {
      const s = parseManifest(next).servers[server];
      return s?.kind === "stdio" && s.package === spec ? next : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function exactVersion(io: Io, spec: string): Promise<string> {
  const { name, range } = splitSpec(spec);
  if (EXACT.test(range)) return range;
  const { stdout } = await npm(io, ["view", `${name}@${range || "latest"}`, "version", "--json"], 30_000);
  const v = JSON.parse(stdout || "null") as string | string[] | null;
  const version = Array.isArray(v) ? v[v.length - 1] : v;
  if (!version || !EXACT.test(version)) throw new Error(`npm found no version of ${spec}`);
  return version;
}

const INSTALL_FLAGS: FlagSpec = { ...DRY_RUN, "allow-scripts": { type: "boolean" } };

async function install(args: string[], io: Io): Promise<number> {
  const flags = parseFlags(args, INSTALL_FLAGS);
  const dryRun = bool(flags, "dry-run");
  const allowScripts = bool(flags, "allow-scripts");
  const only = flags.positionals;
  const m = loadManifest(io.env);
  for (const n of only) if (!m.servers[n]) fail(`unknown server '${n}' (turno mcp list shows them)`);
  const p = paths(io.env);
  const wanted = Object.values(m.servers).filter(
    (s): s is StdioServer => s.kind === "stdio" && Boolean(s.package) && (!only.length || only.includes(s.name)),
  );
  if (!wanted.length) {
    io.out("nothing to install (no server declares a package)");
    return 0;
  }
  let text = existsSync(p.mcpFile) ? readFileSync(p.mcpFile, "utf8") : "";
  const pins: string[] = [];
  let failed = 0;
  for (const s of wanted) {
    const { name } = splitSpec(s.package!);
    let version: string;
    try {
      version = await exactVersion(io, s.package!);
    } catch (err) {
      failed++;
      io.err(`${s.name}: cannot resolve ${s.package}: ${(err as Error).message.split("\n")[0]}`);
      continue;
    }
    const pinned = `${name}@${version}`;
    const dir = join(p.serversDir, s.name);
    const lock = join(dir, "package-lock.json");
    let deps: Record<string, string> = {};
    try {
      deps =
        (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> })
          .dependencies ?? {};
    } catch {
      /* first install */
    }
    // Same version and a lockfile: reinstall exactly what was installed before.
    const fromLock = existsSync(lock) && deps[name] === version;
    if (dryRun) {
      io.out(
        `would install ${pinned} for ${s.name}${fromLock ? " from its lockfile" : ""}${allowScripts ? "" : " without install scripts"}`,
      );
      if (pinned !== s.package) io.out(`would pin package = "${pinned}" in ${tildify(p.mcpFile, io.env)}`);
      continue;
    }
    // Private like the rest of turno's data: a server folder holds code mcpd runs.
    ensurePrivateDir(dir, io.env);
    for (const d of [p.serversDir, dir])
      if ((statSync(d).mode & 0o777) !== PRIVATE_DIR_MODE) chmodSync(d, PRIVATE_DIR_MODE);
    if (!existsSync(join(dir, "package.json")))
      writeFileSync(join(dir, "package.json"), `{ "private": true }\n`, { mode: PRIVATE_FILE_MODE });
    const common = ["--no-audit", "--no-fund", "--prefix", dir, ...(allowScripts ? [] : ["--ignore-scripts"])];
    const npmArgs = fromLock
      ? ["ci", ...common]
      : ["install", "--save-exact", "--package-lock=true", ...common, pinned];
    io.out(`installing ${pinned} for ${s.name}${fromLock ? " from its lockfile" : ""}...`);
    try {
      await npm(io, npmArgs, 300_000);
      const bin = join(dir, "node_modules", ".bin", s.command);
      io.out(
        existsSync(bin)
          ? `  ok: ${tildify(bin, io.env)}`
          : `  ${paint(io, "warning", "33")}: installed but no bin named ${s.command}`,
      );
    } catch (err) {
      failed++;
      io.err(`  failed: ${(err as Error).message.split("\n")[0]}`);
      if (!allowScripts) io.err("  if the package needs its install scripts, retry with --allow-scripts");
      continue;
    }
    if (pinned === s.package) continue;
    const next = pinPackage(text, s.name, pinned);
    if (next === undefined) {
      io.err(`  ${paint(io, "warning", "33")}: could not pin ${s.name} in mcp.toml; set package = "${pinned}" by hand`);
      continue;
    }
    text = next;
    pins.push(`${s.name} to ${pinned}`);
  }
  if (pins.length) {
    const journal = new Journal(io.env, "mcp install");
    journal.write(p.mcpFile, text);
    io.out(`pinned ${pins.join(", ")} in ${tildify(p.mcpFile, io.env)}`);
    io.out(journal.hint()!);
  }
  return failed ? 1 : 0;
}

// refresh ------------------------------------------------------------------------------------

const REFRESH_FLAGS: FlagSpec = { ...DRY_RUN };

/**
 * Ask mcpd to forget and relearn one server's descriptions (POST /refresh/<server>). A 200 can
 * still carry per-instance failures (`errors`: `<server>@<variant>` to message): they come back
 * as `failed`.
 */
async function refreshInDaemon(
  env: NodeJS.ProcessEnv,
  server: string,
): Promise<"unsupported" | "down" | { failed: Record<string, string> } | string> {
  const r = await mcpdRequest(env, "POST", `/refresh/${encodeURIComponent(server)}`, 15_000);
  if (r === "down") return "down";
  if (r.status >= 200 && r.status < 300) {
    const errors = typeof r.body === "object" && r.body ? (r.body as { errors?: unknown }).errors : undefined;
    const failed: Record<string, string> = {};
    if (errors && typeof errors === "object") for (const [k, v] of Object.entries(errors)) failed[k] = String(v);
    return { failed };
  }
  if (r.status === 404) return "unsupported";
  const msg =
    typeof r.body === "object" && r.body && "error" in r.body
      ? String((r.body as { error: unknown }).error)
      : `HTTP ${r.status}`;
  return msg;
}

async function refresh(args: string[], io: Io): Promise<number> {
  const flags = parseFlags(args, REFRESH_FLAGS);
  const dryRun = bool(flags, "dry-run");
  const only = flags.positionals;
  const dir = paths(io.env).mcpdCacheDir;
  const cached = existsSync(dir) ? readdirSync(dir) : [];
  const manifest = loadManifest(io.env);
  for (const n of only) {
    if (!manifest.servers[n] && !cached.some((f) => f.startsWith(`${n}@`)))
      fail(`unknown server '${n}' (turno mcp list shows them)`);
  }
  const files = cached.filter((f) => !only.length || only.some((a) => f.startsWith(`${a}@`)));
  const servers = only.length ? only : Object.keys(manifest.servers).sort();
  if (dryRun) {
    io.out(
      `would forget ${plural(files.length, "cached description")}${servers.length ? ` and ask mcpd to relearn ${servers.join(", ")}` : ""}`,
    );
    return 0;
  }
  for (const f of files) rmSync(join(dir, f), { force: true });
  io.out(`forgot ${plural(files.length, "cached description")}`);
  if (!servers.length) return 0;
  let fallback = false;
  let failed = 0;
  const done: string[] = [];
  for (const s of servers) {
    const r = await refreshInDaemon(io.env, s);
    if (r === "down") {
      io.out("mcpd is not running; it learns them again when it starts");
      return 0;
    }
    if (r === "unsupported") {
      fallback = true;
      break;
    }
    if (typeof r === "string") {
      failed++;
      io.err(`${s}: mcpd could not refresh it: ${r}`);
      continue;
    }
    const errors = Object.entries(r.failed);
    for (const [instance, message] of errors)
      io.err(`${instance}: mcpd could not refresh it: ${message.split("\n")[0]}`);
    if (errors.length) failed++;
    else done.push(s);
  }
  if (fallback) io.out("restart mcpd so it relearns them: turno mcp daemon restart");
  else if (done.length) io.out(`mcpd refreshed ${done.join(", ")}`);
  return failed ? 1 : 0;
}

// doctor -------------------------------------------------------------------------------------

export interface Bypass {
  /** Plugin stdio servers that start in every session. */
  plugins: { plugin: string; name: string; command: string; toolPrefix: string }[];
  /** Stdio servers configured directly in the hub config, and whether mcp.toml has them. */
  direct: { name: string; inManifest: boolean }[];
}

/** Local servers that do not go through mcpd. */
export async function bypassingServers(env: NodeJS.ProcessEnv): Promise<Bypass> {
  const { pluginServers } = await import("../../mcpd/importer.js");
  const p = paths(env);
  const manifest = loadManifest(env);
  const plugins = pluginServers(p.hub)
    .filter((s) => s.transport === "stdio")
    .map((s) => ({ plugin: s.plugin, name: s.name, command: String(s.command), toolPrefix: s.toolPrefix }));
  // No hub config, or one of another shape: no direct servers.
  const hub = readJsonFile(p.hubConfig);
  const servers = isObject(hub) && isObject(hub.mcpServers) ? hub.mcpServers : {};
  const direct = Object.entries(servers)
    .filter(([, e]) => isObject(e) && typeof e.command === "string")
    .map(([name]) => ({ name, inManifest: Boolean(manifest.servers[name]) }));
  return { plugins, direct };
}

const DOCTOR_FLAGS: FlagSpec = { ...JSON_FLAG };

async function doctor(args: string[], io: Io): Promise<number> {
  const flags = parseFlags(args, DOCTOR_FLAGS, 0);
  const found = await bypassingServers(io.env);
  const { plugins, direct } = found;
  const logins = await oauthLogins(io.env);
  const missing = logins.filter((l) => l.state === "not logged in" || l.state === "login required");
  const code = plugins.length + direct.length + missing.length ? 1 : 0;
  if (bool(flags, "json")) {
    emit(io, flags, DOCTOR_JSON, { ok: code === 0, ...found, ...(logins.length ? { logins: missing } : {}) });
    return code;
  }
  if (missing.length) {
    io.out(paint(io, "Remote OAuth servers that need a login:", "1"));
    for (const l of missing)
      io.out(`  ${l.server}${l.variant === "default" ? "" : `@${l.variant}`}: ${describeLogin(l)}`);
  }
  if (plugins.length) {
    io.out(paint(io, "Plugin servers that start in every session (they bypass mcpd):", "1"));
    for (const s of plugins) io.out(`  ${s.plugin}/${s.name}: ${s.command}  (tools ${s.toolPrefix}*)`);
    io.out("  Disable the plugin, or keep it if you need it everywhere. To keep its tools through mcpd,");
    io.out(`  declare [server.plugin_<plugin>_<name>] in mcp.toml so tool names stay the same.`);
  }
  if (direct.length) {
    io.out(paint(io, "Stdio servers still configured directly in plain claude (~/.claude.json):", "1"));
    for (const d of direct)
      io.out(
        `  ${d.name}${d.inManifest ? ": in mcp.toml, run turno mcp sync" : ": not in mcp.toml, run turno mcp import"}`,
      );
  }
  if (!code)
    io.out(`Every local server goes through mcpd${logins.length ? " and every OAuth server is logged in" : ""}.`);
  return code;
}

// command ------------------------------------------------------------------------------------

const SUBS: Record<string, Sub> = {
  list: {
    synopsis: "[--json]",
    summary: "servers in mcp.toml and where they run",
    flags: flagsOf(LIST_FLAGS),
    json: LIST_JSON,
    run: list,
  },
  add: {
    synopsis: ADD_SYNOPSIS,
    summary: "add one server to mcp.toml, then sync",
    flags: flagsOf(ADD_FLAGS),
    details: ADD_DETAILS,
    run: async (rest, io) => (await import("./mcp-add.js")).add(rest, io),
  },
  sync: {
    synopsis: "[profile...] [--dry-run] [--force]",
    summary: "write gateway entries into every profile config",
    args: ["profile"],
    flags: flagsOf(SYNC_FLAGS),
    run: sync,
  },
  config: {
    synopsis: "--agent <a> [--profile <p>] [--json]",
    summary: "print gateway entries for other agents",
    flags: flagsOf(CONFIG_FLAGS),
    json: CONFIG_JSON,
    run: config,
  },
  import: {
    synopsis: "[file] [--write] [--move-secrets] [--force]",
    summary: "draft mcp.toml from your agent configs, or merge a file",
    flags: flagsOf(IMPORT_FLAGS),
    details:
      'Without a file it drafts mcp.toml from every agent config on this machine (a\npreview until --write; --force replaces an existing mcp.toml). With a file it\nmerges that file\'s servers into mcp.toml: an export (turno mcp export), a JSON\nfile with mcpServers, or a Codex config.toml. Servers already in mcp.toml are\nkept unless --force replaces them. With --write, remote servers that answer\nwith an OAuth challenge get auth = "oauth".',
    run: importCmd,
  },
  export: {
    synopsis: "[--profile <p>] [--json]",
    summary: "print mcp.toml without secret values, for another machine",
    flags: flagsOf(EXPORT_FLAGS),
    json: EXPORT_JSON,
    details:
      "Prints mcp.toml with each secret named, never its value: keychain: and env:\nreferences stay, literal secrets become keychain:turno/<server>/<key>\nreferences, and the top of the file lists the turno secret set commands the\nother machine needs. A secret inside args or a URL is replaced by <secret>.\n--profile keeps only the servers that profile gets, and only its own variant.",
    run: async (rest, io) => (await import("./mcp-share.js")).exportCmd(rest, io),
  },
  install: {
    synopsis: "[server...] [--dry-run] [--allow-scripts]",
    summary: "install packages at exact versions",
    args: ["server"],
    flags: flagsOf(INSTALL_FLAGS),
    run: install,
  },
  refresh: {
    synopsis: "[server...] [--dry-run]",
    summary: "make mcpd relearn tool lists",
    args: ["server"],
    flags: flagsOf(REFRESH_FLAGS),
    run: refresh,
  },
  doctor: {
    synopsis: "[--json]",
    summary: "find servers that bypass the gateway",
    flags: flagsOf(DOCTOR_FLAGS),
    json: DOCTOR_JSON,
    run: doctor,
  },
  login: {
    synopsis: "<server> [--profile <p>] [--scope <s>] [--no-browser] [--port <n>] [--dry-run] [--json]",
    summary: "log mcpd in to a remote OAuth server, once per variant",
    args: ["server"],
    flags: flagsOf(LOGIN_FLAGS),
    json: LOGIN_JSON,
    details:
      'For servers declared with auth = "oauth" in mcp.toml. mcpd keeps the tokens in the secret store\n(Keychain or Secret Service) and refreshes them; agents reach the server through mcpd.\n--profile logs in the variant of that profile ([server.<name>.variant.<profile>]); without one,\nthe login serves every profile that has no variant of its own.\n\nThe browser comes back to http://127.0.0.1:<port>/callback on this machine. On a machine\nwithout a browser, --no-browser prints the link: open it anywhere, and when that browser ends on\na page that cannot load, paste that page\'s address into the waiting turno (a pipe works too;\nwhen the browser opens here, stdin is not read).\n--port <n> fixes the port (1024 to 65535) so it can be forwarded beforehand, for example with\nssh -L <n>:127.0.0.1:<n>; the redirect URI is then http://127.0.0.1:<n>/callback. Dynamic\nregistration registers that URI for you; a client registered by hand (client_id) or a client\nmetadata document (client_metadata_url) must list it.',
    run: async (rest, io) => (await import("./mcp-oauth.js")).login(rest, io),
  },
  logout: {
    synopsis: "<server> [--profile <p> | --all] [--no-revoke] [--dry-run]",
    summary: "forget an OAuth login and revoke its tokens",
    args: ["server"],
    flags: flagsOf(LOGOUT_FLAGS),
    details:
      "Asks a running mcpd first: it lets a refresh in flight finish, stops using the login and,\nunless --no-revoke, revokes tokens it holds that the secret store does not have. Logout then\nrevokes the stored token at the authorization server (unless --no-revoke) and removes\nturno/oauth/<server>@<variant> from the secret store. --all logs out every variant.\n\nWhen mcpd cannot be told, the login is still removed, and logout says why: mcpd is not running\n(it reads the secret store when it starts), did not answer within 15 s, could not be reached,\nor the process on its port did not prove it is your mcpd. In the last three cases a running\nmcpd stops using the old token within a minute (now: turno mcp daemon restart).",
    run: async (rest, io) => (await import("./mcp-oauth.js")).logout(rest, io),
  },
  log: {
    synopsis: "[-f] [-n N] [--server S] [--profile P] [--json]",
    summary: "tool calls mcpd relayed (no arguments or results)",
    flags: flagsOf(LOG_FLAGS),
    json: LOG_JSON,
    details:
      "One line per tool call: time, outcome, duration, server, tool, profile, agent and sizes.\n-f keeps printing new calls; --json prints one JSON record per line.\nTurn the log off with call_log = false under [mcpd] in config.toml.",
    run: async (rest, io) => (await import("./mcp-observe.js")).log(rest, io),
  },
  top: {
    synopsis: "[--once | --watch] [--json]",
    summary: "memory, sessions and calls of each running server",
    flags: flagsOf(TOP_FLAGS),
    json: TOP_JSON,
    details:
      "Refreshes every 2 seconds in a terminal (Ctrl-C quits); prints one snapshot otherwise.\n--watch keeps refreshing anywhere; with --json it prints one snapshot per line (NDJSON).\nExits 5 when mcpd is not running.",
    run: async (rest, io) => (await import("./mcp-observe.js")).top(rest, io),
  },
  savings: {
    synopsis: "[--json]",
    summary: "memory mcpd saves compared with no gateway",
    flags: flagsOf(SAVINGS_FLAGS),
    json: SAVINGS_JSON,
    details:
      "Compares mcpd plus its servers now with an estimate where each live agent session\nstarts its own copy of every stdio server its profile uses.",
    run: async (rest, io) => (await import("./mcp-observe.js")).savings(rest, io),
  },
  call: {
    synopsis: "<server> [tool] [--args JSON] [--arg k=v ...] [--profile <p>] [--json]",
    summary: "call one tool through mcpd, as a profile's session would",
    args: ["server", "any"],
    flags: flagsOf(CALL_FLAGS),
    json: CALL_JSON,
    details:
      "For debugging a server without opening an agent. The call goes through mcpd\nwith the token of --profile (default: the profile this folder resolves to,\nelse the system one) and this folder, so tool filters and [[projects]] server\nsets apply as they would to an agent here. --args takes a JSON object;\n--arg key=value adds a string and --arg key:=json any JSON value. Without a\ntool it lists the server's tools. Exits 1 when the tool returns isError, 5\nwhen mcpd is not running.",
    run: async (rest, io) => (await import("./mcp-call.js")).call(rest, io),
  },
  daemon: {
    synopsis: "<start|stop|restart|status|logs>",
    summary: "the gateway daemon (same as turno mcpd)",
    args: ["any"],
    ownHelp: true,
    run: async (rest, io) => (await import("./mcpd.js")).command.run(rest, io),
  },
  // Run by agent configs (headersHelper, http_headers_helper) and launchers; not in the help.
  headers: {
    synopsis: "<profile> [--port <n>] [--token]",
    summary: "print a profile's gateway headers once mcpd proves it holds the port",
    hidden: true,
    args: ["profile"],
    flags: ["--port", "--token"],
    details:
      "Checks that the process on the gateway port runs as your user and answers mcpd's hello,\nthen prints the profile's gateway headers as JSON (--token: only the token). Otherwise it\nprints nothing, says why on stderr and exits 5. turno mcp sync points Claude Code\n(headersHelper) and Codex (http_headers_helper) at it; the launchers of Copilot CLI and\nCursor CLI run it before they export TURNO_MCPD_TOKEN.",
    run: async (rest, io) => (await import("./mcp-headers.js")).headers(rest, io),
  },
  token: {
    synopsis: "rotate [--dry-run]",
    summary: "replace the gateway token, then run turno mcp sync",
    args: ["any"],
    flags: ["--dry-run"],
    ownHelp: true,
    run: async (rest, io) => (await import("./mcpd.js")).tokenCommand.run(rest, io),
  },
};

export const command = group("mcp", "MCP servers behind the lazy gateway, and the gateway daemon itself", SUBS, {
  fallback: "list",
  footer: `config prints entries for ${SNIPPET_AGENTS.join(", ")}.
import reads ~/.claude.json, .mcp.json, ~/.codex, ~/.cursor and ~/.copilot,
or one file. It only previews, with secrets hidden, until --write.
Docs: docs/mcp.md in the turno repository.`,
  examples: [
    "turno mcp list --json=name,kind",
    "turno mcp add github --env GITHUB_TOKEN=keychain:github-token -- github-mcp-server stdio",
    "turno mcp add linear --url https://mcp.linear.app/mcp --oauth --profile work",
    "turno mcp add fs --scope project --dry-run -- mcp-server-filesystem .",
    "turno mcp import --write --move-secrets",
    "turno mcp import servers.toml --write",
    "turno mcp export --profile work > servers.toml",
    "turno mcp install",
    "turno mcp sync",
    "turno mcp config --agent opencode",
    "turno mcp refresh github",
    "turno mcp doctor",
    "turno mcp login linear --profile work",
    "turno mcp login linear --no-browser --port 33418  # on a machine without a browser",
    "turno mcp logout linear --all",
    "turno mcp log -f --server github",
    "turno mcp top --watch --json  # one JSON line every 2 s",
    "turno mcp savings",
    "turno mcp call github",
    "turno mcp call github search_issues --arg query=bug --arg limit:=5",
    'turno mcp call fs read_file --args \'{"path": "README.md"}\' --profile work --json',
    "turno mcp daemon status",
    "turno mcp token rotate",
  ],
});
import { isObject, readJsonFile } from "../../core/fsutil.js";
