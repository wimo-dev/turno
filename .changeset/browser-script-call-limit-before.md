---
"turno-browser": patch
---

After a script tool was answered at the call limit because its page never finished loading, the next script tool on that page waited under the 10-minute script limit (`TURNO_BROWSER_SCRIPT_TIMEOUT`) before its script started: the checks turno runs on the page before a script now have the call limit too, and the answer names the one that holds the call (the page runs no script until its navigation ends). Each call's answer now also names its own pending part: a call the watchdog already answered, still running, no longer writes over the next call's.
