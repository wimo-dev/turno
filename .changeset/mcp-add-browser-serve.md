---
"turno-cli": minor
---

New `turno mcp add <name> -- <command> [args...]` writes one local server into `mcp.toml`, and `turno mcp add <name> --url <url>` a remote one (`--header`, and `--oauth` for servers mcpd logs in to), then runs `turno mcp sync`. `--env`, `--scope` and `--profile` set the rest. Secrets follow `turno mcp import`: `keychain:` and `env:` references are written as they are, a literal token is kept with a warning, and `--move-secrets` stores it in the secret store and writes the reference; the printed block never shows a secret. A server already in `mcp.toml` is refused unless `--force`, which shows the change line by line first. `--dry-run` prints the block and the sync plan and writes nothing, `--no-sync` leaves the sync for later, and one `turno undo` takes back `mcp.toml` and the agent configs the sync changed.

New `turno browser serve <id>` does the same for a browser identity that exists: it adds the `[server.browser-<id>]` block that `turno browser add` prints, with the identity's sharing, and syncs. `turno browser add <id> --dry-run` on an identity that exists now says so and points to it. Needs turno-browser's API 1.16.
