import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type Stats, chmodSync, existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { verifyAudit } from "../accounts/audit.js";
import { SCAN_ORDER, adapter, mcpFileFor } from "../agents/index.js";
import { type Config, loadConfig } from "../core/config.js";
import { loadManifest } from "../core/manifest.js";
import { paths, privateRoots, tildify } from "../core/paths.js";
import { agentOf, listProfiles } from "../core/profiles.js";
import { type SecretStore, describeSecretStore, secretStore } from "../core/secrets.js";
import { profileTokenFile, tokenProfile } from "../mcpd/tokens.js";
import { HEADERS_SHIM } from "./launchers.js";
import type { Check } from "./commands/doctor.js";
import type { Io } from "./io.js";
import { isObject } from "../core/fsutil.js";

/**
 * `turno doctor --security`: who can read turno's files, who holds the mcpd port,
 * literal secrets left in configs and backups, MCP servers that run whatever version is newest,
 * the age of the gateway token, and the audit log's hash chain. Every check only reads, except
 * the permissions fix, which narrows modes under turno's own folders.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** A gateway token older than this gets a rotation hint. */
export const TOKEN_MAX_AGE_DAYS = 90;
/** Paths listed in one finding before "and N more". */
const SHOWN = 5;
/** Entries walked under turno's folders before giving up (a runaway tree is a finding of its own). */
const WALK_LIMIT = 20_000;

type Finding = Omit<Check, "area">;
const check = (c: Finding): Check => ({ area: "security", ...c });

function listPaths(files: string[], env: NodeJS.ProcessEnv): string {
  const shown = files.slice(0, SHOWN).map((f) => tildify(f, env));
  return `${shown.join(", ")}${files.length > SHOWN ? ` and ${files.length - SHOWN} more` : ""}`;
}

// ---- secret store

/** The store, or the reason `TURNO_SECRET_STORE` names none turno can use. */
function storeOrProblem(env: NodeJS.ProcessEnv): { store?: SecretStore; problem?: string } {
  try {
    const store = secretStore(env);
    return store ? { store } : {};
  } catch (err) {
    return { problem: (err as Error).message };
  }
}

function secretStoreCheck(env: NodeJS.ProcessEnv): Check {
  const { store, problem } = storeOrProblem(env);
  if (problem)
    return check({
      level: "fail",
      text: "secret store: TURNO_SECRET_STORE names no store turno can use, so keychain: references cannot resolve",
      manual: `${problem}; set TURNO_SECRET_STORE to system, or to command: and the absolute path of an executable secret helper`,
    });
  if (store) return check({ level: "ok", text: `secret store: ${describeSecretStore(store)}` });
  let usesKeychain = false;
  try {
    usesKeychain = existsSync(paths(env).mcpFile) && readFileSync(paths(env).mcpFile, "utf8").includes("keychain:");
  } catch {
    /* unreadable: reported elsewhere */
  }
  return check({
    level: usesKeychain ? "fail" : "info",
    text: `secret store: none found (no security or secret-tool on PATH)${usesKeychain ? "; mcp.toml has keychain: references that cannot resolve" : ""}`,
    manual: usesKeychain
      ? "install secret-tool (libsecret), or write env:NAME in place of each keychain: reference in mcp.toml"
      : "use env:NAME references in mcp.toml",
  });
}

/** Why `TURNO_SECRET_STORE` names no store turno can use, or undefined when it names one or is unset. */
export function secretStoreProblem(env: NodeJS.ProcessEnv): string | undefined {
  return storeOrProblem(env).problem;
}

/** "macOS Keychain (security)" or "Secret Service (secret-tool)", or "none", for doctor and status. */
export function secretStoreLabel(env: NodeJS.ProcessEnv): string {
  const { store, problem } = storeOrProblem(env);
  if (problem) return "none (TURNO_SECRET_STORE names no store turno can use)";
  if (!store) return "none";
  return describeSecretStore(store);
}

// ---- permissions

export interface PermissionFinding {
  path: string;
  mode: number;
  dir: boolean;
  uid: number;
}

/** Subtrees whose contents other programs own (npm installs, Chrome profiles): only their folder is checked. */
function opaqueDirs(env: NodeJS.ProcessEnv): Set<string> {
  const p = paths(env);
  return new Set([p.serversDir, p.chromeProfilesDir, p.browserDir]);
}

