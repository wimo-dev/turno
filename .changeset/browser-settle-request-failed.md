---
"turno-browser": patch
---

The wait after an action ends a request that fails after its answer came. Playwright reports such a request as failed but never settles its `finished()`, which the wait waited on, so it held the wait to its limit: on turno-browser 0.21.0 a click whose page aborts a body after its headers, or a click in a child frame that fetches and then navigates, ended `unsettled` after 6 s. On the test pages they now end at about 110 ms and 680 ms (the second waits for a 600 ms fetch of the top frame).
