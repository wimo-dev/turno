---
"turno-browser": patch
---

Cursor strokes now draw on pages that are never idle: the search continues in background tasks where available, with the same 20 ms bound, and checks visibility only for blocks the stroke crosses.
