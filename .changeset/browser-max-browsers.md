---
"turno-browser": patch
---

`TURNO_BROWSER_MAX_BROWSERS=<n>` caps how many browsers turno-browser runs at once on the machine, across its servers. A launch past the cap waits its turn, first come first served, until a browser closes or the process that held it is gone, and says which browsers run (on the server's stderr and as the progress of the call that launches). A server that closes while its launch waits gives up its place. Attach mode does not count, nor do the windows `login` and a session export open for a person.
