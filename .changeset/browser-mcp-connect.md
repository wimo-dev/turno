---
"turno-browser": minor
---

`turno-browser-mcp --connect <id>` is a stdio MCP server that relays every call to the identity's background server, starting it when none runs. An agent that speaks only stdio then shares the browser `turno-browser do` uses, and the browser outlives the agent, so a login kept in session cookies survives from one agent run to the next. Each bridge is one session with the identity's sharing rules, ended when the bridge exits; when the server exits on its idle timeout, the next call starts a new one. `--headless` and `--background-idle <duration>` apply to a server the bridge starts.
