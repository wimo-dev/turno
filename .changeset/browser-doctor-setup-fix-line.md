---
"turno-browser": patch
"turno-core": patch
---

Under turno, three messages named commands turno does not have. `turno browser doctor` names `turno-browser setup` in the fix of an agent whose turno-browser-mcp is gone, of an agent that lost the server `init` registered, and of an identity no agent has; it printed `turno browser setup <agent> --identity <id>` (`turno: unknown browser command 'setup'`). `turno browser remove`, for a secret it cannot check is unused, names `turno secret rm <item>`; it printed `turno browser secret remove <item>`. turno-browser on its own already printed `turno-browser setup` and `turno-browser secret remove`. `turno browser do <id> read`, when an MCP server named `background` is from an older turno-browser, now says to restart it; it printed `turno browser background stop <id>`, turno-browser's own command.
