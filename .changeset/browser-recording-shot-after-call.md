---
"turno-browser": patch
---

The screenshot a recording keeps for an acting call is taken right after the call returns, one at a time in step order. The step's number and the vault check of its page are fixed at the call; the next call that acts, a saved trace and the end of the recording wait for the screenshot. A call that only reads goes on meanwhile: `browser_snapshot`, `browser_find`, `browser_read`, `browser_wait_for`, `browser_tabs` with `action: "list"`, `browser_console_messages`, `browser_network_requests` and `browser_network_request`. `browser_tabs` with `action: "list"` changes nothing on screen, so its step is kept without a screenshot. A screenshot that fails or takes over 5 seconds leaves its step without one, as before, and so does a page an open dialog holds (one open already or one that opens while the screenshot is taken): the capture would wait until someone answers it, and the next call with it.
