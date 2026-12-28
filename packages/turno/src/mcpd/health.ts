import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { dirname, join } from "node:path";
import { DEFAULT_AGENT, adapter, mcpFileFor } from "../agents/index.js";
import type { Io } from "../cli/io.js";
import { loadConfig } from "../core/config.js";
import { paths, tildify } from "../core/paths.js";
import { agentOf, listProfiles } from "../core/profiles.js";
import { profileTokenFile, tokenProfile } from "./tokens.js";
import { isRecord, readState } from "../core/state-file.js";
import { HEADERS_SHIM, headersHelper, isGenerated } from "../cli/launchers.js";
import { loadManifest } from "../core/manifest.js";
import { mcpdPort } from "./state.js";
import { profileServers } from "./sync.js";
import { syncTargets } from "./targets.js";

/**
 * The mcpd part of `turno doctor`: the service file and the paths it runs, the
 * token's mode, who answers on the port, why mcpd is down, the manifest it serves, and
 * whether synced profiles point at the port mcpd uses.
 */
export interface McpdCheck {
  level: "ok" | "warn" | "fail" | "info";
  text: string;
  /** A repair `turno doctor --fix` runs; its label is the command a person would type. */
  fix?: { label: string; run(io: Io): Promise<unknown> | unknown };
  /** A command that fixes it, which a person runs (doctor --fix does not). */
  hint?: string;
  /** The manual step, when no single command fixes it. */
  manual?: string;
}

const startFix = {
  label: "turno mcp daemon start",
  run: async (io: Io) => (await import("../cli/commands/mcpd.js")).installDaemonService(io),
};

const syncFix = {
  label: "turno mcp sync",
  run: async (io: Io) => (await import("../cli/commands/mcp.js")).command.run(["sync"], io),
};

