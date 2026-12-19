---
"turno-browser": patch
---

The wait after an action now counts a frame of its check as still only after a message the check posts to itself has run. In headless Chrome, as measured, a message the page posted before it, with `postMessage` or as the next message of a MessageChannel, has run by then: after a long task, the check no longer counts two still frames before the page's queued message runs. Work a page defers with a timer, and the later messages queued at once on one MessageChannel, are not covered. A page of stock Playwright whose MessageChannel throws gets the frames of before.
