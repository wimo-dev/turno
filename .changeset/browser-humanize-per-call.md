---
"turno-browser": minor
---

One call can run at another humanize level than its identity's, with no restart: `_meta.humanize` (`off`, `light`, `full`, `adaptive` or `auto`) in a tool call's arguments holds for everything that call does, `browser_batch` and `browser_login` included, and `turno-browser do <id> <action> --humanize <level>` (and `turno browser do`) sends it. A value that is not a level fails the call.
