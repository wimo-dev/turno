import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { paths, tildify } from "../core/paths.js";
import { plural } from "../cli/io.js";
import {
  type AgentAdapter,
  JSON_MCP_SERVERS,
  type SafePlan,
  type SafeStep,
  type SetupStep,
  gatewayUrl,
  isGatewayEntry,
} from "./adapter.js";
import { isObject, readJsonFile } from "../core/fsutil.js";

/**
 * Hub folders shared by every Claude Code profile. Launchers recreate them, so a cleanup that
 * removed an empty hub folder never leaves a profile with a dangling symlink.
 */
export const SHARED_DIRS = [
  "projects",
  "file-history",
  "plans",
  "tasks",
  "paste-cache",
  "session-env",
  "uploads",
  "dev-mods",
  "sessions",
  "skills",
  "commands",
  "agents",
  "hooks",
  "plugins",
  "output-styles",
  "workflows",
  "agent-memory",
  "rules",
  "themes",
  "state",
  "usage-data",
  "cache",
] as const;

/** Hub files shared by every profile (linked only when they exist in the hub). */
const SHARED_FILES = ["CLAUDE.md", "settings.json", "keybindings.json", "statusline-command.sh", ".mcp.json"] as const;

/**
 * Owned by each account and never linked. history.jsonl cannot be a symlink: Claude Code
 * ignores it unless it is a regular file with a single link.
 */
const PER_ACCOUNT = [
  ".claude.json",
  ".credentials.json",
  "history.jsonl",
  "backups",
  "daemon",
  "daemon.log",
  "daemon-auth-cooldown",
  "daemon-auth-status.json",
  "daemon.lock",
  "daemon.status.json",
  "feedback",
  "jobs",
  "policy-limits.json",
  "policy-limits.json.stamp.json",
  "policy-limits.json.signature.json",
  "remote-settings.json",
  "remote-settings.json.signature.json",
  "remote-settings.json.synced-at",
  "mcp-needs-auth-cache.json",
  "stats-cache.json",
  "telemetry",
  "shell-snapshots",
  "debug",
  ".last-cleanup",
  ".last-update-result.json",
  "computer-use.lock",
] as const;

/**
 * A Claude Code gateway entry: no headers of its own. Claude Code runs `headersHelper` on every
 * connection (session start, reconnect, after a 401 or 403) and sends what it prints:
 * `turno mcp headers` prints the profile's token, profile, session PID and folder, and only after
 * the process on the port proved it is this user's mcpd. So the token is not in .claude.json,
 * and nothing turno's goes to a process that is not mcpd. The folder travels base64url-encoded:
 * a raw path outside Latin-1 is an invalid header value. Without the launcher's variables (a
 * plain `claude`), mcpd reads the PID and folder of the client process.
 */
function gatewayEntry(name: string, port: number, _profile: string, helper: string): Record<string, unknown> {
  return { type: "http", url: gatewayUrl(name, port), headersHelper: helper };
}

/**
 * Safe mode: `--strict-mcp-config` with a `--mcp-config` holding the profile's own servers (user
 * scope, this folder's project scope and its .mcp.json) minus the gateway entries, and
 * `--settings {"disableAllHooks":true}`, the documented switch that turns off a custom status
 * line (and hooks). The file is private: a server's env may hold a literal secret.
 */
