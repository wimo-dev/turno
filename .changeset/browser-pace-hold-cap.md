---
"turno-browser": patch
---

The time a call's pace holds ran still extends its limit, but by one call limit at most over the whole call, however many holds come one after another:

- A call that is not a script tool's is answered by 115 s at the latest, not counting the time the person has the browser: the default 90 s limit grows to 115 s at most, and a call limit (`TURNO_BROWSER_CALL_TIMEOUT`) set above 115 s gets no extension. No limit (`0`) stays no limit.
- A script tool's call draws on one call limit across all its phases (or on the script limit, when `TURNO_BROWSER_SCRIPT_TIMEOUT` is set lower), so its script may run past its own limit by one call limit, not by the script limit.
- The time the person has the browser draws nothing on that extension.