/**
 * Folders and files under turno's config, state and data roots that group or others can read or
 * write, or that belong to another user. Symbolic links are not followed.
 */
export function scanPermissions(env: NodeJS.ProcessEnv): {
  wide: PermissionFinding[];
  foreign: PermissionFinding[];
  truncated: boolean;
} {
  const uid = process.getuid?.();
  const opaque = opaqueDirs(env);
  const wide: PermissionFinding[] = [];
  const foreign: PermissionFinding[] = [];
  let seen = 0;
  const visit = (path: string): boolean => {
    if (++seen > WALK_LIMIT) return false;
    let st;
    try {
      st = lstatSync(path);
    } catch {
      return true;
    }
    if (st.isSymbolicLink()) return true;
    const f: PermissionFinding = { path, mode: st.mode & 0o777, dir: st.isDirectory(), uid: st.uid };
    if (uid !== undefined && st.uid !== uid) foreign.push(f);
    else if (f.mode & 0o077) wide.push(f);
    if (!f.dir || opaque.has(path) || basename(path) === "node_modules") return true;
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      return true;
    }
    for (const name of names) if (!visit(join(path, name))) return false;
    return true;
  };
  let truncated = false;
  for (const root of new Set(privateRoots(env))) {
    if (!existsSync(root)) continue;
    if (!visit(root)) {
      truncated = true;
      break;
    }
  }
  return { wide, foreign, truncated };
}

/** Remove group and other bits from every finding this user owns. Returns how many changed. */
export function narrowPermissions(findings: PermissionFinding[]): number {
  let n = 0;
  for (const f of findings) {
    try {
      chmodSync(f.path, f.mode & 0o700);
      n++;
    } catch {
      /* gone or not ours: the next doctor run shows it again */
    }
  }
  return n;
}

function permissionChecks(env: NodeJS.ProcessEnv): Check[] {
  const { wide, foreign, truncated } = scanPermissions(env);
  const out: Check[] = [];
  const roots = privateRoots(env).filter((r) => existsSync(r));
  if (!roots.length) return [check({ level: "info", text: "permissions: turno has no folders yet" })];
  if (!wide.length && !foreign.length)
    out.push(
      check({
        level: "ok",
        text: `permissions: only you can read turno's folders (${roots.map((r) => tildify(r, env)).join(", ")})`,
      }),
    );
  if (wide.length) {
    const writable = wide.filter((f) => f.mode & 0o022);
    out.push(
      check({
        level: writable.length ? "fail" : "warn",
        text: `permissions: ${wide.length} item${wide.length === 1 ? "" : "s"} under turno's folders ${writable.length ? "can be changed" : "can be read"} by other users: ${listPaths(
          (writable.length ? writable : wide).map((f) => f.path),
          env,
        )}`,
        fix: {
          label: "turno doctor --security --fix",
          run: (io) => {
            const n = narrowPermissions(scanPermissions(io.env).wide);
            io.out(`narrowed ${n} item${n === 1 ? "" : "s"} to owner only`);
          },
        },
      }),
    );
  }
  if (foreign.length) {
    out.push(
      check({
        level: "warn",
        text: `permissions: ${foreign.length} item${foreign.length === 1 ? "" : "s"} under turno's folders belong to another user (a sudo run?): ${listPaths(
          foreign.map((f) => f.path),
          env,
        )}`,
        manual: `give them back to your user: sudo chown -R "$(id -un)" <path> for each one listed`,
      }),
    );
  }
  if (truncated)
    out.push(
      check({ level: "info", text: `permissions: stopped after ${WALK_LIMIT} entries; the rest was not checked` }),
    );
  return out;
}

/** TURNO_BIN or turno-mcp-headers, when someone other than you can write it. */
export interface BinFinding {
  path: string;
  mode: number;
  /** Only a group that is yours alone can write it (a Linux user private group). */
  privateGroupOnly: boolean;
  /** turno may narrow it: yours, not a link, and TURNO_BIN's default place or under your home. */
  fixable: boolean;
}

/** A group's name and listed members, from the system's group database. */
export interface GroupEntry {
  name: string;
  members: string[];
}