/** Ports the gateway URLs in a synced config file point at. */
export function syncedPorts(text: string): number[] {
  return [...new Set([...text.matchAll(/127\.0\.0\.1:(\d+)\/mcp\//g)].map((m) => Number(m[1])))];
}

async function serviceChecks(env: NodeJS.ProcessEnv): Promise<McpdCheck[]> {
  const { installedBackend, isUnstablePath } = await import("./service.js");
  const backend = await installedBackend(env);
  if (!backend) return [];
  const file = backend.file(env);
  const text = readFileSync(file, "utf8");
  const program = backend.programOf(text);
  const shown = tildify(file, env);
  const out: McpdCheck[] = [];
  const missing = program.filter((a) => a.startsWith("/") && !existsSync(a));
  if (!program.length) out.push({ level: "fail", text: `mcpd: ${shown} has no program to run`, fix: startFix });
  else if (missing.length)
    out.push({
      level: "fail",
      text: `mcpd: ${shown} runs ${missing.map((m) => tildify(m, env)).join(", ")}, which no longer exists`,
      fix: startFix,
    });
  else if (program.some((a) => a.startsWith("/") && isUnstablePath(a))) {
    out.push({
      level: "warn",
      text: `mcpd: ${shown} runs a versioned path (${tildify(program[0]!, env)}) that breaks when that version is removed`,
      fix: startFix,
    });
  } else out.push({ level: "ok", text: `mcpd: ${backend.noun} ${shown}` });
  const store = (value: string | undefined) => {
    const v = value?.trim();
    return !v || v === "system"
      ? "the system's store"
      : v.startsWith("command:")
        ? `the secret helper ${v.slice(8)}`
        : `"${v}"`;
  };
  const serviceStore = store(backend.envOf(text).TURNO_SECRET_STORE);
  const shellStore = store(env.TURNO_SECRET_STORE);
  if (serviceStore !== shellStore)
    out.push({
      level: "warn",
      text: `mcpd: the service reads secrets from ${serviceStore}, and this shell from ${shellStore} (TURNO_SECRET_STORE), so keychain: references resolve elsewhere in the gateway`,
      fix: startFix,
    });
  if (backend.kind === "launchd" && /<key>ProcessType<\/key>\s*<string>Background<\/string>/.test(text)) {
    out.push({
      level: "warn",
      text: "mcpd: the LaunchAgent runs as a Background process, which macOS throttles",
      fix: startFix,
    });
  }
  return out;
}

function tokenCheck(env: NodeJS.ProcessEnv): McpdCheck | undefined {
  const file = paths(env).mcpdToken;
  try {
    const st = statSync(file);
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
      return {
        level: "fail",
        text: `mcpd: ${tildify(file, env)} belongs to uid ${st.uid}`,
        hint: `sudo chown "$(id -un)" ${tildify(file, env)}`,
      };
    if (st.mode & 0o077) {
      return {
        level: "warn",
        text: `mcpd: ${tildify(file, env)} is readable by others (mode ${(st.mode & 0o777).toString(8)})`,
        fix: {
          label: `chmod 600 ${tildify(file, env)}`,
          run: async () => (await import("./state.js")).readToken(env, () => {}),
        },
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function portChecks(env: NodeJS.ProcessEnv): Promise<McpdCheck[]> {
  const { daemonFiles, isMcpdProcess, loadConfigSafe, mcpdPort, readLock, readStartError, readToken } = await import(
    "./state.js"
  );
  const { connectMcpd, unknownHolder } = await import("./hello.js");
  const { describeOwner } = await import("./peerpid.js");
  const out: McpdCheck[] = [];
  const port = mcpdPort(env);
  const token = readToken(env, () => {});
  if (!token) {
    out.push({
      level: "info",
      text: `mcpd: no token at ${tildify(paths(env).mcpdToken, env)}, so it has not started yet`,
      hint: "turno mcp daemon start",
    });
    return out;
  }
  const v = await connectMcpd(port, token, { env });
  if (v.state === "ours") {
    const { link } = v;
    if (link.owner.pid !== undefined && link.pid !== undefined && link.owner.pid !== link.pid) {
      out.push({
        level: "warn",
        text: `mcpd: port ${port} is held by pid ${link.owner.pid}, but mcpd reports pid ${link.pid}`,
        hint: "turno mcp daemon restart",
      });
    } else out.push({ level: "ok", text: `mcpd: reachable on port ${port}${link.pid ? ` (pid ${link.pid})` : ""}` });
    try {
      const res = await link.request("GET", "/status");
      const s = res.body as {
        manifest?: { source: string; error: string | null };
        config?: { error: string | null };
        peerCheck?: { mode?: string; detail?: string };
      };
      if (s.peerCheck?.mode === "off")
        out.push({
          level: "warn",
          text: `mcpd: cannot tell which user a connection comes from (${s.peerCheck.detail ?? "unknown reason"}), so it refuses no other user's process and relies on the tokens alone`,
          manual:
            "nothing to change on a machine only you use; on a shared machine, keep mcpd running so no other process can hold its port",
        });
      if (s.manifest?.error) {
        out.push({
          level: "warn",
          text: `mcpd: mcp.toml is invalid, serving the ${s.manifest.source}: ${s.manifest.error}`,
          manual: `correct ${tildify(paths(env).mcpFile, env)} where the error points, then turno mcp daemon restart`,
        });
      }
      if (s.config?.error)
        out.push({
          level: "warn",
          text: `mcpd: config.toml is invalid, mcpd uses defaults: ${s.config.error}`,
          hint: "turno config edit",
        });
    } catch {
      /* answered a moment ago; nothing more to add */
    } finally {
      link.close();
    }
    return out;
  }
  if (v.state === "outdated") {
    out.push({
      level: "warn",
      text: `mcpd: the mcpd on port ${port} (${describeOwner(v.owner)}) cannot prove it holds your gateway token: it is older than this turno or started before the token changed, so turno sends it nothing`,
      hint: "turno mcp daemon restart",
    });
    return out;
  }
  const configured = loadConfigSafe(env).config.mcpd.port;
  const unknown = v.state === "foreign" ? unknownHolder(v.owner) : undefined;
  if (unknown)
    out.push({
      level: "fail",
      text: `mcpd: turno cannot tell who holds port ${port}: ${unknown.reason}, so turno sends it nothing`,
      manual: unknown.hint,
    });
  else if (v.state === "foreign" && v.otherUser) {
    out.push({
      level: "fail",
      text: `mcpd: port ${port} is held by ${describeOwner(v.owner)}, which is not your mcpd (it runs as another user, or the system cannot say who), so turno sends it nothing`,
      manual: `move mcpd (turno config set mcpd.port <port>, then turno mcp sync) or wait until that process lets the port go; if it held the port while an older turno ran, rotate the gateway token: turno mcp token rotate && turno mcp sync`,
    });
  } else if (v.state === "foreign") {
    out.push({
      level: "fail",
      text: `mcpd: port ${port} is in use by ${describeOwner(v.owner)}, which does not answer as mcpd, so mcpd cannot listen there`,
      manual: "stop that process, or move mcpd: turno config set mcpd.port <port>, then turno mcp sync",
    });
  } else out.push({ level: "info", text: `mcpd: not reachable on port ${port}`, hint: "turno mcp daemon start" });
  if (configured !== port)
    out.push({ level: "info", text: `mcpd: config.toml says port ${configured}, the last mcpd used ${port}` });
  const e = readStartError(env);
  if (e)
    out.push({
      level: "warn",
      text: `mcpd: last start failed at ${e.at}: ${e.message}`,
      hint: "turno mcp daemon start",
    });
  const lock = readLock(env);
  if (lock)
    out.push({
      level: "info",
      text:
        lock.stopping && isMcpdProcess(lock.pid)
          ? `mcpd: still stopping (pid ${lock.pid})`
          : `mcpd: stale lock from pid ${lock.pid} in ${tildify(daemonFiles(env).lock, env)} (the next start clears it)`,
    });
  return out;
}

async function syncedPortCheck(env: NodeJS.ProcessEnv): Promise<McpdCheck | undefined> {
  const { peekManaged } = await import("./sync.js");
  const { mcpdPort } = await import("./state.js");
  const port = mcpdPort(env);
  const off: string[] = [];
  const seen = new Set<number>();
  for (const file of Object.keys(peekManaged(paths(env).mcpdManaged))) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const ports = syncedPorts(text).filter((p) => p !== port);
    if (ports.length) {
      off.push(tildify(file, env));
      for (const p of ports) seen.add(p);
    }
  }
  if (!off.length) return undefined;
  return {
    level: "warn",
    text: `mcpd: ${off.length} synced config${off.length === 1 ? "" : "s"} point at port ${[...seen].join(", ")} but mcpd uses ${port} (${off.join(", ")})`,
    fix: syncFix,
  };
}

const PROFILE_BEARER = /Bearer (tp1\.[a-z0-9][a-z0-9_-]*\.[A-Za-z0-9_-]{43})/g;

/**
 * The agent config files `turno mcp sync` writes: those mcp-managed.json lists, and every
 * profile's config and the hub's, so a sync from before that file existed (or a lost one)
 * is still checked.
 */
function syncedFiles(env: NodeJS.ProcessEnv): string[] {
  const files = new Set<string>();
  // No mcp-managed.json, or one that cannot be used: the profiles' configs are still checked.
  for (const f of Object.keys(readState(paths(env).mcpdManaged, isRecord) ?? {})) files.add(f);
  try {
    const config = loadConfig(env);
    for (const name of listProfiles(config, env)) files.add(mcpFileFor(name, agentOf(name, config), env));
  } catch {
    /* a broken config.toml is reported elsewhere */
  }
  files.add(adapter(DEFAULT_AGENT).mcp.hubFile(env));
  return [...files];
}

/**
 * Synced configs whose gateway entries are not what `turno mcp sync` writes now: entries of an
 * earlier turno (a Claude Code entry with the token in its headers, a Codex entry that reads it
 * from the environment) or a helper that names another command. Only the entries turno wrote
 * (mcp-managed.json) and that sync would still write are compared, so servers added to or removed
 * from mcp.toml since do not count.
 */
function outdatedConfigs(env: NodeJS.ProcessEnv): string[] {
  const managed = readState(paths(env).mcpdManaged, isRecord) ?? {};
  let config: ReturnType<typeof loadConfig>;
  let manifest: ReturnType<typeof loadManifest>;
  try {
    config = loadConfig(env);
    manifest = loadManifest(env);
  } catch {
    return []; // reported elsewhere
  }
  const port = mcpdPort(env);
  const out: string[] = [];
  for (const t of syncTargets(env, config)) {
    const names = managed[t.file];
    if (!Array.isArray(names) || !names.length) continue;
    const store = adapter(t.agent).mcp.store;
    let map: unknown;
    try {
      const text = readFileSync(t.file, "utf8");
      map = (store.format === "toml" ? parseToml(text) : (JSON.parse(text) as Record<string, unknown>))[store.key];
    } catch {
      continue;
    }
    if (!isRecord(map)) continue;
    const wanted = profileServers(manifest, t.profile, port, t.agent, headersHelper(t.profile, port, env));
    const differs = names.some(
      (n) => typeof n === "string" && n in wanted && n in map && JSON.stringify(map[n]) !== JSON.stringify(wanted[n]),
    );
    if (differs) out.push(t.file);
  }
  return out;
}

/**
 * Synced configs and launcher token files that mcpd would refuse: configs written
 * before per-profile tokens still carry the master token, and every derived token dies with a
 * `turno mcp token rotate`. Both are fixed by `turno mcp sync`. Works without mcp-managed.json.
 * Never prints a token.
 */
export function tokenSyncCheck(env: NodeJS.ProcessEnv): McpdCheck | undefined {
  const p = paths(env);
  let master: string;
  try {
    master = readFileSync(p.mcpdToken, "utf8").trim();
  } catch {
    return undefined;
  }
  if (!master) return undefined;
  const legacy: string[] = [];
  const stale: string[] = [];
  const literal: string[] = [];
  for (const file of syncedFiles(env)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const bearers = [...text.matchAll(PROFILE_BEARER)];
    if (text.includes(master)) legacy.push(tildify(file, env));
    else if (bearers.some((m) => !tokenProfile(master, m[1]!))) stale.push(tildify(file, env));
    else if (bearers.length) literal.push(tildify(file, env));
  }
  for (const file of outdatedConfigs(env)) {
    const shown = tildify(file, env);
    if (!legacy.includes(shown) && !stale.includes(shown) && !literal.includes(shown)) literal.push(shown);
  }
  const dir = dirname(profileTokenFile("x", env));
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".token"));
  } catch {
    /* no token files */
  }
  for (const f of names) {
    const profile = f.slice(0, -".token".length);
    try {
      if (tokenProfile(master, readFileSync(join(dir, f), "utf8").trim()) !== profile)
        stale.push(tildify(join(dir, f), env));
    } catch {
      /* unreadable: the launcher sends nothing and mcpd says why */
    }
  }
  const s = (n: number) => (n === 1 ? "" : "s");
  if (legacy.length) {
    return {
      level: "warn",
      text: `mcpd: ${legacy.length} synced config${s(legacy.length)} still send${legacy.length === 1 ? "s" : ""} the master token, which mcpd no longer accepts for MCP sessions (${legacy.join(", ")})`,
      fix: syncFix,
    };
  }
  if (stale.length) {
    return {
      level: "warn",
      text: `mcpd: ${stale.length} profile token${s(stale.length)} predate${stale.length === 1 ? "s" : ""} the current gateway token (${stale.join(", ")})`,
      fix: syncFix,
    };
  }
  if (literal.length) {
    return {
      level: "warn",
      text: `mcpd: ${literal.length} synced config${s(literal.length)} still ha${literal.length === 1 ? "s" : "ve"} gateway entries from an earlier turno; turno mcp sync rewrites them to ask turno mcp headers for the token (${literal.join(", ")})`,
      fix: syncFix,
    };
  }
  return undefined;
}

/**
 * The turno-mcp-headers script that synced configs run for their gateway headers: missing (a
 * cleanup of TURNO_BIN, or configs synced with another TURNO_BIN), or a file turno did not write.
 * Either way those configs' gateway servers get no token from turno.
 */
export function headersShimCheck(env: NodeJS.ProcessEnv): McpdCheck | undefined {
  const shim = join(paths(env).bin, HEADERS_SHIM);
  const users: string[] = [];
  for (const file of syncedFiles(env)) {
    try {
      if (readFileSync(file, "utf8").includes(shim)) users.push(tildify(file, env));
    } catch {
      /* no such config */
    }
  }
  if (!users.length) return undefined;
  const s = users.length === 1 ? "" : "s";
  const where = `${users.length} synced config${s} run ${tildify(shim, env)}`;
  if (!existsSync(shim))
    return {
      level: "fail",
      text: `mcpd: ${where}, which does not exist, so their gateway servers get no token (${users.join(", ")})`,
      fix: syncFix,
    };
  if (!isGenerated(shim))
    return {
      level: "fail",
      text: `mcpd: ${where}, which turno did not write, so turno does not choose the headers their gateway servers get (${users.join(", ")})`,
      manual: `move ${tildify(shim, env)} away, then run: turno mcp sync`,
    };
  return undefined;
}

export async function mcpdChecks(env: NodeJS.ProcessEnv): Promise<McpdCheck[]> {
  const out: McpdCheck[] = [];
  try {
    out.push(...(await serviceChecks(env)));
  } catch (err) {
    out.push({
      level: "warn",
      text: `mcpd: cannot read the service file: ${(err as Error).message}`,
      hint: "turno mcp daemon start",
    });
  }
  const t = tokenCheck(env);
  if (t) out.push(t);
  out.push(...(await portChecks(env)));
  const s = await syncedPortCheck(env);
  if (s) out.push(s);
  const tk = tokenSyncCheck(env);
  if (tk) out.push(tk);
  const sh = headersShimCheck(env);
  if (sh) out.push(sh);
  return out;
}
