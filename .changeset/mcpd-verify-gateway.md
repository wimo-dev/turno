---
"turno-cli": patch
---

turno checks that the process on the gateway port is its own mcpd before sending it anything. A starting mcpd, `turno doctor`, `turno status`, `turno mcp daemon status`, `turno mcp refresh`, `turno mcp logout`, `turno mcp call` and `turno browser do` first ask the system which user owns the port, then send a challenge with no credential that only your mcpd can answer; a process of another user, or one that does not answer it, gets nothing and is named in the message. mcpd also refuses connections from other users' processes where the system can tell (Linux and macOS), and after a restart only the profile that opened an MCP session can resume it. An agent that was connected through an older mcpd may need to reconnect its MCP servers once after the upgrade. If you use turno on a machine shared with other users, run `turno mcp token rotate && turno mcp sync` once.