/** How binWritable learns about groups and users; tests replace it. */
export interface GroupLookup {
  platform: NodeJS.Platform;
  user: string;
  group(gid: number): GroupEntry | undefined;
  /** The users whose primary group is `gid`, or undefined when the user database cannot be read. */
  primaryUsers(gid: number): string[] | undefined;
}

/** `name:password:gid:members` lines, as getent and /etc/group print them. */
function groupLine(text: string, gid: number): GroupEntry | undefined {
  for (const line of text.split("\n")) {
    const [name, , id, members] = line.split(":");
    if (name && id === String(gid)) return { name, members: (members ?? "").split(",").filter(Boolean) };
  }
  return undefined;
}

const systemGroups: Omit<GroupLookup, "platform" | "user"> = {
  group(gid) {
    try {
      return groupLine(execFileSync("getent", ["group", String(gid)], { encoding: "utf8", timeout: 2000 }), gid);
    } catch {
      try {
        return groupLine(readFileSync("/etc/group", "utf8"), gid);
      } catch {
        return undefined;
      }
    }
  },
  primaryUsers(gid) {
    try {
      return readFileSync("/etc/passwd", "utf8")
        .split("\n")
        .map((line) => line.split(":"))
        .filter((f) => f[3] === String(gid))
        .map((f) => f[0]!);
    } catch {
      return undefined;
    }
  },
};

function currentUser(): string {
  try {
    return userInfo().username;
  } catch {
    return ""; // no entry in the user database: no group counts as private
  }
}

/**
 * Whether only you are in group `gid`: a Linux user private group (named after you, with no
 * other member and no other user's primary group). Never on macOS, where every local user's
 * primary group is staff. Anything the system cannot tell counts as shared.
 */
export function isPrivateGroup(gid: number, lookup: GroupLookup): boolean {
  if (lookup.platform !== "linux") return false;
  const g = lookup.group(gid);
  const primary = lookup.primaryUsers(gid);
  if (!g || !primary || !lookup.user) return false;
  return g.name === lookup.user && [...g.members, ...primary].every((u) => u === lookup.user);
}

/**
 * TURNO_BIN and the turno-mcp-headers script in it: agent configs run the script for their
 * gateway headers and the launchers start every session, so another user who can change either
 * one can run code as you. Outside turno's private folders, so scanPermissions does not see them;
 * the folder and scripts are meant to stay readable (0755), only write access is a finding.
 */
export function binWritable(env: NodeJS.ProcessEnv, groups?: GroupLookup): BinFinding[] {
  const p = paths(env);
  const uid = process.getuid?.();
  const lookup = groups ?? { platform: process.platform, user: currentUser(), ...systemGroups };
  const out: BinFinding[] = [];
  for (const path of [p.bin, join(p.bin, HEADERS_SHIM)]) {
    let st: Stats;
    let link: Stats;
    try {
      st = statSync(path); // what a write lands in
      link = lstatSync(path);
    } catch {
      continue;
    }
    const mode = st.mode & 0o7777;
    if (!(mode & 0o022)) continue;
    const ours = uid === undefined || link.uid === uid;
    const home = path === join(p.home, ".local", "bin") || path.startsWith(`${p.home}${sep}`);
    out.push({
      path,
      mode,
      privateGroupOnly: !(mode & 0o002) && isPrivateGroup(st.gid, lookup),
      fixable: ours && home && !link.isSymbolicLink(),
    });
  }
  return out;
}

function binPermissionCheck(env: NodeJS.ProcessEnv): Check | undefined {
  const writable = binWritable(env);
  if (!writable.length) return undefined;
  const fixable = writable.every((w) => w.fixable);
  return check({
    // A group only you are in is a warning; any group others can be in is a failure.
    level: writable.every((w) => w.privateGroupOnly) ? "warn" : "fail",
    text: `permissions: group or others can write ${listPaths(
      writable.map((w) => w.path),
      env,
    )}, so they could change what your launchers and the gateway headers script run`,
    ...(fixable
      ? { fix: binFix }
      : {
          manual: `remove their write access, as the owner of each path: chmod go-w ${writable.map((w) => JSON.stringify(w.path)).join(" ")}`,
        }),
  });
}

