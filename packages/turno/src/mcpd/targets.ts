import { existsSync } from "node:fs";
import { type AgentId, DEFAULT_AGENT, adapter, mcpFileFor } from "../agents/index.js";
import type { Config } from "../core/config.js";
import { agentOf, listProfiles } from "../core/profiles.js";

/** The profile the hub config (plain claude) gets gateway entries for: `system`, else "default". */
export function hubProfileOf(config: Pick<Config, "system">): string {
  return config.system || "default";
}

export interface SyncTarget {
  profile: string;
  file: string;
  agent: AgentId;
  /** The hub config of the default agent without a launcher (plain `claude`: ~/.claude.json). */
  plain?: boolean;
}

/** The agent config files `turno mcp sync` writes, with the profile whose entries each gets. */
export function syncTargets(env: NodeJS.ProcessEnv, config: Config, only: string[] = []): SyncTarget[] {
  const out: SyncTarget[] = [];
  const sharedDone = new Set<AgentId>();
  for (const name of listProfiles(config, env)) {
    if (only.length && !only.includes(name)) continue;
    const agent = agentOf(name, config);
    if (adapter(agent).mcp.shared) {
      // One file for every profile of the agent (Cursor): entries route by the launcher's environment.
      if (sharedDone.has(agent)) continue;
      sharedDone.add(agent);
      out.push({ profile: "", file: mcpFileFor(name, agent, env), agent });
      continue;
    }
    out.push({ profile: name, file: mcpFileFor(name, agent, env), agent });
  }
  // The hub config belongs to the system profile (the default agent started without a launcher);
  // without one (unset, or system = "") its entries carry the token of the "default" name.
  const hubProfile = hubProfileOf(config);
  const hubFile = adapter(DEFAULT_AGENT).mcp.hubFile(env);
  if ((!only.length || only.includes(hubProfile) || only.includes("hub")) && existsSync(hubFile)) {
    out.push({ profile: hubProfile, file: hubFile, agent: DEFAULT_AGENT, plain: true });
  }
  return out;
}
