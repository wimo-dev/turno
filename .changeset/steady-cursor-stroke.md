---
"turno-browser": patch
---

On pages that are never idle, the cursor stroke's search for blocks under its path keeps getting time, in background tasks where the browser has them, within the same 20 ms bound. It checks visibility only for blocks the stroke crosses and stops at 600 blocks.