/** Narrows TURNO_BIN and turno-mcp-headers where binWritable says turno may. */
const binFix = {
  label: "turno doctor --security --fix",
  run: (io: Io) => {
    let n = 0;
    for (const w of binWritable(io.env)) {
      if (!w.fixable) continue;
      try {
        chmodSync(w.path, w.mode & ~0o022);
        n++;
      } catch {
        /* gone: the next doctor run shows what is left */
      }
    }
    io.out(`removed group and other write access from ${n} item${n === 1 ? "" : "s"}`);
  },
};

// ---- mcpd port owner

async function portCheck(env: NodeJS.ProcessEnv): Promise<Check> {
  const { mcpdPort, readToken } = await import("../mcpd/state.js");
  const { connectMcpd, unknownHolder } = await import("../mcpd/hello.js");
  const { describeOwner } = await import("../mcpd/peerpid.js");
  const port = mcpdPort(env);
  // Without a token no holder can prove it is mcpd; the hello still names one that is not.
  const token = readToken(env, () => {}) ?? randomBytes(32).toString("hex");
  const v = await connectMcpd(port, token, { env });
  if (v.state === "down")
    return check({ level: "info", text: `mcpd port ${port}: nothing listens there (mcpd is not running)` });
  if (v.state === "ours") {
    v.link.close();
    return check({
      level: "ok",
      text: `mcpd port ${port}: held by mcpd${v.link.pid ? ` (pid ${v.link.pid})` : ""} under your user`,
    });
  }
  if (v.state === "outdated")
    return check({
      level: "warn",
      text: `mcpd port ${port}: your mcpd there (${describeOwner(v.owner)}) cannot prove it holds your gateway token, so turno sends it nothing`,
      hint: "turno mcp daemon restart",
    });
  const unknown = unknownHolder(v.owner);
  if (unknown)
    return check({
      level: "fail",
      text: `mcpd port ${port}: turno cannot tell who holds it: ${unknown.reason}, so turno sends it nothing`,
      manual: unknown.hint,
    });
  if (v.otherUser)
    return check({
      level: "fail",
      text: `mcpd port ${port}: held by ${describeOwner(v.owner)}, which runs as another user or one the system cannot name, so sessions would send it the gateway token`,
      manual: `move mcpd (turno config set mcpd.port <port>, then turno mcp sync), then: turno mcp token rotate && turno mcp sync`,
    });
  return check({
    level: "warn",
    text: `mcpd port ${port}: held by ${describeOwner(v.owner)}, which does not answer as mcpd, so sessions would send it the gateway token`,
    manual: "stop that process, or move mcpd: turno config set mcpd.port <port>, then turno mcp sync",
  });
}

// ---- literal secrets

type Entry = Record<string, unknown>;

/** Entries turno wrote: their token is the gateway's, checked by the token age instead. */
function isGatewayEntry(e: Entry): boolean {
  const headers = { ...(isObject(e.headers) ? e.headers : {}), ...(isObject(e.http_headers) ? e.http_headers : {}) };
  if (Object.keys(headers).some((h) => h.toLowerCase() === "x-turno-profile")) return true;
  return e.bearer_token_env_var === "TURNO_MCPD_TOKEN";
}

/** Where an MCP entry holds a literal secret: `env.KEY`, `headers.Authorization`, `args`, `url`. */
export async function entrySecrets(e: Entry): Promise<string[]> {
  if (isGatewayEntry(e)) return [];
  const { argSecrets, isSecretValue, urlSecrets } = await import("../mcpd/importer.js");
  const out: string[] = [];
  for (const table of ["env", "headers", "http_headers"]) {
    const t = e[table];
    if (!isObject(t)) continue;
    for (const [k, v] of Object.entries(t)) if (typeof v === "string" && isSecretValue(k, v)) out.push(`${table}.${k}`);
  }
  if (Array.isArray(e.args) && argSecrets(e.args.map(String)).length) out.push("args");
  if (typeof e.url === "string" && urlSecrets(e.url).length) out.push("url");
  return out;
}

