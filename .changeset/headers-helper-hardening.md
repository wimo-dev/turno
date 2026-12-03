---
"turno-cli": patch
---

`turno mcp headers` gives up on a process that takes the gateway port and never answers the hello after 5 seconds, so it answers with the reason well before the 10 seconds agents give a headers helper run out. `turno mcp sync` writes the `turno-mcp-headers` script before it changes any agent config (also when open sessions make it skip every profile), so a file of that name that turno did not write stops the sync before a config points at it; `turno mcp sync --dry-run` reports it too. `turno doctor` fails when synced configs run a `turno-mcp-headers` that is missing or that turno did not write, and `turno doctor --security` fails when others or another group can write turno's bin folder or that script, and warns when only a Linux user private group (named after you, with no other member) can (`--fix` removes their write access and keeps them readable, for a folder in your home that you own). turno creates its bin folder as 0755 whatever the umask.
