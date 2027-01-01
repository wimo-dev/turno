---
"turno-browser": patch
---

browser_login and browser_request_human are no longer left refused after a trace, a video or an action recording is stopped while it was starting.

When a start and a stop for the same kind of recording arrive together, the second call asks you to retry once the first finishes. If the start already received a reply but has not returned yet, the stop message explains when to retry or restart the browser.