/** The server maps of an agent config: `mcpServers` (and Claude Code's per-project ones) or Codex's `mcp_servers`. */
function serverMaps(doc: Entry): Record<string, Entry>[] {
  const maps: Record<string, Entry>[] = [];
  const add = (v: unknown) => {
    if (isObject(v))
      maps.push(Object.fromEntries(Object.entries(v).filter(([, e]) => isObject(e))) as Record<string, Entry>);
  };
  add(doc.mcpServers);
  add(doc.mcp_servers);
  if (isObject(doc.projects)) for (const proj of Object.values(doc.projects)) if (isObject(proj)) add(proj.mcpServers);
  return maps;
}

function readDoc(file: string): Entry | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const v = /\.toml$/.test(file) ? parseToml(text) : (JSON.parse(text) as unknown);
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** `server.where` for every literal secret in an agent config (JSON or TOML). */
export async function configSecrets(file: string): Promise<string[]> {
  const doc = readDoc(file);
  if (!doc) return [];
  const out: string[] = [];
  for (const map of serverMaps(doc))
    for (const [name, e] of Object.entries(map)) for (const w of await entrySecrets(e)) out.push(`${name}.${w}`);
  return [...new Set(out)];
}

/** `server.where` for every literal secret in mcp.toml, variants included. */
async function manifestSecrets(file: string): Promise<string[]> {
  const doc = readDoc(file);
  if (!doc || !isObject(doc.server)) return [];
  const out: string[] = [];
  for (const [name, def] of Object.entries(doc.server)) {
    if (!isObject(def)) continue;
    for (const w of await entrySecrets(def)) out.push(`${name}.${w}`);
    if (isObject(def.variants)) {
      for (const [variant, v] of Object.entries(def.variants))
        if (isObject(v)) for (const w of await entrySecrets(v)) out.push(`${name}.variants.${variant}.${w}`);
    }
  }
  return out;
}

/** The agent config files on this machine that can hold MCP servers: hubs and every profile's. */
function agentConfigFiles(env: NodeJS.ProcessEnv, config: Config | undefined): string[] {
  const files = new Set<string>(SCAN_ORDER.map((id) => adapter(id).mcp.hubFile(env)));
  if (config) {
    for (const name of listProfiles(config, env)) files.add(mcpFileFor(name, agentOf(name, config), env));
  }
  return [...files].filter((f) => existsSync(f));
}

async function secretChecks(env: NodeJS.ProcessEnv, config: Config | undefined): Promise<Check[]> {
  const p = paths(env);
  const out: Check[] = [];
  const inManifest = existsSync(p.mcpFile) ? await manifestSecrets(p.mcpFile) : [];
  if (inManifest.length) {
    out.push(
      check({
        level: "warn",
        text: `literal secrets in ${tildify(p.mcpFile, env)}: ${inManifest.join(", ")}`,
        manual:
          "store each with turno secret set <name> and write keychain:<name> in its place (args and URLs cannot hold references; see docs/mcp.md)",
      }),
    );
  }
  let clean = 0;
  for (const file of agentConfigFiles(env, config)) {
    const found = await configSecrets(file);
    if (!found.length) {
      clean++;
      continue;
    }
    out.push(
      check({
        level: "warn",
        text: `literal secrets in ${tildify(file, env)}: ${found.join(", ")}`,
        hint: "turno mcp import --write --move-secrets && turno mcp sync",
      }),
    );
  }
  if (!out.length)
    out.push(
      check({ level: "ok", text: `no literal secrets in mcp.toml or ${clean} agent config${clean === 1 ? "" : "s"}` }),
    );
  out.push(...(await backupChecks(env)));
  return out;
}

