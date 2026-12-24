---
"turno-browser": patch
---

A failed client hints read for an explicit `"userAgent": "coherent"` no longer says a restart is needed, since the next launch reads again, and its message no longer repeats its prefix. A read that succeeds clears a failure remembered for the default user agent.
