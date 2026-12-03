---
"turno-cli": minor
---

Agents now get their gateway token from `turno mcp headers <profile>`, which checks that the process on the gateway port is your mcpd (it runs as your user and answers the `/hello` challenge) before it prints anything. `turno mcp sync` writes Claude Code entries with `headersHelper` and Codex entries with `http_headers_helper` pointing at it, so the token is no longer in `.claude.json` or the Codex config, and those agents run the check before each connection. The launchers of Copilot CLI and Cursor CLI run the same check when they start and export `TURNO_MCPD_TOKEN` only when it passes; otherwise the session starts without the gateway servers and the launcher says why once. When the check fails, `turno mcp headers` prints nothing, says why on stderr and exits 5.

The status line now uses the same check, so a process on the port that is not your mcpd shows as `mcpd port taken` (and an mcpd that cannot prove it holds the token as `mcpd outdated`) instead of passing for the gateway.

Run `turno mcp sync` once to move existing configs to the new entries (`turno upgrade --finish` and `turno doctor` offer it), and `turno profile repair <p>` for Copilot and Cursor launchers written by an earlier turno. Codex reads `http_headers_helper` from 0.148.0 on; older Codex versions send no token and their gateway servers show as failed.