/** Backups (journal copies) of configs that held literal secrets when they were taken. */
async function backupChecks(env: NodeJS.ProcessEnv): Promise<Check[]> {
  const dir = paths(env).backupsDir;
  let stamps: string[];
  try {
    stamps = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const holding: string[] = [];
  for (const stamp of stamps) {
    const files = join(dir, stamp, "files");
    let names: string[];
    try {
      names = readdirSync(files);
    } catch {
      continue;
    }
    for (const name of names) {
      const file = join(files, name);
      try {
        if (!statSync(file).isFile() || statSync(file).size > 16 * 1024 * 1024) continue;
      } catch {
        continue;
      }
      if (/\.(json|toml)$/.test(name) && ((await configSecrets(file)).length || (await manifestSecrets(file)).length)) {
        holding.push(stamp);
        break;
      }
    }
  }
  if (!holding.length) return [];
  return [
    check({
      level: "warn",
      text: `${holding.length} backup${holding.length === 1 ? "" : "s"} in ${tildify(dir, env)} hold configs with literal secrets (oldest ${holding[0]}); backups are pruned after 30 days`,
      hint: "turno undo --prune --older-than 1d",
    }),
  ];
}

// ---- versions

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Whether an npm spec names one exact version: `pkg@1.2.3`, `@scope/pkg@1.2.3`. */
export function isExactNpmSpec(spec: string): boolean {
  const at = spec.lastIndexOf("@");
  return at > 0 && EXACT.test(spec.slice(at + 1));
}

/** Whether a uvx/pipx spec names one exact version: `pkg==1.2.3` or `pkg@1.2.3`. */
function isExactPySpec(spec: string): boolean {
  const m = /(?:==|@)([^=@]+)$/.exec(spec);
  return Boolean(m && /^\d+(?:\.\d+)*\S*$/.test(m[1]!));
}

/** The package a runner command fetches at start (npx, bunx, pnpm dlx, uvx), if it is one. */
async function fetchedPackage(
  command: string,
  args: string[],
): Promise<{ runner: string; spec: string; exact: boolean } | undefined> {
  const bin = basename(command);
  const { parseNpx } = await import("../mcpd/importer.js");
  if (bin === "npx" || bin === "bunx") {
    const { pkg } = parseNpx(args);
    return pkg ? { runner: bin, spec: pkg, exact: isExactNpmSpec(pkg) } : undefined;
  }
  if (bin === "pnpm" && args[0] === "dlx") {
    const pkg = args.slice(1).find((a) => !a.startsWith("-"));
    return pkg ? { runner: "pnpm dlx", spec: pkg, exact: isExactNpmSpec(pkg) } : undefined;
  }
  if (bin === "uvx") {
    const from = args.indexOf("--from");
    const pkg = from >= 0 ? args[from + 1] : args.find((a) => !a.startsWith("-"));
    return pkg ? { runner: bin, spec: pkg, exact: isExactPySpec(pkg) } : undefined;
  }
  return undefined;
}

async function versionChecks(env: NodeJS.ProcessEnv): Promise<Check[]> {
  let manifest;
  try {
    manifest = loadManifest(env);
  } catch {
    return []; // a broken mcp.toml is reported by turno doctor
  }
  const serversDir = paths(env).serversDir;
  const loose: string[] = [];
  /** Loose servers that `turno mcp install` can pin (an npm package); the others need an edit. */
  const pinnable: string[] = [];
  const runtime: string[] = [];
  let stdio = 0;
  for (const s of Object.values(manifest.servers)) {
    if (s.kind !== "stdio" || s.builtin) continue;
    stdio++;
    if (s.package) {
      if (!isExactNpmSpec(s.package)) {
        loose.push(`${s.name} (package ${s.package})`);
        pinnable.push(s.name);
      } else if (!existsSync(join(serversDir, s.name, "node_modules", ".bin", s.command))) runtime.push(s.name);
      continue;
    }
    for (const launch of [
      { command: s.command, args: s.args },
      ...Object.values(s.variants).map((v) => ({ command: v.command ?? s.command, args: v.args ?? s.args })),
    ]) {
      const f = await fetchedPackage(launch.command, launch.args);
      if (f && !f.exact) {
        loose.push(`${s.name} (${f.runner} ${f.spec} fetches the newest version at each start)`);
        break;
      }
    }
  }
  const out: Check[] = [];
  if (loose.length) {
    const all = pinnable.length === loose.length;
    out.push(
      check({
        level: "warn",
        text: `MCP servers without an exact version: ${loose.join("; ")}`,
        ...(all
          ? { hint: `turno mcp install ${pinnable.join(" ")}` }
          : {
              manual: `write an exact version (pkg@1.2.3) in each command in mcp.toml${pinnable.length ? `; turno mcp install ${pinnable.join(" ")} pins the npm packages` : ""}`,
            }),
      }),
    );
  }
  if (runtime.length)
    out.push(
      check({
        level: "info",
        text: `pinned but not installed, so npx downloads them at each start: ${runtime.join(", ")}`,
        hint: "turno mcp install",
      }),
    );
  if (!loose.length && stdio)
    out.push(
      check({ level: "ok", text: `every stdio MCP server runs an exact version or a fixed command (${stdio})` }),
    );
  return out;
}

// ---- gateway token

function tokenAgeCheck(env: NodeJS.ProcessEnv, now = Date.now()): Check[] {
  const file = paths(env).mcpdToken;
  let mtime: number;
  let master: string;
  try {
    mtime = statSync(file).mtimeMs;
    master = readFileSync(file, "utf8").trim();
  } catch {
    return [];
  }
  // Profile tokens derive from the master token, so they share its age; a token file
  // that does not match it was written before a rotation and no longer opens mcpd.
  const dir = dirname(profileTokenFile("x", env));
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".token"));
  } catch {
    /* no profile token files */
  }
  const stale: string[] = [];
  for (const f of names) {
    let text = "";
    try {
      text = readFileSync(join(dir, f), "utf8").trim();
    } catch {
      /* unreadable: counted as stale */
    }
    if (tokenProfile(master, text) !== f.slice(0, -".token".length)) stale.push(join(dir, f));
  }
  const fresh = names.length - stale.length;
  const derived = fresh ? ` (${fresh} profile token${fresh === 1 ? "" : "s"} derived from it)` : "";
  // A file time ahead of the clock (a corrected clock, or mtimeMs carrying a fraction of a
  // millisecond that Date.now() drops) reads as a fresh token, not a negative age.
  const days = Math.max(0, Math.floor((now - mtime) / DAY_MS));
  const out: Check[] = [];
  if (days > TOKEN_MAX_AGE_DAYS) {
    out.push(
      check({
        level: "warn",
        text: `the mcpd token is ${days} days old (more than ${TOKEN_MAX_AGE_DAYS})${derived}`,
        hint: "turno mcp token rotate && turno mcp sync",
      }),
    );
  } else out.push(check({ level: "ok", text: `the mcpd token is ${days} day${days === 1 ? "" : "s"} old${derived}` }));
  if (stale.length) {
    const one = stale.length === 1;
    out.push(
      check({
        level: "warn",
        text: `${stale.length} profile token file${one ? " predates" : "s predate"} the mcpd token, so ${one ? "its agent" : "their agents"} cannot reach mcpd (${listPaths(stale, env)})`,
        hint: "turno mcp sync",
      }),
    );
  }
  return out;
}

