---
"turno-browser": patch
---

A script's result is no longer withheld when the page's post-back takes longer than 750 ms, a regression in 0.18.1: the read after a script waits for the navigation the script started, for up to 10 seconds, and the 750 ms limit applies to the read alone. A read that still cannot complete after that keeps the result withheld.
