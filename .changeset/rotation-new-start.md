---
"turno-browser": patch
---

An identity's exit rotation now moves on each new start and on nothing inside one. How the server started decides, not the agent's client name. The first browser of a background server takes the next exit, whatever started it: `turno-browser do`, an agent through `turno-browser-mcp --connect` (named or not), or `turno-browser teach` when no server runs. A hand login and a CDP endpoint (`turno-browser cdp`) take the next exit too. A server remembers the exit its first browser took, and every later browser of that server goes out through it.

Changed behavior:

- A background server that `do` started keeps its exit when it opens a browser again, after the idle limit closed the last one or after a crash. It used to take the next exit each time.
- A background server that an agent started through `--connect` takes the next exit on its first browser, whatever the agent's client is called. With a named client it used to take the exit the rotation was on. With no client name it used to take the next exit on every browser.
- `turno-browser teach` with no server running, and `turno-browser cdp`, now take the next exit. They used to take the exit the rotation was on, and left the rotation where it was.
- Every later browser of a server goes out through the server's own exit. An agent's own server, and a background server that a named agent or `teach` started, used to read the rotation again for every browser: a hand login while the server's browser was closed (idle limit, crash) moved its next browser to the hand login's exit, and a sticky rotation whose TTL had passed sent it to the first usable row.
- An agent's own server takes the exit the rotation is on for its first browser, as before, whatever the agent's client is called. One whose client was named `turno-browser-do` or `turno-browser-connect` used to take the next exit on every browser.
- When a server's own exit can no longer be used (disabled, removed from the exits or from the identity's rows, over its byte budget, outside `egress.kind` or the role asked for), or the identity has no `egress` any more, the server's next browser fails with an error that names the exit. It used to go out through another usable row, or through the identity's `proxy` or directly once `egress` was gone. Stop the server and start it again to take the next exit.
- When the identity moved to an engine that carries no exit (WebKit, read mode, attach), the server's next browser fails with an error that names its exit.
- A first launch that fails before the rotation chose an exit (an engine that does not go with the identity, a bad shape profile, a proxy flag beside `egress`, `--block-private` with `egress`) does not spend the start: the next launch is still the new start and takes the next exit.
- A launch that fails after the rotation chose an exit (the exit's password cannot be read, the profile is in use, the location cannot be set, Chrome does not start) has spent the start: a retry goes out through the same exit. A retry on a server that `do` started used to take the next exit.
