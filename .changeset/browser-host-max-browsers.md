---
"turno-browser": minor
---

`turno-browser host set --max-browsers <n>` keeps the cap on browsers at once in `host.json`, so it lasts across restarts (`none` drops it); a launch over it waits for a slot, as with `TURNO_BROWSER_MAX_BROWSERS`, which wins where it is set. `turno-browser host [--json]` shows the cap and where it comes from, the launches waiting, and every running browser with its identity.
