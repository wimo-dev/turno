---
"turno-browser": patch
---

An acting call of a browser that records screenshots returns before its step's screenshot is taken. The step's number and the vault check of its page are fixed at the call; the screenshot is taken right after, one at a time in step order, and the next call, a saved trace and the end of the recording wait for it. `browser_tabs` with `action: "list"` changes nothing on screen, so its step is kept without a screenshot. A screenshot that fails or takes over 5 seconds leaves its step without one, as before.
