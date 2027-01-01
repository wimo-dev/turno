---
"turno-browser": patch
---

A navigation or a page's request shares its 60 s wait limit with its rewritten URL. If the new slot needs more time than remains, the request stops with `PACE_LIMIT`.
