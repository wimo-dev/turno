---
"turno-browser": patch
---

`TURNO_BROWSER_REDACT_ONE_PASS=1` in the server's environment finds the masked cookie, storage and URL values in a result in one pass of its text, instead of one pass per value. The result is the same. It is off by default.
