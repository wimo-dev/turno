---
"turno-browser": patch
---

`browser_click`'s description says that a change the page makes later on a timer may not be in the click's result, and to wait for it with `browser_wait_for`. The result shows the page once the click's own changes settle, and a timer with no request can start after that.
