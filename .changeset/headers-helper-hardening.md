---
"turno-cli": patch
---

`turno mcp headers` gives up on a process that takes the gateway port and never answers the hello after 5 seconds, so it always finishes, with the reason, inside the 10 seconds agents give a headers helper. `turno mcp sync` writes the `turno-mcp-headers` script before it changes any agent config, so a file of that name that turno did not write stops the sync before a config points at it; `turno mcp sync --dry-run` reports it too. `turno doctor` fails when synced configs run a `turno-mcp-headers` that is missing or that turno did not write, and `turno doctor --security` fails when group or others can write turno's bin folder or that script (`--fix` removes their write access and keeps them readable).
