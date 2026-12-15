---
"turno-browser": minor
---

`turno-browser host set --max-load <x>` keeps a load limit in `host.json`: while the 1-minute load average is over it, a browser launch fails at once with a `BROWSER_LOAD` error that gives the load, the limit and how to drop it (`--max-load none`). Not on Windows, which has no load average. `turno-browser host` shows the load and its limit. A launch now reads `host.json` even when `TURNO_BROWSER_MAX_BROWSERS` is set, so a `host.json` that does not hold the settings refuses the launch there too, where it was ignored before.
