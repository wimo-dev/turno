---
"turno-browser": patch
---

`turno browser doctor` warns about each server of an identity that runs another turno-browser version than the one installed: the background server `do` uses, with `background restart <id> --when-idle` as the fix, and each agent's `turno-browser-mcp`, which keeps its version until the agent session that started it ends. Servers now write their version into their runtime report; one from before that counts as older when it started before the installed package. A report whose pid the process table shows running something other than turno-browser-mcp is left out, and when the table cannot be read the row names no command to stop the pid.
