---
"turno-browser": patch
---

On Windows, `turno-browser host set --max-load none` clears the load limit instead of failing; a number is still refused there, since Windows has no load average.
