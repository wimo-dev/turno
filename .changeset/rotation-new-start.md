---
"turno-browser": patch
---

An identity's exit rotation now moves on each new start and on nothing inside one, and the agent's client name no longer decides. The first browser of a background server takes the next exit whatever started it: `turno-browser do`, an agent through `turno-browser-mcp --connect`, named or not, or `turno-browser teach` when no server runs. A hand login and a CDP endpoint (`turno-browser cdp`) take the next exit too. Every later browser of a server keeps its exit.

Changed behavior:

- A background server that `do` started keeps the exit of its first browser when it opens a browser again: after an agent joins it, after the idle limit closed the last one, or after a crash. It used to take the next exit on each of them.
- A background server that an agent started through `--connect`, with a client name or without one, now takes the next exit on its first browser. It used to keep the exit the rotation was on.
- `turno-browser teach` with no server running, and `turno-browser cdp`, now take the next exit. They used to keep it.
- An agent's own server keeps its exit whatever the agent's client is called. One whose client was named `turno-browser-do` or `turno-browser-connect` used to take the next exit on every browser.
