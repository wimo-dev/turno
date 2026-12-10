import type { Command } from "../io.js";
import { launchProfile } from "../launch.js";
import { command as auto } from "./auto.js";

export const command: Command = {
  summary: "open a profile with its agent (turno <profile> is the short form), or auto",
  usage: [
    "Usage: turno run <profile|auto> [--no-gateway] [agent args]",
    "       turno run <profile|auto> --on <host> [--cwd <path>] [--name <name>]",
    "             [--prompt-file <file>] [--via orca|tmux] [--no-gateway]",
    "             [-- agent args]",
    "",
    "Everything after the profile goes to its agent, for example:",
    "  turno run work --resume",
    "",
    "Without a profile, a terminal shows the profiles to choose from. When this",
    "folder resolves to a profile, auto comes first, named with it: auto (work).",
    "",
    "Safe mode: --no-gateway (or TURNO_SAFE=1) opens the profile with its account",
    "but without turno's gateway: no mcpd entries, no gateway token, and for Claude",
    "Code no status line (and no hooks). If a problem goes away in safe mode, it",
    "comes from turno. Claude Code gets --strict-mcp-config with the profile's other",
    "servers, Codex -c mcp_servers.<name>.enabled=false and Copilot",
    "--disable-mcp-server for each gateway entry; Cursor has no switch for one run,",
    "so its entries start without the token and mcpd refuses them.",
    "",
    "On another host: --on opens the profile on a host from [hosts] in",
    "config.toml (turno host add). The profile only has to exist there; auto lets",
    "the host pick it for the folder. --cwd (default: this folder) moves under the",
    "host's home when it is under yours, and must exist there. --prompt-file sends",
    "a file's text as the first agent argument. --via orca opens a terminal in the",
    "host's Orca workspace that holds the folder, --via tmux a tmux session",
    "turno-<profile>-<name> (--name defaults to the folder's name); the default is",
    "Orca when the host has orca set and Orca runs here. Without a terminal, the",
    "tmux session starts detached and turno prints the ssh line that attaches to",
    "it. A host that asks to authorize the connection in a browser exits 7 (turno",
    "host doctor <host> --open); one that cannot be reached, 6.",
    "Words before -- are the agent's too; -- and what follows go to it as they are.",
    "",
    "Examples:",
    "  $ turno run work",
    "  $ turno run work --resume  # arguments go to the agent",
    "  $ turno run auto",
    "  $ turno run work --no-gateway  # safe mode",
    "  $ TURNO_SAFE=1 turno work",
    "  $ turno work --on devbox  # this folder, on devbox",
    "  $ turno auto --on devbox --via tmux --prompt-file task.md",
  ].join("\n"),
  args: ["profile-or-auto"],
  flags: ["--no-gateway", "--on", "--cwd", "--name", "--prompt-file", "--via"],
  async run(given, io) {
    // `turno run --no-gateway work` as well as `turno run work --no-gateway`.
    const lead = given[0] === "--no-gateway";
    let [name, ...rest] = lead ? given.slice(1) : given;
    if (lead) rest = ["--no-gateway", ...rest];
    if (!name) {
      const { pickProfile } = await import("../picker.js");
      name = await pickProfile(io, { command: "run", title: "Profile to open", extra: ["auto"], auto: true });
      rest = lead ? ["--no-gateway"] : [];
    }
    if (name === "auto") return auto.run(rest, io);
    const { launchOn, takeOnFlags } = await import("../launch-on.js");
    const on = takeOnFlags(rest);
    return on ? launchOn({ profile: name }, on, io) : launchProfile(name, rest, io);
  },
};
