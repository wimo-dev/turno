---
"turno-browser": patch
---

A server now remembers the exit its rotation chose and takes it for every later browser, and it spends its start only when the rotation chose an exit.

Changed behavior:

- A server's later browser goes out through the server's own exit. It used to take the rotation's last row, so a hand login or a CDP endpoint while the server's browser was closed (idle limit, crash), or a sticky rotation whose TTL had passed, moved the server to another exit.
- When the server's own exit can no longer be used (disabled, removed from the exits or from the identity's rows, over its byte budget, outside `egress.kind` or the role asked for, or the identity has no `egress` any more), or the identity moved to an engine that carries no exit (WebKit, read mode, attach), the server's next browser fails with an error that names the exit. It never moves to another row; stop the server and start it again to take the next exit.
- A first launch that fails before the rotation chose an exit (an engine that does not go with the identity, a bad shape profile, a proxy flag beside `egress`, `--block-private` with `egress`) does not spend the start: the next launch is still the new start and takes the next exit.
- A launch that fails after the rotation chose an exit (the exit's password cannot be read, the profile is in use, the location cannot be set, Chrome does not start) has spent the start: a retry goes out through the same exit.
