---
"turno-browser": patch
---

An identity with `keepSessionCookies` no longer hangs at start on Windows. Chrome's session restore could reopen the last session's tabs without opening any page, and the launch waited for one until it timed out. turno now removes the tabs Chrome saved before each start, so the session cookies come back and the last session's tabs do not (they no longer load their pages again at every start).
