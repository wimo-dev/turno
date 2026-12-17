---
"turno-browser": patch
---

`turno browser init` no longer counts a server registered without turno's names as already there. It reads each agent's server `env` (Codex's `[mcp_servers.<name>.env]` table included), says the server was registered without turno's names, and prints the command that removes it so the next `init` registers it again.
