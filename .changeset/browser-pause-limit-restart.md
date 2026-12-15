---
"turno-browser": patch
---

After the person gives the browser back from the live view's pause, a call that was waiting gets its full limit again from then. It was counted from the watchdog's last look during the pause, up to one whole limit earlier (90 s with the defaults), so the call could be answered as stuck a moment after the pause ended. The watchdog now looks once a second during a pause, and the limit restarts at most 1 s after the pause ends.
