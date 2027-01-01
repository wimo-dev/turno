---
"turno-browser": patch
---

`set --proxy` checks `--consent` before it asks for the proxy password, so an invalid consent value no longer costs a password prompt.
