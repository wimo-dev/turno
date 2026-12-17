---
"turno-browser": patch
---

Under turno, the background server, `turno browser replay`, and the MCP configs `turno browser setup` and `init` print or register carry `TURNO_BROWSER_NAMES=turno`, so those servers name commands the way turno types them: `claude mcp add -e`, `codex mcp add --env`, `copilot mcp add --env`, `gemini mcp add -e`, and an `env` entry in each config file.
