---
"turno-browser": patch
---

A click that runs out of time while Playwright is already sending it, on a target that had passed its checks (visible, enabled and stable), is no longer reported as `ELEMENT_NOT_STABLE` with "probably moving or covered". The error says the page had not taken the click when the time ran out, that the click may have run, and to take a snapshot before trying again. It carries no element code, so a `browser_batch` step reports it as `TIMEOUT`.
