---
"turno-browser": patch
---

The screenshot a recording keeps for an acting call is taken right after the call returns, one at a time in step order. The step's number and the vault check of its page are fixed at the call; the next call, a saved trace and the end of the recording wait for the screenshot. `browser_tabs` with `action: "list"` changes nothing on screen, so its step is kept without a screenshot. A screenshot that fails or takes over 5 seconds leaves its step without one, as before.
