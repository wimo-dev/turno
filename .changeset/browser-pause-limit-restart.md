---
"turno-browser": patch
---

After the person gives the browser back from the live view's pause, a call that was waiting gets its full limit again, counted from when the pause ended. It was counted from the watchdog's last look, up to one whole limit earlier (90 s with the defaults), and a pause that started and ended between two looks was not counted at all. So the call could be answered as stuck a moment after the pause ended. A pause with no end time of its own (a person step) counts from the watchdog's first look after it, which comes at most 1 s after it ends.