function safeMode(s: SafeStep): SafePlan {
  const cfg = readJsonFile(s.file);
  const kept: Record<string, unknown> = {};
  const dropped = new Set<string>();
  const keep = (map: unknown) => {
    if (!isObject(map)) return;
    for (const [n, e] of Object.entries(map)) {
      if (isGatewayEntry(e)) dropped.add(n);
      else if (!(n in kept)) kept[n] = e;
    }
  };
  let real = s.cwd;
  try {
    real = realpathSync(s.cwd);
  } catch {
    /* keep it */
  }
  const projects = isObject(cfg) && isObject(cfg.projects) ? cfg.projects : {};
  const project = projects[s.cwd] ?? projects[real];
  keep(isObject(project) ? project.mcpServers : undefined);
  const folder = readJsonFile(join(s.cwd, ".mcp.json"));
  keep(isObject(folder) ? folder.mcpServers : undefined);
  keep(isObject(cfg) ? cfg.mcpServers : undefined);
  writeFileSync(s.scratch, `${JSON.stringify({ mcpServers: kept }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(s.scratch, 0o600);
  const names = Object.keys(kept).sort();
  return {
    args: ["--strict-mcp-config", "--mcp-config", s.scratch, "--settings", JSON.stringify({ disableAllHooks: true })],
    notes: [
      dropped.size
        ? `left out the gateway entries ${[...dropped].sort().join(", ")}`
        : "no gateway entries to leave out",
      `kept ${names.length ? names.join(", ") : "no other MCP servers"} (${tildify(s.scratch, s.env)}; plugin servers are skipped too)`,
      "no status line and no hooks (disableAllHooks)",
    ],
  };
}

const SEED_KEYS = ["mcpServers", "projects", "hasCompletedOnboarding", "lastOnboardingVersion", "theme"];

/** First .claude.json of a profile: user MCP servers and per-project state, never the account. */
function seedGlobalConfig(s: SetupStep): void {
  const dst = join(s.dir, ".claude.json");
  if (existsSync(dst)) {
    s.out("  = .claude.json already exists (turno mcp sync brings in new MCP servers)");
    return;
  }
  const src = paths(s.env).hubConfig;
  const hub = readJsonFile(src);
  if (!isObject(hub)) return;
  const seed: Record<string, unknown> = {};
  for (const k of SEED_KEYS) if (k in hub) seed[k] = hub[k];
  s.writeOwn(dst, `${JSON.stringify(seed, null, 2)}\n`);
  const count = (v: unknown) => (v && typeof v === "object" ? Object.keys(v).length : 0);
  s.out(
    `  + .claude.json with ${plural(count(seed.mcpServers), "MCP server")} and ${plural(count(seed.projects), "project")} from the hub`,
  );
}

/** The ↑ history starts as a copy of the hub's: it cannot be shared (see PER_ACCOUNT). */
function copyHistory(s: SetupStep): void {
  const history = join(s.dir, "history.jsonl");
  const hubHistory = join(s.hub, "history.jsonl");
  if (existsSync(history) || !isFile(hubHistory)) return;
  s.journal.save(history);
  copyFileSync(hubHistory, history);
  chmodSync(history, 0o600);
  s.journal.settle(history);
  s.out("  + history.jsonl (initial copy; the ↑ history cannot be shared)");
}

function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The `projects` of a Claude Code config: per-folder state, MCP servers among it. */
function projectsOf(file: string): string[] {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as { projects?: unknown };
    return v.projects && typeof v.projects === "object" && !Array.isArray(v.projects) ? Object.keys(v.projects) : [];
  } catch {
    return [];
  }
}

export const claude: AgentAdapter = {
  id: "claude",
  label: "Claude Code",
  command: "claude",
  homeEnv: "CLAUDE_CONFIG_DIR",
  dirPrefix: ".claude-",
  launcherPrefix: "claude-",
  install: "https://docs.claude.com/claude-code",
  hub: (env) => paths(env).hub,
  homeMarkers: [".claude.json", ".credentials.json", "settings.json", "projects", "history.jsonl"],
  sharedDirs: SHARED_DIRS,
  sharedFiles: SHARED_FILES,
  perAccount: { items: PER_ACCOUNT, ignore: /^(\.aside-|\.aparte-|\.claude\.json\.|history\.jsonl\.)/ },
  launcherEnv: {},
  classicLauncher: true,
  tokenFromEnv: false,
  accountDetails: true,
  mcp: {
    store: JSON_MCP_SERVERS,
    file: (dir) => join(dir, ".claude.json"),
    shared: false,
    hubFile: (env) => paths(env).hubConfig,
    folderFile: ".mcp.json",
    projectServers: (config) =>
      Object.entries((config.projects as Record<string, Record<string, unknown>>) ?? {}).map(([dir, proj]) => [
        dir,
        proj?.mcpServers,
      ]),
    foldersUsed: projectsOf,
    directRemote: true,
    gatewayEntry,
  },
  safeMode,
  setup: {
    before(s) {
      if (existsSync(s.hub)) return;
      // Claude Code creates it on first run; profiles need it now to link the shared folders.
      mkdirSync(s.hub, { recursive: true, mode: 0o700 });
      s.out(`  + created ${tildify(s.hub, s.env)} (the folder every Claude Code profile shares)`);
    },
    hold(item, s) {
      // Claude Code keeps live session files there: replacing the folder under an open session loses them.
      if (item === "sessions" && !isSymlink(join(s.dir, item)) && s.busy()) {
        return "sessions: this profile has open sessions; close them and run turno profile repair again";
      }
      return undefined;
    },
    after(s) {
      seedGlobalConfig(s);
      copyHistory(s);
    },
  },
};
