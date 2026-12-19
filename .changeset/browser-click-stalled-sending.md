---
"turno-browser": patch
---

A click, a hover or a drag that runs out of time while Playwright is already sending it, on a target that had passed its checks, is no longer reported as `ELEMENT_NOT_STABLE` with "probably moving or covered". The error says the page had not taken the whole action when the time ran out, that the press (for a hover, the pointer) may have reached the page and the action may still have run, and to take a snapshot before trying again; an element that covers the target by then, which the action may have opened, is named in it rather than reported as `ELEMENT_COVERED`. It carries no element code, so a `browser_batch` step reports it as `TIMEOUT`.
