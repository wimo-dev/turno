---
"turno-browser": patch
---

The exit check keys its cached lookup by the proxy user name too, the user name is kept only as a hash keyed by a per-install salt, and the refusal to open Chrome after `browser_run_code_unsafe` says that `turno-browser set <id> --geolocation none` lifts it.
