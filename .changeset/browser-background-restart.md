---
"turno-browser": patch
---

`turno-browser background restart <id>` stops an identity's background server and starts the installed version with the idle limit and headless Chrome it had, so a server started before an upgrade can pick up the new version. With `--when-idle` it waits until no request is in flight; a session that holds the browser between calls is not waited for and ends as the server stops. A server from an earlier version cannot wait: restart says so and leaves it running. When another server starts while restart waits (a `do` command can start one), restart says that instead of reporting a restart.
