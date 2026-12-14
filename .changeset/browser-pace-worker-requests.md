---
"turno-browser": patch
---

turno now hears of the fetch and XHR requests of a page's workers and of its frames in other processes, so they no longer wait up to 3 s for a report, and an agent's script that runs in such a frame has its requests counted as the agent's. A redirect's next hop is never taken for a later request. A limit: when a page's worker and the agent's script request the same URL within a few milliseconds, Chrome's reports of the two can come in either order, and the pace can take one for the other.
