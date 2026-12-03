---
"turno-cli": minor
---

Agents now get their gateway token from `turno mcp headers <profile>`, which checks that the process on the gateway port is your mcpd (it runs as your user and answers the `/hello` challenge) before it prints anything. `turno mcp sync` writes Claude Code entries with `headersHelper` and Codex entries with `http_headers_helper`, both pointing at a `turno-mcp-headers` script in turno's bin folder, so the token is no longer in `.claude.json` or the Codex config, those agents run the check before each connection, and `turno upgrade --finish` keeps the script pointing at the turno you have after a Node version switch. The launchers of Copilot CLI and Cursor CLI run the same check when they start and export `TURNO_MCPD_TOKEN` only when it passes, saying why once when it does not. When mcpd's service is installed but not listening yet, the check waits up to 2.5 seconds for it.

When the check fails the agent gets no token. Claude Code, Copilot CLI and Cursor CLI may still connect without it, so a process that is not mcpd can answer as the gateway's servers; `turno doctor` and the status line show it. Codex does not connect, and shows only "MCP HTTP headers helper exited with status 5": run `turno mcp headers <profile>` to see why.

The status line now uses the same check, so a process on the port that is not your mcpd shows as `mcpd port taken` (and an mcpd that cannot prove it holds the token as `mcpd outdated`) instead of passing for the gateway.

Run `turno mcp sync` once to move existing configs to the new entries: `turno upgrade --finish` offers it and `turno doctor` warns about configs with entries from an earlier turno. Until then, Codex launchers keep exporting the token, after the same check, for configs that still read it from the environment, and a profile with open sessions that sync skips keeps its token file. Run `turno profile repair <p>` for Copilot and Cursor launchers written by an earlier turno. Codex reads `http_headers_helper` from 0.148.0 on; `turno doctor` warns about an older Codex, whose gateway servers get no token and fail.