// ---- audit log

function auditCheck(env: NodeJS.ProcessEnv): Check | undefined {
  let v;
  try {
    v = verifyAudit(env);
  } catch (err) {
    return check({
      level: "warn",
      text: `audit log: cannot read it: ${(err as Error).message}`,
      manual: `check the owner and mode of ${tildify(paths(env).auditLog, env)} (yours, 600)`,
    });
  }
  if (v.lines === 0) return undefined;
  if (!v.ok) {
    return check({
      level: "fail",
      text: `audit log: line ${v.line}: ${v.reason}`,
      manual: `find out who changed ${tildify(paths(env).auditLog, env)} after it was written; turno identity log --verify shows the line`,
    });
  }
  return check({
    level: "ok",
    text: `audit log: hash chain intact (${v.lines} line${v.lines === 1 ? "" : "s"}${v.legacy ? `, ${v.legacy} before the chain` : ""})`,
  });
}

/** Every security check, in the order `turno doctor --security` prints them. */
export async function securityChecks(env: NodeJS.ProcessEnv): Promise<Check[]> {
  let config: Config | undefined;
  try {
    config = loadConfig(env);
  } catch {
    config = undefined;
  }
  const out: Check[] = [secretStoreCheck(env), ...permissionChecks(env)];
  const bin = binPermissionCheck(env);
  if (bin) out.push(bin);
  out.push(await portCheck(env));
  out.push(...(await secretChecks(env, config)));
  out.push(...(await versionChecks(env)));
  out.push(...tokenAgeCheck(env));
  const audit = auditCheck(env);
  if (audit) out.push(audit);
  return out;
}
