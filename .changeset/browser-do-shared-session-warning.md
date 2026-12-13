---
"turno-browser": patch
---

`turno-browser do` warns on stderr when one session gets a command from another folder than the one before it less than 10 seconds later, which usually means two subagents share a session by mistake; the command still runs. `setup claude-code` prints how to give each subagent its own session with `TURNO_BROWSER_SESSION`.
